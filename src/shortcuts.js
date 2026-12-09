// Global keyboard shortcuts (App.jsx). Digits are read from e.code (physical key), not e.key: on a French
// AZERTY Mac, ⌘ + the "1" key gives e.key '&' (and ⌥⌘ gives other symbols), so e.key never matches '1'.
// Letters stay on e.key so ⌘K / ⌘N / ⌘, follow the layout the user sees.

const digitOf = (code) => {
  const m = /^(?:Digit|Numpad)([1-9])$/.exec(code || '');
  return m ? Number(m[1]) : 0;
};

// → { type: 'new' | 'search' | 'settings' } | { type: 'nav' | 'ws', index } | null
export function shortcutFor(e) {
  if (!e.metaKey && !e.ctrlKey) return null;
  const n = digitOf(e.code);
  if (n) {
    if (e.shiftKey) return null;
    return { type: e.altKey ? 'ws' : 'nav', index: n - 1 };
  }
  if (e.altKey) return null;
  const k = (e.key || '').toLowerCase();
  if (k === 'n' && !e.shiftKey) return { type: 'new' };
  if (k === 'k') return { type: 'search' };
  if (k === ',') return { type: 'settings' };
  return null;
}
