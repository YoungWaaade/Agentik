import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { LuArrowUp, LuSquare, LuSettings2, LuFolder, LuFolderPlus, LuPlay, LuLayers, LuEye, LuSend, LuArchive, LuBrain, LuSearch, LuGlobe, LuWrench, LuCheck, LuX, LuLoaderCircle, LuMegaphone, LuUsers, LuBot, LuHistory, LuChevronDown, LuPlus, LuMessageSquare, LuImage, LuClock, LuPencil, LuReply, LuCopy, LuCpu } from 'react-icons/lu';
import { api, ago, uploadFile, attachableFiles, ATTACH_ACCEPT } from '../api.js';
import { useChat, useConvs, loadConvs, setViewing, useChatBadges } from '../chatStore.js';
import BotAvatar from './BotAvatar.jsx';
import { AttachmentChip, Lightbox } from './Attachments.jsx';
import MissionStrip from './MissionStrip.jsx';
import TakenPill from './TakenPill.jsx';
import TabSwitcher, { useRevealActive } from './TabSwitcher.jsx';
import { pushClosed } from '../closedTabs.js';
import { useConvOrder, sortByOrder, moveId, saveOrder, useTabDrag } from '../tabOrder.js';
import { safeHref, trimUrl, isPath } from '../links.js';
import { CSV, plainCell } from '../csv.js';
import { parseBlocks } from '../markdown.js';
import DataTable from './DataTable.jsx';
import { tabStep, stepTab } from '../shortcuts.js';
import CsvPreview from './CsvPreview.jsx';
import { quoteOf, plainText, truncate } from '../reply.js';
import { useDraft, updateDraft, clearDraft, hasDraft, useDraftsVersion, focusEnd } from '../drafts.js';
import { ComposeField, PasteChip, PasteEditor, PastedBlock } from './Composer.jsx';
import { compose, splitPastes, foldPastes, shortUrl } from '../compose.js';

const ICONS = { folder: LuFolder, 'folder-plus': LuFolderPlus, play: LuPlay, layers: LuLayers, eye: LuEye, send: LuSend, archive: LuArchive, brain: LuBrain, search: LuSearch, globe: LuGlobe, tool: LuWrench, users: LuUsers, bot: LuBot, image: LuImage, clock: LuClock };
const SUGGESTIONS = [
  'Qu\'est-ce que tu peux faire pour moi ?',
  'Fais le point sur mes sessions en cours',
];

const ext = (key, href, label) => <a key={key} href={href} target="_blank" rel="noopener noreferrer">{label}</a>;
// A bare URL: long ones are shown shortened (domain + folded path), the whole address in the tooltip.
const bareLink = (key, href, t) => { const s = shortUrl(t); return <a key={key} href={href} target="_blank" rel="noopener noreferrer" title={s !== t ? t : undefined}>{s}</a>; };

// The user's own words: only links are taken from Markdown (a "*" typed stays a "*"), pasted blocks fold.
function userLinks(text) {
  const parts = [];
  const re = /\[((?:\\.|[^\]\\])+)\]\((https?:\/\/[^)\s]+)\)|https?:\/\/[^\s<>]+/g;
  let last = 0, m, k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    let t = m[0];
    if (m[1]) {
      const href = safeHref(m[2]);
      const label = m[1].replace(/\\(.)/g, '$1');
      parts.push(href ? <a key={k++} href={href} target="_blank" rel="noopener noreferrer" title={href}>{label}</a> : label);
    } else {
      t = trimUrl(t);
      const href = safeHref(t);
      parts.push(href ? bareLink(k++, href, t) : t);
      re.lastIndex = m.index + t.length;
    }
    last = m.index + t.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}
export function UserText({ text }) {
  return splitPastes(text).map((p, i) => (p.paste != null
    ? <PastedBlock key={i} text={p.paste} />
    : <div key={i} className="msg-bubble">{userLinks(p.text)}</div>));
}

// Inline Markdown: **bold**, *italic*, ~~strike~~, `code`, links.
function inline(text) {
  const parts = [];
  const re = /(\*\*[^*]+\*\*|~~[^~]+~~|`[^`]+`|\[(?:\\.|[^\]\\])+\]\([^)]+\)|\*[^*]+\*|https?:\/\/[^\s<>]+)/g;
  let last = 0, m, k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    let t = m[0];
    if (t.startsWith('**')) parts.push(<strong key={k++}>{t.slice(2, -2)}</strong>);
    else if (t.startsWith('~~')) parts.push(<del key={k++}>{t.slice(2, -2)}</del>);
    else if (t.startsWith('`')) parts.push(<code key={k++}>{t.slice(1, -1)}</code>);
    else if (t.startsWith('[')) {
      const [, esc, raw] = /\[((?:\\.|[^\]\\])+)\]\(([^)]+)\)/.exec(t);
      const label = esc.replace(/\\(.)/g, '$1');
      const href = safeHref(raw);
      // Local files can't be opened from the page: show the path, not a dead link.
      if (href) parts.push(ext(k++, href, label));
      else if (isPath(raw)) parts.push(<Fragment key={k++}>{label !== raw.trim() && <>{label} </>}<code className="msg-path" title="Chemin local">{raw.trim()}</code></Fragment>);
      else parts.push(label);
    } else if (t.startsWith('http')) {
      t = trimUrl(t);
      const href = safeHref(t);
      parts.push(href ? bareLink(k++, href, t) : t);
      re.lastIndex = m.index + t.length; // the trimmed punctuation goes back to the text
    } else parts.push(<em key={k++}>{t.slice(1, -1)}</em>);
    last = m.index + t.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

const renderCell = (c) => inline(c);

// Markdown of a reply (blocks from markdown.js): paragraphs, headings, quotes, lists, code, separators,
// and tables as the chat's table.
function blocks(list, name, key) {
  return list.map((b, i) => {
    const k = `${key}.${i}`;
    switch (b.type) {
      case 'heading': { const H = `h${Math.min(b.level + 2, 6)}`; return <H key={k} className={`md-h md-h${b.level}`}>{inline(b.text)}</H>; }
      case 'quote': return <blockquote key={k} className="md-quote">{blocks(b.children, name, k)}</blockquote>;
      case 'list': {
        const items = b.items.map((it, j) => <li key={j}>{blocks(it.children, name, `${k}.${j}`)}</li>);
        return b.ordered ? <ol key={k} start={b.start === 1 ? undefined : b.start}>{items}</ol> : <ul key={k}>{items}</ul>;
      }
      case 'code': return <pre key={k} className="md-pre"><code>{b.text}</code></pre>;
      case 'hr': return <hr key={k} className="md-hr" />;
      case 'table': return <DataTable key={k} header={b.header} rows={b.rows} align={b.align} render={renderCell} plain={plainCell} name={name} className="dt-md" />;
      default: return <p key={k}>{b.lines.map((l, j) => <Fragment key={j}>{j > 0 && <br />}{inline(l)}</Fragment>)}</p>;
    }
  });
}

export function Markdown({ text, name }) {
  const parsed = useMemo(() => parseBlocks(text), [text]);
  return blocks(parsed, name, 'b');
}

// "[Supersept] La session « X » (id …) vient de terminer. …" → "Session « X » terminée"
function systemLabel(text) {
  const reply = /^\[Supersept\] (.+?) a répondu/.exec(text || '');
  if (reply) return `${reply[1]} a répondu`;
  const m = /La session « (.+?) » \(id [^)]+\) (vient de terminer|attend une réponse)/.exec(text || '');
  if (!m) return text;
  return m[2] === 'vient de terminer' ? `Session « ${m[1]} » terminée` : `Session « ${m[1]} » attend une réponse`;
}

const convTitle = (c) => c.title || (c.first ? foldPastes(c.first).replace(/\s+/g, ' ').slice(0, 60) : 'Nouvelle conversation');
const lastKey = (slug) => `supersept.conv.${slug}`;
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

// Inline rename: Enter saves, Escape cancels, an empty name is refused (the field stays open, in red);
// leaving the field saves a non-empty name and cancels an empty one.
function RenameField({ initial, onSave, onCancel, className = '' }) {
  const [value, setValue] = useState(initial);
  const [invalid, setInvalid] = useState(false);
  const done = useRef(false);
  const finish = (save) => {
    if (done.current) return;
    const v = value.replace(/\s+/g, ' ').trim();
    if (save && !v) { setInvalid(true); return false; }
    done.current = true;
    if (save && v !== initial) onSave(v); else onCancel();
    return true;
  };
  return (
    <input className={`chat-rename ${className} ${invalid ? 'invalid' : ''}`} autoFocus value={value} maxLength={80}
      aria-label="Nom de la conversation" title={invalid ? 'Le nom ne peut pas être vide' : undefined}
      onFocus={(e) => e.target.select()}
      onChange={(e) => { setValue(e.target.value); setInvalid(false); }}
      onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      }}
      onBlur={() => { if (finish(true) === false) finish(false); }} />
  );
}
// "Répondre": user and agent messages can be quoted. In the app the user's own messages are "toi".
const quotable = (m) => (m.role === 'user' || m.role === 'assistant') && m.id && m.text?.trim();
const quoteAuthor = (q) => (q.role === 'user' && !q.from ? 'Toi' : q.author);
// One line for the eye: list bullets and line breaks go.
const oneLine = (t) => plainText(foldPastes(t)).replace(/^\s*([-*•]|\d+\.)\s+/gm, '').replace(/\s+/g, ' ');

function ReplyMenu({ x, y, m, onReply, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    const close = (e) => !ref.current?.contains(e.target) && onClose();
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    addEventListener('mousedown', close);
    addEventListener('keydown', esc, true);
    addEventListener('blur', onClose);
    return () => { removeEventListener('mousedown', close); removeEventListener('keydown', esc, true); removeEventListener('blur', onClose); };
  }, [onClose]);
  const copy = () => { navigator.clipboard?.writeText(m.text || '').catch(() => {}); onClose(); };
  return (
    <div ref={ref} className="popover context-menu msg-menu" style={{ left: Math.min(x, innerWidth - 230), top: Math.min(y, innerHeight - 90) }}>
      <button className="popover-item" onClick={() => { onClose(); onReply(m); }}><LuReply size={14} /> Répondre</button>
      <button className="popover-item" onClick={copy}><LuCopy size={14} /> Copier le texte</button>
    </div>
  );
}

// Where the user left a conversation they had scrolled up in (absent = stuck to the bottom).
const scrollPos = new Map();

export default function AgentChat({ agent, go, initialConv = null, convRequest = null }) {
  const { list, loaded } = useConvs(agent.slug);
  const badges = useChatBadges();
  useDraftsVersion(); // tabs mark the conversations that have a draft
  // Open conversations are tabs, in the order they were started; the others stay in the history.
  // Open conversations are tabs: by number, unless the user dragged them into another order (tabOrder.js).
  const convOrder = useConvOrder(agent.slug);
  const open = sortByOrder(list.filter((c) => c.open).sort((a, b) => a.conversation - b.conversation), convOrder, (c) => c.conversation);
  const [active, setActive] = useState(() => {
    const v = localStorage.getItem(lastKey(agent.slug));
    return v === null ? null : Number(v);
  });
  const chat = useChat(agent.slug, active);
  const tabsScroll = useRef(null);
  useRevealActive(tabsScroll, `${active}:${open.length}`);
  const tabDrag = useTabDrag({
    scrollRef: tabsScroll,
    onMove: (id, target, after) => saveOrder(agent.slug, moveId(open.map((c) => c.conversation), id, target, after), list.map((c) => c.conversation)),
  });
  const input = useRef(null);
  // Unsent text and attachments of each conversation, kept across conversations, windows and reloads.
  const draftId = `agent:${agent.slug}:${active ?? 'new'}`;
  const [draft, setDraft] = useDraft(draftId, { editing: () => document.hasFocus() && document.activeElement === input.current });
  const { text, images, pastes } = draft; // images: [{ path, name }], pastes: long pasted texts (compose.js)
  const [editing, setEditing] = useState(null); // pasted block opened in the editor
  const setImages = (f) => setDraft((d) => ({ ...d, images: f(d.images) }));
  const [uploading, setUploading] = useState(false);
  const [viewing, setViewingFile] = useState(null); // attachment shown full size
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState(null);
  const [histOpen, setHistOpen] = useState(false);
  const [renaming, setRenaming] = useState(null); // { conversation, where: 'tab' | 'head' | 'history' }
  const replies = useRef(new Map()); // conversation → quote being answered (not sent yet)
  const [reply, setReply] = useState(null); // { id, role, author, text, from? }
  const [menu, setMenu] = useState(null); // right-click menu on a message: { x, y, m }
  const [flash, setFlash] = useState(null); // id of the quoted message highlighted after a jump
  const list_ = useRef(null);
  const fileInput = useRef(null);

  // Keep the selected tab valid: fall back to the last active open conversation.
  useEffect(() => {
    if (!loaded) return;
    if (active !== null && open.some((c) => c.conversation === active)) return;
    const next = list.find((c) => c.open);
    setActive(next ? next.conversation : null);
  }, [loaded, list, active]);
  useEffect(() => {
    if (active !== null) localStorage.setItem(lastKey(agent.slug), String(active));
    setViewing(agent.slug, active);
    setReply(replies.current.get(active) || null);
    focusEnd(input.current);
  }, [agent.slug, active]);
  useEffect(() => () => setViewing(null), []);
  // A conversation opens on its last message, before the first paint: no visible scrolling. While the view
  // is stuck to the bottom, late content (messages loading, images) keeps it there; a scroll up unsticks it.
  const stick = useRef(true);
  const lastTop = useRef(0);
  const opened = useRef(0); // when the conversation was shown: content arriving soon after jumps, later it glides
  const convKey = `${agent.slug}:${active}`;
  const toBottom = (smooth) => {
    const el = list_.current;
    if (!el) return;
    if (smooth) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    else el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(() => {
    const el = list_.current;
    if (!el) return;
    const saved = scrollPos.get(convKey);
    stick.current = saved === undefined;
    opened.current = performance.now();
    if (stick.current) toBottom(false);
    else el.scrollTop = saved;
    lastTop.current = el.scrollTop;
    return () => { if (!stick.current) scrollPos.set(convKey, lastTop.current); else scrollPos.delete(convKey); };
  }, [convKey, chat?.loaded]);
  useLayoutEffect(() => {
    if (stick.current) toBottom(performance.now() - opened.current > 1500);
  }, [chat?.messages.length, chat?.busy]);
  useEffect(() => {
    const el = list_.current;
    const col = el?.firstElementChild;
    if (!col) return;
    const onScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      if (atBottom) stick.current = true;
      else if (el.scrollTop < lastTop.current - 2) stick.current = false; // only the user scrolls up
      lastTop.current = el.scrollTop;
    };
    const ro = new ResizeObserver(() => { if (stick.current) toBottom(performance.now() - opened.current > 1500); });
    el.addEventListener('scroll', onScroll, { passive: true });
    ro.observe(col);
    return () => { el.removeEventListener('scroll', onScroll); ro.disconnect(); };
  }, []);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(180, el.scrollHeight) + 'px';
  }, [text]);

  const select = async (c) => {
    setHistOpen(false);
    if (!c.open) { await api.patch(`/api/agents/${agent.slug}/conversations/${c.conversation}`, { open: true }); await loadConvs(agent.slug); }
    setActive(c.conversation);
  };
  // #/agent/<slug>/<n> (History): open that conversation as a tab, then drop it from the address. convRequest is
  // new on every address change, so asking again for the same conversation (after switching tabs) still works.
  useEffect(() => {
    if (!loaded || initialConv == null) return;
    const c = list.find((x) => x.conversation === initialConv);
    if (c) select(c);
    history.replaceState(null, '', `#/agent/${agent.slug}`);
  }, [loaded, initialConv, convRequest]); // eslint-disable-line react-hooks/exhaustive-deps
  const newConv = async () => {
    const r = await api.post(`/api/agents/${agent.slug}/conversations`);
    await loadConvs(agent.slug);
    setActive(r.conversation);
  };
  const closeConv = async (c) => {
    if (c.conversation === active) {
      const i = open.findIndex((x) => x.conversation === c.conversation);
      const next = open[i + 1] || open[i - 1];
      setActive(next ? next.conversation : null);
    }
    await api.patch(`/api/agents/${agent.slug}/conversations/${c.conversation}`, { open: false });
    pushClosed({ kind: 'conv', agent: agent.slug, conversation: c.conversation }); // ⌘⇧T reopens it
    loadConvs(agent.slug);
  };
  const rename = async (c, title) => {
    setRenaming(null);
    if (title === convTitle(c)) return;
    try { await api.patch(`/api/agents/${agent.slug}/conversations/${c.conversation}`, { title }); await loadConvs(agent.slug); }
    catch (e) { setError(e.message); }
  };
  const renameField = (c, where, className) => renaming?.conversation === c.conversation && renaming.where === where && (
    <RenameField key={`${where}:${c.conversation}`} className={className} initial={convTitle(c)} onSave={(t) => rename(c, t)} onCancel={() => setRenaming(null)} />
  );
  const activeConv = open.find((c) => c.conversation === active) || null;

  // ⌘W (Ctrl+W elsewhere) closes the open conversation instead of the window. Browsers only let a page
  // take this shortcut in an installed app window (PWA); in a regular tab, Chrome closes the tab anyway.
  const closeRef = useRef(null);
  closeRef.current = () => activeConv && closeConv(activeConv);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key?.toLowerCase() !== 'w' || e.shiftKey || e.altKey || !(IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return;
      if (!closeRef.current || active === null) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) closeRef.current();
    };
    addEventListener('keydown', onKey, true);
    return () => removeEventListener('keydown', onKey, true);
  }, [active]);
  // ⌥⌘← / ⌥⌘→ (and ⌃Tab / ⌃⇧Tab) go to the previous / next open conversation, from the text field too.
  // ⌘N (App.jsx) opens a new conversation with this agent, like the + button.
  const tabsRef = useRef(null);
  tabsRef.current = { ids: open.map((c) => c.conversation), active, newConv };
  useEffect(() => {
    const onKey = (e) => {
      const step = tabStep(e, IS_MAC);
      if (!step) return;
      const { ids, active: cur } = tabsRef.current;
      if (ids.length < 2) return;
      e.preventDefault();
      e.stopPropagation();
      setActive(stepTab(ids, cur, step));
    };
    const onNew = () => tabsRef.current.newConv();
    addEventListener('keydown', onKey, true);
    addEventListener('agentik:new-conversation', onNew);
    return () => { removeEventListener('keydown', onKey, true); removeEventListener('agentik:new-conversation', onNew); };
  }, []);

  const upload = async (files) => {
    const imgs = attachableFiles(files).slice(0, 8 - images.length);
    if (!imgs.length) return false;
    setUploading(true);
    setError(null);
    try {
      // An upload that ends after a switch still lands in the conversation it was dropped on.
      const target = draftId;
      for (const f of imgs) { const a = await uploadFile(f); updateDraft(target, (d) => ({ ...d, images: [...d.images, a] })); }
    } catch (e) { setError(e.message); }
    setUploading(false);
    input.current?.focus();
    return true;
  };

  const quote = (q) => {
    replies.current.set(active, q);
    setReply(q);
    input.current?.focus();
  };
  const startReply = (m) => quote(quoteOf(m, { agentLabel: agent.label, userName: 'Toi' }));
  const cancelReply = () => quote(null);
  // Click on a quote: scroll to the original message and highlight it briefly. It may be gone (other
  // conversation, deleted): say so instead of failing.
  const flashTimer = useRef(null);
  const jumpTo = (id) => {
    const el = list_.current?.querySelector(`[data-msg-id="${CSS.escape(String(id))}"]`);
    if (!el) { setError("Le message cité n'est plus affiché dans cette conversation."); return; }
    stick.current = false;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setFlash(null);
    requestAnimationFrame(() => setFlash(id));
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(null), 1800);
  };
  useEffect(() => () => clearTimeout(flashTimer.current), []);

  // A suggestion is sent as is; the draft goes with its links and pasted blocks.
  const send = async (t = null) => {
    const kept = t == null ? draft : null;
    const v = t == null ? compose(draft) : t.trim();
    if (!v && !images.length) return;
    const imgs = images;
    const q = reply;
    const sentFrom = draftId;
    clearDraft(sentFrom);
    cancelReply();
    setError(null);
    try {
      const r = await api.post(`/api/agents/${agent.slug}/chat`, { text: v, conversation: active, images: imgs, replyTo: q?.id ?? null });
      if (r.conversation !== active) { await loadConvs(agent.slug); setActive(r.conversation); }
    } catch (e) { setError(e.message); updateDraft(sentFrom, kept || { text: v, images: imgs }); quote(q); }
  };

  const messages = chat?.messages || [];
  // How long each reply took: from the message it answers to the first reply after it.
  const took = new Map();
  for (let i = 0, since = null; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'user') since = m.at;
    else if (m.role === 'assistant' && since) { if (m.at > since) took.set(m.id, m.at - since); since = null; }
  }
  return (
    <div className={`chat ${dragging ? 'dragging' : ''}`}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget) && setDragging(false)}
      onDrop={(e) => { if (!e.dataTransfer.files.length) return; e.preventDefault(); setDragging(false); upload(e.dataTransfer.files); }}>
      <header className="chat-head">
        <BotAvatar spec={agent.avatar} seed={agent.slug} size={22} running={!!chat?.busy} />
        <div className="chat-head-text">
          {activeConv ? (
            <div className="chat-conv-head">
              {renameField(activeConv, 'head', 'chat-conv-rename') || (
                <>
                  <span className="chat-conv-title" title={`${convTitle(activeConv)}\nDouble-clic pour renommer`} onDoubleClick={() => setRenaming({ conversation: activeConv.conversation, where: 'head' })}>{convTitle(activeConv)}</span>
                  <button className="iconbtn size-6 chat-conv-edit" title="Renommer la conversation" aria-label="Renommer la conversation" onClick={() => setRenaming({ conversation: activeConv.conversation, where: 'head' })}><LuPencil size={12} /></button>
                </>
              )}
            </div>
          ) : <span className="chat-conv-title">{agent.label}</span>}
          <span className="chat-status">
            <span className="chat-name">{agent.label}</span>
            {agent.model && <> · {agent.model}</>}
            {' · '}<span className={`chat-state ${chat?.busy || badges.busy(agent.slug) ? 'busy' : ''}`}>{chat?.busy ? 'travaille…' : badges.busy(agent.slug) ? 'travaille dans une autre conversation…' : 'disponible'}</span>
          </span>
        </div>
        <span className="flex-1" />
        <span className="menu-anchor">
          <button className="btn-ghost" onClick={() => setHistOpen((v) => !v)}><LuHistory size={13} /> Historique <LuChevronDown size={12} /></button>
          {histOpen && (
            <div className="popover chat-history-menu" onMouseLeave={() => renaming?.where !== 'history' && setHistOpen(false)}>
              {list.map((c) => (
                <div key={c.conversation} role="button" tabIndex={0} className={`popover-item conv-item ${c.conversation === active ? 'checked' : ''}`}
                  onClick={() => renaming?.conversation !== c.conversation && select(c)}
                  onDoubleClick={() => setRenaming({ conversation: c.conversation, where: 'history' })}>
                  <span className="conv-main">
                    {renameField(c, 'history', 'chat-history-rename') || <span className="fade-r">{convTitle(c)}</span>}
                    <small>{new Date(c.started).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })} · {c.count} messages · {ago(c.last)}{c.open ? ' · ouverte' : ''}</small>
                  </span>
                  <button className="iconbtn size-6 conv-edit" title="Renommer" aria-label="Renommer" onClick={(e) => { e.stopPropagation(); setRenaming({ conversation: c.conversation, where: 'history' }); }}><LuPencil size={12} /></button>
                </div>
              ))}
              {loaded && !list.length && <div className="empty-note">Aucune conversation pour l'instant.</div>}
            </div>
          )}
        </span>
        <button className="iconbtn size-7" title="Modifier l'agent" onClick={() => go({ kind: 'agents', id: agent.slug })}><LuSettings2 size={15} /></button>
      </header>

      <div className="tabbar chat-tabs">
        <div className="tabbar-scroll" ref={tabsScroll}>
          <div className="tabbar-inner" style={{ '--tabs': open.length }}>
            {open.map((c) => {
              const busy = badges.busyConv(agent.slug, c.conversation);
              const unreadN = badges.unreadConv(agent.slug, c.conversation);
              const drafted = c.conversation !== active && hasDraft(`agent:${agent.slug}:${c.conversation}`);
              return (
                <div className={`tab-cell${tabDrag.cellClass(c.conversation)}`} key={c.conversation} {...tabDrag.cellProps(c.conversation, { disabled: renaming?.conversation === c.conversation })}>
                  <div className={`tab ${c.conversation === active ? 'active' : ''}`} onClick={() => setActive(c.conversation)} onDoubleClick={() => setRenaming({ conversation: c.conversation, where: 'tab' })}
                    onContextMenu={(e) => { e.preventDefault(); setRenaming({ conversation: c.conversation, where: 'tab' }); }}
                    title={`${convTitle(c)}${drafted ? ' · Brouillon' : ''}\nDouble-clic ou clic droit pour renommer`}>
                    <div className="tab-title">
                      {busy ? <LuLoaderCircle size={12} className="spin chat-tab-busy" /> : drafted ? <LuPencil size={12} className="chat-tab-draft" aria-label="Brouillon" /> : <LuMessageSquare size={12} />}
                      {renameField(c, 'tab', 'chat-tab-rename') || <span className="tab-label fade-r">{convTitle(c)}</span>}
                      {unreadN > 0 && <span className="chat-tab-unread">{unreadN}</span>}
                    </div>
                    <div className="tab-close-slot">
                      <button className="tab-close" title={`Fermer (elle reste dans l'historique) · ${IS_MAC ? '⌘W' : 'Ctrl+W'}`} onClick={(e) => { e.stopPropagation(); closeConv(c); }}><LuX size={14} /></button>
                    </div>
                  </div>
                </div>
              );
            })}
            <div className="tab-add-cell"><button className="tab-add" title="Nouvelle conversation" onClick={newConv}><LuPlus size={14} /></button></div>
            <div className="tab-filler" />
          </div>
        </div>
        {open.length > 1 && (
          <div className="tabbar-trailing">
            <TabSwitcher active={active} onPick={setActive}
              items={open.map((c) => ({ id: c.conversation, title: convTitle(c), icon: <LuMessageSquare size={13} /> }))} />
          </div>
        )}
      </div>

      <div className="chat-list" ref={list_}>
        <div className="chat-column">
          {!messages.length && chat?.loaded !== false && (
            <div className="chat-empty">
              <BotAvatar spec={agent.avatar} seed={agent.slug} size={88} className="chat-empty-bot" />
              <h2>Salut, moi c'est {agent.label}</h2>
              <p>{agent.description}</p>
            </div>
          )}
          {messages.map((m) => (
            <Message key={m.id} m={m} agent={agent} took={took.get(m.id)} go={go} onOpen={setViewingFile} flash={flash === m.id} onJump={jumpTo}
              onReply={quotable(m) ? startReply : null} onMenu={quotable(m) ? (e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, m }); } : undefined} />
          ))}
          {chat?.busy && (chat.since
            ? <div className="msg-taken"><TakenPill since={chat.since} /></div>
            : messages[messages.length - 1]?.role !== 'assistant' && (
              <div className="msg agent"><BotAvatar spec={agent.avatar} seed={agent.slug} size={24} running className="msg-bot" /><div className="msg-typing"><span /><span /><span /></div></div>
            ))}
        </div>
      </div>

      <div className="chat-composer">
        <div className="chat-column">
          <MissionStrip agent={agent.slug} conversation={active} go={go} />
          {error && <div className="error-bar" onClick={() => setError(null)}>{error}</div>}
          {!messages.length && chat?.loaded !== false && (
            <div className="chat-suggestions">
              {SUGGESTIONS.map((s) => <button key={s} onClick={() => send(s)}>{s}</button>)}
            </div>
          )}
          <div className="chat-input">
            {reply && (
              <div className="chat-reply" role="status">
                <LuReply size={13} className="chat-reply-icon" />
                <button className="chat-reply-body" title="Voir le message cité" onClick={() => jumpTo(reply.id)}>
                  <span className="chat-reply-author">Réponse à {reply.role === 'user' && !reply.from ? 'ton message' : reply.author}</span>
                  <span className="chat-reply-text">{truncate(oneLine(reply.text), 160)}</span>
                </button>
                <button className="iconbtn size-6 chat-reply-close" title="Annuler la réponse (Échap)" aria-label="Annuler la réponse" onClick={cancelReply}><LuX size={13} /></button>
              </div>
            )}
            {(images.length > 0 || pastes.length > 0 || uploading) && (
              <div className="chat-thumbs">
                {pastes.map((p) => (
                  <PasteChip key={p.id} paste={p} onOpen={() => setEditing(p.id)} onRemove={() => setDraft((d) => ({ ...d, pastes: d.pastes.filter((x) => x.id !== p.id) }))} />
                ))}
                {images.map((a) => (
                  <AttachmentChip key={a.path} file={a} onOpen={setViewingFile} onRemove={() => setImages((l) => l.filter((x) => x !== a))} />
                ))}
                {uploading && <span className="att-chip loading"><span className="att-thumb"><LuLoaderCircle size={14} className="spin" /></span></span>}
              </div>
            )}
            <div className="chat-input-row">
              <ComposeField inputRef={input} draft={draft} setDraft={setDraft} placeholder={`Écris à ${agent.label}…`}
                onFiles={(files) => !!attachableFiles(files).length && (upload(files), true)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
                  else if (e.key === 'Escape' && reply) { e.preventDefault(); e.stopPropagation(); cancelReply(); }
                }} />
            </div>
            <div className="chat-input-bar">
              <button className="chat-attach" title="Ajouter une image, un CSV, un fichier Markdown ou une archive zip (ou colle-le, ou glisse-le ici)" onClick={() => fileInput.current.click()}><LuPlus size={15} /></button>
              <input ref={fileInput} type="file" accept={ATTACH_ACCEPT} multiple hidden onChange={(e) => { upload(e.target.files); e.target.value = ''; }} />
              <button className="chat-pill" title="Modifier l'agent" onClick={() => go({ kind: 'agents', id: agent.slug })}>
                <BotAvatar spec={agent.avatar} seed={agent.slug} size={14} /> {agent.label}
              </button>
              {agent.model && <button className="chat-pill" title="Modèle de l'agent (à changer dans sa fiche)" onClick={() => go({ kind: 'agents', id: agent.slug })}><LuCpu size={13} /> {agent.model}</button>}
              <span className="flex-1" />
              {chat?.busy && !text && !images.length && !pastes.length ? (
                <button className="chat-send stop" title="Arrêter" onClick={() => api.post(`/api/agents/${agent.slug}/chat/stop`, { conversation: active })}><LuSquare size={12} /></button>
              ) : (
                <button className="chat-send" title="Envoyer (↵)" disabled={(!text.trim() && !images.length && !pastes.length) || uploading} onClick={() => send()}><LuArrowUp size={14} /></button>
              )}
            </div>
          </div>
          <div className="chat-hint">Le travail avance en arrière-plan dans tes projets, et tu es prévenu quand c'est fait.</div>
        </div>
      </div>
      {menu && <ReplyMenu {...menu} onReply={startReply} onClose={() => setMenu(null)} />}
      {editing && pastes.some((p) => p.id === editing) && (
        <PasteEditor paste={pastes.find((p) => p.id === editing)} onClose={() => { setEditing(null); input.current?.focus(); }}
          onSave={(v) => { setDraft((d) => ({ ...d, pastes: d.pastes.map((p) => (p.id === editing ? { ...p, text: v } : p)) })); setEditing(null); input.current?.focus(); }} />
      )}
      {viewing && <Lightbox file={viewing} onClose={() => setViewingFile(null)} />}
      {dragging && <div className="chat-drop">Dépose ton image, ton CSV ou ton fichier Markdown pour l'envoyer à {agent.label}</div>}
    </div>
  );
}

// Hover toolbar of a message: Répondre.
function MsgActions({ m, onReply }) {
  if (!onReply) return null;
  return (
    <div className="msg-actions">
      <button className="iconbtn size-6" title="Répondre (ou clic droit sur le message)" aria-label="Répondre à ce message" onClick={() => onReply(m)}><LuReply size={13} /></button>
    </div>
  );
}

// The quote a sent message answers: compact, a click goes to the original.
function MsgQuote({ q, onJump }) {
  return (
    <button className="msg-quote" title="Aller au message cité" onClick={() => onJump(q.id)}>
      <span className="msg-quote-author"><LuReply size={11} /> {quoteAuthor(q)}</span>
      <span className="msg-quote-text">{oneLine(q.text)}</span>
    </button>
  );
}

// Grey line under a reply: model, time taken, hour, copy and reply.
function MsgFoot({ m, agent, took, onReply }) {
  const [copied, setCopied] = useState(false);
  const copy = () => navigator.clipboard?.writeText(m.text || '').then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }).catch(() => {});
  const bits = [agent.model, took && duration(took), m.at && new Date(m.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })].filter(Boolean);
  return (
    <div className="msg-foot">
      {bits.map((b, i) => <Fragment key={i}>{i > 0 && <span className="msg-foot-sep">·</span>}<span>{b}</span></Fragment>)}
      <button className="iconbtn size-6" title={copied ? 'Copié' : 'Copier le texte'} aria-label="Copier le texte" onClick={copy}>{copied ? <LuCheck size={13} /> : <LuCopy size={13} />}</button>
      {onReply && <button className="iconbtn size-6" title="Répondre (ou clic droit sur le message)" aria-label="Répondre à ce message" onClick={() => onReply(m)}><LuReply size={13} /></button>}
    </div>
  );
}

function duration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}`;
}

function Message({ m, agent, took, go, onOpen, onReply, onMenu, onJump, flash }) {
  const hl = flash ? 'flash' : '';
  if (m.role === 'user') {
    return (
      <div className={`msg user ${m.meta?.from ? 'delegated' : ''} ${hl}`} data-msg-id={m.id} onContextMenu={onMenu}>
        <MsgActions m={m} onReply={onReply} />
        {m.meta?.from && <span className="msg-from">de {m.meta.fromLabel}</span>}
        {m.meta?.reply && <MsgQuote q={m.meta.reply} onJump={onJump} />}
        {m.meta?.images?.some((i) => !CSV.test(i.name || '')) && (
          <div className="msg-images">
            {m.meta.images.filter((i) => !CSV.test(i.name || '')).map((i) => <AttachmentChip key={i.path} file={i} onOpen={onOpen} />)}
          </div>
        )}
        {m.meta?.images?.filter((i) => CSV.test(i.name || '')).map((i) => <CsvPreview key={i.path} file={i} />)}
        {m.text && <UserText text={m.text} />}
      </div>
    );
  }
  if (m.role === 'system') return <div className="msg-system"><LuMegaphone size={12} /> {systemLabel(m.text)}</div>;
  if (m.role === 'error') return <div className="msg-system error"><LuX size={12} /> {m.text}</div>;
  if (m.role === 'activity') {
    const Icon = ICONS[m.meta?.icon] || LuWrench;
    const st = m.meta?.status;
    const link = m.meta?.workspace ? () => go({ kind: 'ws', id: m.meta.workspace }) : m.meta?.agent ? () => go({ kind: 'agent', id: m.meta.agent }) : null;
    return (
      <div className={`msg-activity ${st} ${link ? 'link' : ''}`} onClick={link || undefined} title={link ? 'Ouvrir la session' : undefined}>
        <Icon size={12} /> <span>{m.text}</span>
        {st === 'running' ? <LuLoaderCircle size={11} className="spin" /> : st === 'error' ? <LuX size={11} /> : <LuCheck size={11} />}
      </div>
    );
  }
  return (
    <div className={`msg agent ${hl}`} data-msg-id={m.id} onContextMenu={onMenu}>
      <BotAvatar spec={agent.avatar} seed={agent.slug} size={24} className="msg-bot" />
      <div className="msg-body">
        <div className="msg-text"><Markdown text={m.text || ''} name={`${agent.slug}-tableau`} /></div>
        {m.text && <MsgFoot m={m} agent={agent} took={took} onReply={onReply} />}
      </div>
    </div>
  );
}
