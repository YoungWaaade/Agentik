// What is being written in the chat, beyond plain text (pure, no React):
// - links put on words ({ start, end, url }: the text keeps the word, the URL rides along), sent as [word](url);
// - long pasted texts kept aside as blocks ({ id, text }), sent in delimited <pasted-text> blocks and shown
//   folded in the conversation.
import { safeHref } from './links.js';

// ---- Links on words

// The pasted text is one web address (nothing else): it may go on the selected words.
export function pastedUrl(s) {
  const t = String(s ?? '').trim();
  if (!t || /\s/.test(t) || !/^https?:\/\//i.test(t)) return null;
  return safeHref(t);
}

// Keeps the links on their words while the text is edited (old → next). The change is what lies between the
// common start and the common end; a link before it stays, after it moves, around it stretches (typing inside
// the word), and one the change cuts into is dropped. Typing right after or before a link doesn't extend it.
export function adjustLinks(old, next, links) {
  if (!links?.length || old === next) return links || [];
  let p = 0;
  const max = Math.min(old.length, next.length);
  while (p < max && old[p] === next[p]) p++;
  let s = 0;
  while (s < max - p && old[old.length - 1 - s] === next[next.length - 1 - s]) s++;
  const oe = old.length - s, delta = next.length - old.length;
  const out = [];
  for (const l of links) {
    if (l.end <= p) out.push(l);
    else if (l.start >= oe) out.push({ ...l, start: l.start + delta, end: l.end + delta });
    else if (l.start <= p && oe <= l.end && !(l.start === p && oe === l.end)) out.push({ ...l, end: l.end + delta });
  }
  return out.filter((l) => l.end > l.start && l.end <= next.length);
}

// Puts a link on [start, end) of text; links it overlaps are replaced. Blank selections get none.
export function addLink(text, links, start, end, url) {
  const a = Math.min(start, end), b = Math.max(start, end);
  if (!(b > a) || !String(text).slice(a, b).trim() || !safeHref(url)) return links || [];
  // Spaces around the selection stay outside the link.
  let x = a, y = b;
  while (/\s/.test(text[x])) x++;
  while (y > x && /\s/.test(text[y - 1])) y--;
  return [...(links || []).filter((l) => l.end <= x || l.start >= y), { start: x, end: y, url: safeHref(url) }]
    .sort((m, n) => m.start - n.start);
}

export const removeLink = (links, l) => (links || []).filter((x) => x !== l && !(x.start === l.start && x.end === l.end));
export const linkAt = (links, pos) => (links || []).find((l) => pos > l.start && pos < l.end)
  || (links || []).find((l) => pos >= l.start && pos <= l.end) || null;

// The word around the caret (for ⌘⇧U with nothing selected).
export function wordAt(text, pos) {
  let a = pos, b = pos;
  while (a > 0 && /[\p{L}\p{N}_'’-]/u.test(text[a - 1])) a--;
  while (b < text.length && /[\p{L}\p{N}_'’-]/u.test(text[b])) b++;
  return b > a ? [a, b] : null;
}

const escLabel = (s) => s.replace(/[\\[\]]/g, (c) => '\\' + c);
const escUrl = (u) => u.replace(/[()\s<>]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));

// Text with its links as Markdown: "voir la doc" + link on "doc" → "voir la [doc](https://…)".
export function toMarkdown(text, links) {
  const t = String(text ?? '');
  let out = '', at = 0;
  for (const l of [...(links || [])].sort((m, n) => m.start - n.start)) {
    if (l.start < at || l.end > t.length || l.end <= l.start) continue;
    out += t.slice(at, l.start) + `[${escLabel(t.slice(l.start, l.end))}](${escUrl(l.url)})`;
    at = l.end;
  }
  return out + t.slice(at);
}

// Bits of the text for the field's highlight layer: [{ text, link? }].
export function segments(text, links) {
  const t = String(text ?? ''), out = [];
  let at = 0;
  for (const l of [...(links || [])].sort((m, n) => m.start - n.start)) {
    if (l.start < at || l.end > t.length) continue;
    if (l.start > at) out.push({ text: t.slice(at, l.start) });
    out.push({ text: t.slice(l.start, l.end), link: l });
    at = l.end;
  }
  if (at < t.length) out.push({ text: t.slice(at) });
  return out;
}

// A long bare URL, readable: "github.com/YoungWaaade/Agentik/pull/…/files". Short ones stay as they are.
export function shortUrl(url, max = 48) {
  const raw = String(url ?? '');
  if (raw.length <= max) return raw;
  let u;
  try { u = new URL(raw); } catch { return raw.slice(0, max - 1) + '…'; }
  const host = u.host.replace(/^www\./, '');
  const parts = u.pathname.split('/').filter(Boolean);
  const tail = (u.search || u.hash) ? '…' : '';
  let path = parts.length ? '/' + parts.join('/') : '';
  if (host.length + path.length + tail.length <= max) return host + path + tail;
  // Keep the first segment and the last one, the middle folds.
  const first = parts[0] ? '/' + parts[0] : '', last = parts.length > 1 ? '/' + parts[parts.length - 1] : '';
  path = first + (parts.length > 2 ? '/…' : '') + last;
  if (host.length + path.length > max) path = (first + '/…').slice(0, Math.max(0, max - host.length - 1)) + '…';
  return host + path;
}

// ---- Long pasted texts

export const LONG_PASTE = { chars: 800, lines: 10 };
export const lineCount = (s) => String(s ?? '').replace(/\n+$/, '').split('\n').length;
export const isLongPaste = (s) => String(s ?? '').length > LONG_PASTE.chars || lineCount(s) > LONG_PASTE.lines;
export const firstLine = (s) => String(s ?? '').split('\n').find((l) => l.trim())?.trim() || '';
let seq = 0;
export const newPaste = (text) => ({ id: `p${Date.now().toString(36)}${(seq++).toString(36)}`, text: String(text).replace(/\r\n?/g, '\n') });

const OPEN = '<pasted-text', CLOSE = '</pasted-text>';
// The closing tag can't appear inside a block (it would end it early): it is written with a backslash.
const escBlock = (s) => s.replace(/<(\\*)\/pasted-text>/g, '<$1\\/pasted-text>');
const unescBlock = (s) => s.replace(/<(\\*)\\\/pasted-text>/g, '<$1/pasted-text>');

// The message sent: text (with links), then each pasted block, whole, between tags the agent can't miss.
export function compose({ text = '', links = [], pastes = [] } = {}) {
  const body = toMarkdown(text, links).trim();
  const blocks = (pastes || []).filter((p) => p.text?.trim()).map((p) => {
    const t = p.text.replace(/\n+$/, '');
    return `${OPEN} lines="${lineCount(t)}">\n${escBlock(t)}\n${CLOSE}`;
  });
  return [body, ...blocks].filter(Boolean).join('\n\n');
}

// A sent message split back into text and pasted blocks (to show the blocks folded): [{ text } | { paste }].
export function splitPastes(message) {
  const s = String(message ?? '');
  const re = /<pasted-text(?: lines="\d+")?>\n([\s\S]*?)\n<\/pasted-text>/g;
  const out = [];
  let at = 0, m;
  while ((m = re.exec(s))) {
    const before = s.slice(at, m.index).replace(/^\n+|\n+$/g, '');
    if (before) out.push({ text: before });
    out.push({ paste: unescBlock(m[1]) });
    at = m.index + m[0].length;
  }
  const rest = s.slice(at).replace(/^\n+|\n+$/g, '');
  if (rest || !out.length) out.push({ text: at ? rest : s });
  return out;
}

// For one-line previews (titles, quotes): blocks become "[Texte collé · 42 lignes]".
export const foldPastes = (message) => splitPastes(message)
  .map((p) => (p.paste != null ? `[Texte collé · ${lineCount(p.paste)} lignes]` : p.text)).join('\n');
