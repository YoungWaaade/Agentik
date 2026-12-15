// The chat's writing field, plus what it holds beyond text: links on words and long pasted texts.
// - Select words, paste a URL (⌘V): the words become a link (the text doesn't change). ⌘⇧U links the
//   selection (or the word at the caret) through a small URL box. Links are drawn on a transparent layer over
//   the field, clicks going through (the field stays a plain textarea: caret, selection, undo, IME and mobile keyboards are the browser's).
// - A long paste (> 800 characters or > 10 lines) becomes a folded block next to the attachments.
// Everything lives in the conversation's draft ({ text, links, pastes }), sent through compose().
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LuLink, LuPencil, LuUnlink, LuFileText, LuX, LuChevronRight } from 'react-icons/lu';
import { Modal } from './ui.jsx';
import { adjustLinks, addLink, removeLink, linkAt, wordAt, pastedUrl, segments, shortUrl, isLongPaste, newPaste, lineCount, firstLine } from '../compose.js';
import { safeHref } from '../links.js';

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const LINK_KEY = IS_MAC ? '⌘⇧U' : 'Ctrl+Shift+U';
// Styles the highlight layer takes from the field, so its words sit exactly under the field's.
const MIRROR = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textIndent', 'tabSize',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'boxSizing'];

// `draft`/`setDraft` from useDraft; `onFiles(files)` gets pasted files (returns true when taken).
export function ComposeField({ inputRef, draft, setDraft, onFiles, onKeyDown, placeholder, className = '', foldPastes = true }) {
  const own = useRef(null);
  const ta = inputRef || own;
  const layer = useRef(null);
  const [sel, setSel] = useState(null); // { start, end } while the field has the focus
  const [box, setBox] = useState(null); // URL box: { start, end, url }
  const [hover, setHover] = useState(null); // URL under the mouse
  const { text, links } = draft;

  useLayoutEffect(() => {
    const el = ta.current, l = layer.current;
    if (!el || !l) return;
    const cs = getComputedStyle(el);
    for (const k of MIRROR) l.style[k] = cs[k];
    l.style.borderStyle = 'solid';
    l.style.borderColor = 'transparent';
    l.scrollTop = el.scrollTop;
  });

  // The caret moves without input (arrows, clicks, code): selectionchange says where it is.
  useEffect(() => {
    const on = () => readSel();
    document.addEventListener('selectionchange', on);
    ta.current?.addEventListener('selectionchange', on);
    const el = ta.current;
    return () => { document.removeEventListener('selectionchange', on); el?.removeEventListener('selectionchange', on); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const setText = (v) => setDraft((d) => ({ ...d, text: v, links: adjustLinks(d.text, v, d.links) }));
  const readSel = () => {
    const el = ta.current;
    if (el && document.activeElement === el) setSel((o) => (o && o.start === el.selectionStart && o.end === el.selectionEnd ? o : { start: el.selectionStart, end: el.selectionEnd }));
  };
  const refocus = (start, end = start) => requestAnimationFrame(() => { const el = ta.current; if (!el) return; el.focus(); try { el.setSelectionRange(start, end); } catch { /* gone */ } readSel(); });

  const link = (start, end, url) => { setDraft((d) => ({ ...d, links: addLink(d.text, d.links, start, end, url) })); };
  const openBox = () => {
    const el = ta.current;
    let a = el.selectionStart, b = el.selectionEnd;
    const at = linkAt(links, a);
    if (a === b) { const r = at ? [at.start, at.end] : wordAt(text, a); if (!r) return; [a, b] = r; }
    if (!text.slice(a, b).trim()) return;
    setBox({ start: a, end: b, url: at && at.start <= a && at.end >= b ? at.url : '' });
  };
  const closeBox = (url) => {
    const b = box;
    setBox(null);
    if (url != null && safeHref(url.trim())) link(b.start, b.end, url.trim());
    refocus(b.end);
  };

  const onPaste = (e) => {
    const cd = e.clipboardData;
    if (onFiles && cd.files?.length && onFiles(cd.files)) { e.preventDefault(); return; }
    const pasted = cd.getData('text/plain');
    const el = e.currentTarget, a = el.selectionStart, b = el.selectionEnd;
    // A URL pasted on selected words links them (a URL pasted over a selected URL replaces it, as usual).
    const url = pastedUrl(pasted);
    if (url && b > a && text.slice(a, b).trim() && !pastedUrl(text.slice(a, b))) {
      e.preventDefault();
      link(a, b, url);
      refocus(b);
      return;
    }
    if (foldPastes && isLongPaste(pasted)) {
      e.preventDefault();
      setDraft((d) => ({ ...d, pastes: [...d.pastes, newPaste(pasted)] }));
    }
  };

  const keyDown = (e) => {
    if (!e.nativeEvent.isComposing && e.code === 'KeyU' && e.shiftKey && !e.altKey && (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) {
      e.preventDefault();
      openBox();
      return;
    }
    onKeyDown?.(e);
  };

  // The link under the mouse (the layer lets the mouse through: its boxes say where the words are).
  const onMove = (e) => {
    if (!links.length) { if (hover) setHover(null); return; }
    let found = null;
    for (const s of layer.current?.querySelectorAll('[data-link]') || []) {
      for (const r of s.getClientRects()) if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) found = s.dataset.link;
    }
    if (found !== hover) setHover(found);
  };

  const caret = sel && linkAt(links, sel.start);
  const onLink = !box && caret && sel.end <= caret.end && sel.end >= caret.start ? caret : null;
  const pending = box && { start: box.start, end: box.end };
  return (
    <div className={`compose-field ${className}`}>
      <div ref={layer} className="compose-layer" aria-hidden="true">
        {segments(text, pending ? [...links.filter((l) => l.end <= pending.start || l.start >= pending.end), { ...pending, url: '', pending: true }] : links).map((s, i) => (s.link
          ? <span key={i} data-link={s.link.url} className={`compose-link ${s.link.pending ? 'pending' : ''} ${onLink && s.link.start === onLink.start ? 'current' : ''}`}>{s.text}</span>
          : <span key={i}>{s.text}</span>))}
        {'​'}
      </div>
      <textarea ref={ta} rows={1} value={text} placeholder={placeholder} title={hover || undefined}
        onChange={(e) => { setText(e.target.value); readSel(); }} onPaste={onPaste} onKeyDown={keyDown}
        onSelect={readSel} onFocus={readSel} onBlur={() => setTimeout(() => { if (document.activeElement !== ta.current) setSel(null); }, 150)}
        onScroll={(e) => { if (layer.current) layer.current.scrollTop = e.currentTarget.scrollTop; }}
        onMouseMove={onMove} onMouseLeave={() => setHover(null)} />
      {box && <LinkBox initial={box.url} label={text.slice(box.start, box.end)} onDone={closeBox} />}
      {onLink && (
        <div className="compose-pop link-bar" onMouseDown={(e) => e.preventDefault()}>
          <LuLink size={13} className="muted-icon" />
          <a className="link-bar-url" href={onLink.url} target="_blank" rel="noopener noreferrer" title={onLink.url}>{shortUrl(onLink.url, 44)}</a>
          <button className="iconbtn size-6" title={`Modifier le lien (${LINK_KEY})`} aria-label="Modifier le lien" onClick={() => setBox({ start: onLink.start, end: onLink.end, url: onLink.url })}><LuPencil size={13} /></button>
          <button className="iconbtn size-6" title="Retirer le lien" aria-label="Retirer le lien" onClick={() => { setDraft((d) => ({ ...d, links: removeLink(d.links, onLink) })); refocus(sel.start); }}><LuUnlink size={13} /></button>
        </div>
      )}
    </div>
  );
}

// Small box asking for the URL of the selected words.
function LinkBox({ initial, label, onDone }) {
  const [url, setUrl] = useState(initial);
  const valid = !!safeHref(url.trim());
  return (
    <form className="compose-pop link-box" onSubmit={(e) => { e.preventDefault(); if (valid) onDone(url); }}>
      <LuLink size={13} className="muted-icon" />
      <input autoFocus value={url} placeholder={`Lien pour « ${label.length > 30 ? label.slice(0, 29) + '…' : label} »`} aria-label="Adresse du lien"
        onChange={(e) => setUrl(e.target.value)} onBlur={() => onDone(null)}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onDone(null); } }} />
      <button type="submit" className="btn-primary link-box-ok" disabled={!valid} onMouseDown={(e) => e.preventDefault()}>Lier</button>
    </form>
  );
}

// A long pasted text waiting to be sent: folded, opens to read or edit, × removes it.
export function PasteChip({ paste, onOpen, onRemove }) {
  return (
    <span className="paste-chip">
      <button type="button" className="paste-chip-body" title="Voir ou modifier le texte collé" onClick={onOpen}>
        <LuFileText size={14} className="paste-chip-icon" />
        <span className="paste-chip-text">
          <span className="paste-chip-title">Texte collé · {lineCount(paste.text)} lignes</span>
          <span className="paste-chip-line">{firstLine(paste.text)}</span>
        </span>
      </button>
      {onRemove && <button type="button" className="att-remove paste-chip-remove" title="Retirer" aria-label="Retirer le texte collé" onClick={onRemove}><LuX size={11} /></button>}
    </span>
  );
}

export function PasteEditor({ paste, onSave, onClose }) {
  const [v, setV] = useState(paste.text);
  return (
    <Modal title={`Texte collé · ${lineCount(v)} lignes`} onClose={onClose} className="modal-wide paste-modal">
      <textarea className="paste-edit" value={v} onChange={(e) => setV(e.target.value)} spellCheck={false} autoFocus />
      <div className="paste-modal-foot">
        <button className="btn-ghost" onClick={onClose}>Annuler</button>
        <button className="btn-primary" disabled={!v.trim()} onClick={() => onSave(v)}>Enregistrer</button>
      </div>
    </Modal>
  );
}

// A pasted block in a sent message: folded on one line, a click unfolds it.
export function PastedBlock({ text }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`pasted-block ${open ? 'open' : ''}`}>
      <button type="button" className="pasted-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <LuChevronRight size={13} className="pasted-chevron" />
        <LuFileText size={13} />
        <span className="pasted-title">Texte collé · {lineCount(text)} lignes</span>
        {!open && <span className="pasted-line">{firstLine(text)}</span>}
      </button>
      {open && <pre className="pasted-body">{text}</pre>}
    </div>
  );
}
