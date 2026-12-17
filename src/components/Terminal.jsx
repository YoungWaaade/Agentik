import { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { wsUrl, uploadFile } from '../api.js';
import { activeTheme, onThemeChange } from '../theme.js';
import { accentNow, onAccentChange } from '../accent.js';
import { accentVars } from '../accentColors.js';

// Near-black neutral dark theme (matches --background in styles.css), and a light one on white (lavender-indigo blue for paths
// and links, every colour above 4.5:1; ANSI "white" stays light-ish: TUIs use it as a background tint).
const THEMES = {
  dark: {
    background: '#131314',
    foreground: '#e8e8e8',
    cursor: '#e07850',
    cursorAccent: '#131314',
    selectionBackground: 'rgba(224,120,80,0.25)',
    black: '#131314', red: '#dc6b6b', green: '#7ec699', yellow: '#e5c07b', blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#e8e8e8',
    brightBlack: '#5e5e5e', brightRed: '#e88888', brightGreen: '#98d1a8', brightYellow: '#ecd08f', brightBlue: '#7ec0f5', brightMagenta: '#d494e6', brightCyan: '#73c7d3', brightWhite: '#ffffff',
  },
  light: {
    background: '#f7f7f8',
    foreground: '#1d1d1f',
    cursor: '#1d1d1f',
    cursorAccent: '#f7f7f8',
    selectionBackground: 'rgba(88,98,216,0.18)',
    black: '#000000', red: '#d1293d', green: '#0e7a3e', yellow: '#8f5f00', blue: '#5862d8', magenta: '#8e44ad', cyan: '#00727a', white: '#e5e5ea',
    brightBlack: '#6e6e73', brightRed: '#c0213a', brightGreen: '#0b6b35', brightYellow: '#7a5200', brightBlue: '#4a55c8', brightMagenta: '#7b3699', brightCyan: '#005f66', brightWhite: '#f2f2f7',
  },
};
const FONT = '"JetBrains Mono", "JetBrainsMono Nerd Font", "MesloLGM Nerd Font", "MesloLGM NF", "MesloLGS NF", "MesloLGS Nerd Font", "Hack Nerd Font", "FiraCode Nerd Font", "CaskaydiaCove Nerd Font", "Menlo", "Monaco", "Courier New", monospace';

// Phones get a smaller font so Claude Code's TUI keeps enough columns.
export const isPhone = matchMedia('(max-width: 760px) and (pointer: coarse)').matches;

// Terminals outlive the component that shows them, so switching workspace keeps scrollback and the socket.
const pool = new Map();
// Claude Code paints its own truecolor UI for a dark terminal: in light mode xterm darkens any
// colour that would fall under 4.5:1 against its background.
const CONTRAST = { dark: 1, light: 4.5 };
// In dark mode the cursor and selection follow the accent colour chosen in the Settings.
function themeFor(t) {
  const a = t === 'dark' && accentVars(accentNow(), 'dark');
  return a ? { ...THEMES.dark, cursor: a['--primary'], selectionBackground: `rgba(${a['--primary-rgb']},0.25)` } : THEMES[t];
}
const retheme = () => { const t = activeTheme(); pool.forEach((e) => { e.term.options.theme = themeFor(t); e.term.options.minimumContrastRatio = CONTRAST[t]; }); };
onThemeChange(retheme);
onAccentChange(retheme);

function create(key) {
  const el = document.createElement('div');
  el.className = 'xterm-host';
  const term = new XTerm({
    fontFamily: FONT,
    fontSize: isPhone ? 11 : 14,
    lineHeight: 1,
    letterSpacing: 0,
    fontWeight: 'normal',
    minimumContrastRatio: CONTRAST[activeTheme()],
    cursorStyle: 'block',
    cursorBlink: true,
    cursorInactiveStyle: 'outline',
    allowProposedApi: true,
    scrollback: 10000,
    macOptionIsMeta: false,
    theme: themeFor(activeTheme()),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon((e, uri) => open(uri, '_blank')));
  const unicode = new Unicode11Addon();
  term.loadAddon(unicode);
  term.unicode.activeVersion = '11';
  const entry = { key, el, term, fit, sock: null, opened: false, onExit: new Set() };
  term.onTitleChange((t) => {
    titles.set(key, t);
    titleSubs.get(key)?.forEach((f) => f(t));
  });

  const send = (m) => entry.sock?.readyState === 1 && entry.sock.send(JSON.stringify(m));
  entry.send = send;
  term.onData((d) => send({ type: 'input', data: d }));
  // Shift+Enter → newline in Claude Code instead of submit.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type === 'keydown' && e.key === 'Enter' && e.shiftKey) {
      send({ type: 'input', data: '\x1b\r' });
      return false;
    }
    return true;
  });

  // Shown or resized, Claude Code clears the screen and reprints the whole conversation, which would
  // scroll by visibly for a few frames. In the moment after that, a redraw is held back (the old
  // content stays on screen) until the output goes quiet, then written at once while hidden.
  const hidden = (data) => {
    el.style.visibility = 'hidden';
    term.write(data, () => { term.scrollToBottom(); el.style.visibility = ''; });
  };
  let hold = null;
  const flush = () => {
    clearTimeout(hold.quiet);
    clearTimeout(hold.cap);
    const data = hold.chunks.join('');
    hold = null;
    hidden(data);
  };
  entry.settle = (ms = 1000) => { entry.settleUntil = performance.now() + ms; };
  const output = (data) => {
    if (!hold && performance.now() < (entry.settleUntil || 0) && (/\x1b\[[23]J/.test(data) || data.length > 32768)) {
      hold = { chunks: [], cap: setTimeout(flush, 2000) };
    }
    if (!hold) return term.write(data);
    hold.chunks.push(data);
    clearTimeout(hold.quiet);
    hold.quiet = setTimeout(flush, 150);
  };

  const connect = () => {
    const sock = new WebSocket(wsUrl(`/ws/term?key=${encodeURIComponent(key)}`));
    entry.sock = sock;
    sock.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type === 'output') output(m.data);
      else if (m.type === 'reset') {
        if (hold) { clearTimeout(hold.quiet); clearTimeout(hold.cap); hold = null; }
        term.reset();
        hidden(m.data);
        entry.alive = m.alive;
        // Nudge the TUI into a full redraw at our real size.
        const { cols, rows } = term;
        entry.settle();
        send({ type: 'resize', cols: Math.max(2, cols - 1), rows });
        setTimeout(() => send({ type: 'resize', cols, rows }), 60);
      } else if (m.type === 'exit') {
        entry.alive = false;
        entry.onExit.forEach((f) => f());
      }
    };
    sock.onclose = () => {
      if (pool.get(key) === entry) entry.retry = setTimeout(connect, 2000);
    };
  };
  entry.connect = connect;
  pool.set(key, entry);
  return entry;
}

// OSC window titles set by the program (Claude Code sets e.g. "✳ Fix login").
const titles = new Map();
const titleSubs = new Map();

export function useTerminalTitle(key) {
  const [title, setTitle] = useState(() => titles.get(key) || '');
  useEffect(() => {
    setTitle(titles.get(key) || '');
    if (!titleSubs.has(key)) titleSubs.set(key, new Set());
    titleSubs.get(key).add(setTitle);
    return () => titleSubs.get(key)?.delete(setTitle);
  }, [key]);
  return title;
}

export function killTerminal(key) {
  const e = pool.get(key);
  if (!e) return;
  e.send({ type: 'kill' });
  pool.delete(key);
  clearTimeout(e.retry);
  setTimeout(() => { e.sock?.close(); e.term.dispose(); }, 50);
}

export function sendInput(key, data) {
  pool.get(key)?.send({ type: 'input', data });
}

// Files dropped/pasted in a terminal are saved by the hub and typed in as paths: Claude Code turns
// an image path into an attached image ([Image #1]). Nothing is submitted, the user finishes the prompt.
export async function attachToTerminal(key, files) {
  const list = [...(files || [])].slice(0, 8);
  if (!list.length) return;
  const paths = [];
  for (const f of list) paths.push((await uploadFile(f)).path);
  const quoted = paths.map((p) => (/[^\w./-]/.test(p) ? `'${p.replace(/'/g, "'\\''")}'` : p));
  // Typed, not sent as a bracketed paste: a simulated paste makes Claude Code look at the clipboard.
  pool.get(key)?.send({ type: 'input', data: `${quoted.join(' ')} ` });
  pool.get(key)?.term.focus();
}

export function focusTerminal(key) {
  pool.get(key)?.term.focus();
}

export function restartTerminal(key) {
  pool.get(key)?.send({ type: 'restart' });
}

export function disposeTerminals(prefix) {
  for (const [k, e] of pool) {
    if (!k.startsWith(prefix)) continue;
    pool.delete(k);
    clearTimeout(e.retry);
    e.sock?.close();
    e.term.dispose();
  }
}

// keyboard=false: no on-screen keyboard when the terminal is tapped (the phone view has its own input bar).
export default function Terminal({ termKey, active = true, keyboard = true }) {
  const box = useRef(null);
  useEffect(() => {
    const entry = pool.get(termKey) || create(termKey);
    box.current.appendChild(entry.el);
    if (!entry.opened) {
      entry.term.open(entry.el);
      entry.opened = true;
      // Mobile Safari keeps losing WebGL contexts: phones use the DOM renderer.
      if (!isPhone) try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose());
        entry.term.loadAddon(webgl);
      } catch {}
      entry.fit.fit();
      entry.connect();
    }
    if (!keyboard) entry.term.textarea?.setAttribute('inputmode', 'none');
    entry.settle();
    const doFit = () => {
      if (!box.current?.offsetWidth) return;
      try {
        const { cols, rows } = entry.term;
        entry.fit.fit();
        if (entry.term.cols !== cols || entry.term.rows !== rows) entry.settle();
        entry.send({ type: 'resize', cols: entry.term.cols, rows: entry.term.rows });
      } catch {}
    };
    const ro = new ResizeObserver(doFit);
    ro.observe(box.current);
    requestAnimationFrame(doFit);
    const host = box.current;
    // The PTY is shared with other devices: take its size back when coming back to this one.
    const onVisible = () => !document.hidden && doFit();
    addEventListener('focus', doFit);
    document.addEventListener('visibilitychange', onVisible);
    host.addEventListener('focusin', doFit);
    // Images pasted (⌘V) or files dropped on the terminal become attachments.
    const onPaste = (e) => {
      const files = [...(e.clipboardData?.files || [])];
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      attachToTerminal(termKey, files).catch((err) => alert(err.message));
    };
    const onDragOver = (e) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); host.classList.add('dropping'); } };
    const onDragLeave = (e) => { if (!host.contains(e.relatedTarget)) host.classList.remove('dropping'); };
    const onDrop = (e) => {
      host.classList.remove('dropping');
      if (!e.dataTransfer?.files.length) return;
      e.preventDefault();
      attachToTerminal(termKey, e.dataTransfer.files).catch((err) => alert(err.message));
    };
    host.addEventListener('paste', onPaste, true);
    host.addEventListener('dragover', onDragOver);
    host.addEventListener('dragleave', onDragLeave);
    host.addEventListener('drop', onDrop);
    return () => {
      host.removeEventListener('paste', onPaste, true);
      host.removeEventListener('dragover', onDragOver);
      host.removeEventListener('dragleave', onDragLeave);
      host.removeEventListener('drop', onDrop);
      ro.disconnect();
      removeEventListener('focus', doFit);
      document.removeEventListener('visibilitychange', onVisible);
      host.removeEventListener('focusin', doFit);
      if (entry.el.parentNode === host) host.removeChild(entry.el);
    };
  }, [termKey]);

  useEffect(() => {
    if (active) setTimeout(() => pool.get(termKey)?.term.focus(), 30);
  }, [active, termKey]);

  return <div className="term-box" ref={box} />;
}
