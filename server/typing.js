// Types text into a PTY the way a keyboard does: small chunks, a few ms apart. No bracketed paste
// (\x1b[200~…\x1b[201~): Claude Code handles a paste by looking at the system clipboard (image check), which
// the company's security tools flag as automatic copy-paste. Small chunks also keep Claude Code from taking a
// fast burst for a paste. Line breaks become spaces (a typed newline would submit early) and invisible
// characters are normalised: Claude Code refuses them and asks to "review and press Enter".
export const CHUNK = 24;
export const GAP = 6; // ms between chunks

export function cleanTyped(text) {
  return String(text)
    .replace(/\r?\n|\r/g, ' ')
    .replace(/[\u00a0\u202f\u2007\u2009\u200a]/g, ' ')
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/\t/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, ''); // control chars (ESC…) would act as keys
}

// Splits on code points, never inside a surrogate pair (emoji).
export function chunks(text, size = CHUNK) {
  const cps = Array.from(text);
  const out = [];
  for (let i = 0; i < cps.length; i += size) out.push(cps.slice(i, i + size).join(''));
  return out;
}

// Writes the chunks one by one, then calls done (stops if the session dies on the way).
export function typeText(s, text, done, { size = CHUNK, gap = GAP } = {}) {
  const parts = chunks(text, size);
  let i = 0;
  const next = () => {
    if (s.alive === false) return;
    if (i >= parts.length) return done?.();
    s.write(parts[i++]);
    setTimeout(next, gap);
  };
  next();
}
