// Global keyboard shortcuts (App.jsx). Digits are read from e.code (physical key), not e.key: on a French
// AZERTY Mac, ⌘ + the "1" key gives e.key '&' (and ⌥⌘ gives other symbols), so e.key never matches '1'.
// Letters stay on e.key so ⌘K / ⌘N / ⌘, follow the layout the user sees.

const digitOf = (code) => {
  const m = /^(?:Digit|Numpad)([1-9])$/.exec(code || '');
  return m ? Number(m[1]) : 0;
};

// → { type: 'new' | 'search' | 'settings' | 'reopen' } | { type: 'nav' | 'ws', index } | null
export function shortcutFor(e) {
  if (!e.metaKey && !e.ctrlKey) return null;
  const n = digitOf(e.code);
  if (n) {
    if (e.shiftKey) return null;
    return { type: e.altKey ? 'ws' : 'nav', index: n - 1 };
  }
  if (e.altKey) return null;
  // ⌘⇧T (Ctrl+Shift+T): reopen the last closed tab. Physical key, like Chrome (T sits at the same place in AZERTY).
  if (e.code === 'KeyT' && e.shiftKey) return { type: 'reopen' };
  const k = (e.key || '').toLowerCase();
  if (k === 'n' && !e.shiftKey) return { type: 'new' };
  if (k === 'k') return { type: 'search' };
  if (k === ',') return { type: 'settings' };
  return null;
}

// Agent chat tabs: ⌥⌘← / ⌥⌘→ (Ctrl+Alt elsewhere) and ⌃Tab / ⌃⇧Tab → -1 | 1, else 0. Arrows are read from
// e.code. ⌃Tab mostly reaches the page in an installed app window only (a browser tab keeps it).
export function tabStep(e, isMac) {
  const arrow = e.code === 'ArrowLeft' ? -1 : e.code === 'ArrowRight' ? 1 : 0;
  if (arrow && e.altKey && !e.shiftKey && (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return arrow;
  if (e.code === 'Tab' && e.ctrlKey && !e.metaKey && !e.altKey) return e.shiftKey ? -1 : 1;
  return 0;
}

// The tab next to `active` in `ids`, going round at both ends.
export function stepTab(ids, active, step) {
  if (!ids.length) return null;
  const i = ids.indexOf(active);
  if (i < 0) return ids[0];
  return ids[(i + step + ids.length) % ids.length];
}
