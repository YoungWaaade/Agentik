// Unsent drafts, one per conversation: agent chat ("agent:<slug>:<conv>"), session reply on the phone
// ("ws:<id>"), new workspace ("new-workspace"). A draft is { text, images, links, pastes }: images are attachments
// already uploaded ({ path, name, … }), so they are still there after a reload; links ({ start, end, url }) and
// long pasted texts ({ id, text }) come from compose.js.
// The latest value is kept in memory at once and written to localStorage after a short pause (and right
// away when the page is hidden or closed); other windows get it through the "storage" event.
import { useCallback, useEffect, useRef, useState } from 'react';

const PREFIX = 'agentik-draft:';
const DELAY = 300;
const MAX_AGE = 30 * 24 * 3600 * 1000; // a draft left alone for a month is dropped
export const EMPTY = Object.freeze({ text: '', images: [], links: [], pastes: [] });

const mem = new Map(); // id → latest draft, written or not yet
const timers = new Map(); // id → pending write
const listeners = new Set(); // (id, draft, remote) => void

const store = () => { try { return globalThis.localStorage || null; } catch { return null; } };
export const isEmpty = (d) => !d || (!String(d.text || '').trim() && !(d.images || []).length && !(d.pastes || []).length);
const list = (v) => (Array.isArray(v) ? v : []);
const norm = (d) => ({ text: typeof d?.text === 'string' ? d.text : '', images: list(d?.images), links: list(d?.links), pastes: list(d?.pastes) });

function parse(raw) {
  if (!raw) return EMPTY;
  try { const d = JSON.parse(raw); return isEmpty(d) ? EMPTY : norm(d); } catch { return EMPTY; }
}

export function readDraft(id) {
  if (id == null) return EMPTY;
  if (mem.has(id)) return mem.get(id);
  return parse(store()?.getItem(PREFIX + id));
}

function write(id) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  const s = store();
  if (!s) return;
  const d = mem.get(id);
  try {
    if (isEmpty(d)) s.removeItem(PREFIX + id);
    else s.setItem(PREFIX + id, JSON.stringify({ ...norm(d), at: Date.now() }));
  } catch { /* storage full or blocked: the draft stays in memory */ }
}

const notify = (id, d, remote) => { for (const f of listeners) f(id, d, remote); };

// Sets the draft of a conversation (a value, or a function of the current one).
export function updateDraft(id, next, delay = DELAY) {
  if (id == null) return EMPTY;
  const d = norm(typeof next === 'function' ? next(readDraft(id)) : next);
  mem.set(id, d);
  clearTimeout(timers.get(id));
  if (delay > 0) timers.set(id, setTimeout(() => write(id), delay)); else write(id);
  notify(id, d, false);
  return d;
}

// After sending: the draft is gone at once, here and in the other windows.
export const clearDraft = (id) => updateDraft(id, EMPTY, 0);

export function flushDrafts() { for (const id of [...timers.keys()]) write(id); }

export const hasDraft = (id) => !isEmpty(readDraft(id));

export function onDraft(f) { listeners.add(f); return () => listeners.delete(f); }

// Another window changed a draft. A write of ours still pending means it is being typed here: ours wins.
export function onStorage(e) {
  if (!e.key?.startsWith(PREFIX)) return;
  const id = e.key.slice(PREFIX.length);
  if (timers.has(id)) return;
  const d = parse(e.newValue);
  mem.set(id, d);
  notify(id, d, true);
}

export function pruneDrafts(now = Date.now()) {
  const s = store();
  if (!s) return;
  for (let i = s.length - 1; i >= 0; i--) {
    const k = s.key(i);
    if (!k?.startsWith(PREFIX)) continue;
    try { const d = JSON.parse(s.getItem(k)); if (isEmpty(d) || !(now - (d.at || 0) < MAX_AGE)) s.removeItem(k); } catch { s.removeItem(k); }
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', onStorage);
  window.addEventListener('pagehide', flushDrafts);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushDrafts(); });
  pruneDrafts();
}

// The draft of conversation `id`, and its setter. `editing()` says the field is being typed in: a change
// coming from another window then waits (it isn't pasted over what is being written).
export function useDraft(id, { editing } = {}) {
  const [state, setState] = useState(() => ({ id, d: readDraft(id) }));
  const editingRef = useRef(editing);
  editingRef.current = editing;
  let current = state;
  if (state.id !== id) { current = { id, d: readDraft(id) }; setState(current); }
  useEffect(() => onDraft((did, d, remote) => {
    if (did !== id) return;
    if (remote && editingRef.current?.()) return;
    setState({ id, d });
  }), [id]);
  // Built on what is shown (not on the cache, which may hold another window's version not taken here).
  const shown = useRef(current.d);
  shown.current = current.d;
  const set = useCallback((next) => {
    const d = updateDraft(id, typeof next === 'function' ? next(shown.current) : next);
    shown.current = d;
    return d;
  }, [id]);
  return [current.d, set];
}

// Focus a field holding a restored draft with the caret at the end (where the writing goes on).
export function focusEnd(el) {
  if (!el) return;
  el.focus();
  const n = el.value.length;
  try { el.setSelectionRange(n, n); } catch { /* not a text field */ }
}

// Re-renders when any draft changes (for "Brouillon" marks).
export function useDraftsVersion() {
  const [v, setV] = useState(0);
  useEffect(() => onDraft(() => setV((x) => x + 1)), []);
  return v;
}
