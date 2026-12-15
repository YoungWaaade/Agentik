// Automatic titles of agent chat conversations: a short title (3-6 words, in the conversation's language)
// asked to a fast model (Haiku, no tools) once the first exchange is there, then checked again every few
// messages so it follows a clear change of subject. A title the user gave (title_source 'user') or the
// system set ('system': « Mission de X ») is never touched. Pure logic here; chat.js runs it.

export const FIRST_AFTER = 2; // messages (user + agent) before the first title: the first question and its answer
export const EVERY = 8; // then re-evaluated every EVERY new messages
export const MAX_LEN = 60;
const MAX_WORDS = 8;

// source: agent_convs.title_source (null = never titled, 'auto', 'user', 'system'); count: user + assistant
// messages now; titledAt: that count when the title was last (re)evaluated (even if that failed), null if never.
export function titleDue({ source = null, title = null, count = 0, titledAt = null } = {}) {
  if (source === 'user' || source === 'system') return false;
  // A title without a source predates the column (migration marks those 'user'): leave it alone.
  if (title && !source) return false;
  if (titledAt === null || titledAt === undefined) return count >= FIRST_AFTER;
  return count - titledAt >= EVERY;
}

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// messages: [{ role: 'user' | 'assistant', text }] in order. The first exchanges set the subject, the last
// ones tell whether it moved; the middle is left out to keep the call small.
export function titlePrompt(messages, current = null) {
  const msgs = messages.filter((m) => (m.role === 'user' || m.role === 'assistant') && String(m.text || '').trim());
  const picked = msgs.length > 8 ? [...msgs.slice(0, 2), null, ...msgs.slice(-6)] : msgs;
  const lines = picked.map((m) => (m ? `${m.role === 'user' ? 'Utilisateur' : 'Agent'} : ${clip(m.text, 400)}` : '[…]'));
  return [
    'Tu donnes un titre à une conversation entre un utilisateur et un agent, pour un onglet.',
    'Règles : 3 à 6 mots, clair et précis sur le sujet, dans la langue de la conversation (français si elle est en français),',
    'sans guillemets, sans emoji, sans point final, majuscule seulement au premier mot et aux noms propres.',
    ...(current ? [`Titre actuel : ${current}`, 'Garde exactement ce titre s\'il décrit toujours bien la conversation ; change-le seulement si le sujet a clairement changé.'] : []),
    'Réponds uniquement par le titre, rien d\'autre.',
    '',
    '<conversation>',
    ...lines,
    '</conversation>',
  ].join('\n');
}

// The model's answer → a clean title, or null if nothing usable.
export function sanitizeTitle(raw) {
  let t = String(raw ?? '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  t = t.replace(/^(?:#+\s*|[-*•]\s+)/, '')
    .replace(/[*`]+/g, '')
    .replace(/^(?:titre|title)\s*:\s*/i, '')
    .replace(/^[\s"'“”«»‘’„]+|[\s"'“”«»‘’„]+$/g, '')
    .replace(/[\s.!?:;,…-]+$/, '')
    .replace(/^[\s"'“”«»‘’„]+|[\s"'“”«»‘’„]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return null;
  const words = t.split(' ');
  if (words.length > MAX_WORDS) t = words.slice(0, MAX_WORDS).join(' ');
  if (t.length > MAX_LEN) {
    const cut = t.slice(0, MAX_LEN);
    t = (cut.lastIndexOf(' ') > 20 ? cut.slice(0, cut.lastIndexOf(' ')) : cut).replace(/[\s.!?:;,…-]+$/, '');
  }
  return t.length >= 2 ? t : null;
}

// The claude CLI arguments: Haiku, no tools, no MCP servers, nothing kept on disk. The prompt goes on stdin.
export const TITLE_ARGS = ['-p', '--model', 'haiku', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--output-format', 'text'];
