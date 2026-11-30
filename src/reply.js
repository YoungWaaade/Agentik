// "Répondre à ce message" in the agents' chat. Shared by the server (what is stored and what Claude reads)
// and the app (the quote shown above the input and in the sent message).

// Longest quote put in the prompt and stored with the message.
export const QUOTE_MAX = 600;

// Light Markdown to plain text: the quote is read as a sentence, not as formatting.
export function plainText(text) {
  return String(text ?? '')
    .replace(/```[^\n]*\n?/g, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*#+\s+/gm, '')
    .replace(/^\s*\|?[\s:|-]*-{3,}[\s:|-]*\|?\s*$/gm, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Cut to `max` characters, at a word boundary when one is close, with "…" at the end.
export function truncate(text, max = QUOTE_MAX) {
  const t = String(text ?? '').trim();
  if (t.length <= max) return t;
  let cut = t.slice(0, max - 1);
  const space = cut.search(/\s\S*$/);
  if (space > max * 0.8) cut = cut.slice(0, space);
  return `${cut.replace(/[\s.,;:!?…]+$/, '')}…`;
}

// The quote stored with a message: { id, role, author, text }, from the quoted message row.
// role: 'assistant' (the agent's message) or 'user' (one of the user's own, or one sent by another agent).
export function quoteOf(m, { agentLabel, userName }) {
  if (!m || !['user', 'assistant'].includes(m.role)) return null;
  const text = truncate(plainText(m.text), QUOTE_MAX);
  if (!text) return null;
  const from = m.role === 'user' && m.meta?.from ? (m.meta.fromLabel || m.meta.from) : null;
  return { id: m.id, role: m.role, author: m.role === 'assistant' ? agentLabel : from || userName, ...(from ? { from: true } : {}), text };
}

// What Claude reads before the message: which message it answers, quoted.
export function replyPrefix(q) {
  if (!q?.text) return '';
  const whose = q.role === 'assistant' ? 'à ton message' : q.from ? `au message de ${q.author}` : 'à mon message';
  return `[En réponse ${whose} : « ${truncate(q.text, QUOTE_MAX)} »]\n\n`;
}
