import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LuPanelLeft, LuPanelLeftClose, LuPanelLeftOpen, LuArrowLeft, LuArrowRight, LuPlus, LuSearch, LuBrain, LuHistory, LuBot, LuCalendarClock, LuHouse, LuSquarePen, LuChevronsUpDown, LuSettings, LuFolderPlus, LuTerminal, LuGitBranch } from 'react-icons/lu';
import { HiChevronRight, HiMiniPlus, HiMiniXMark } from 'react-icons/hi2';
import { VscNewFolder, VscFolderOpened, VscListFilter, VscGithubAlt } from 'react-icons/vsc';
import { WorkspaceIcon, ProjectThumbnail, DiffStats } from './ui.jsx';
import { api, STATUS } from '../api.js';
import { useChatBadges } from '../chatStore.js';
import BotAvatar from './BotAvatar.jsx';
import AgentikLogo from './AgentikLogo.jsx';
import WalkerIcon from './WalkerIcon.jsx';
import { compactCount, ratio, pulse } from '../stats.js';

const DND_TYPE = 'application/x-supersept-workspace';
const DND_PROJECT = 'application/x-supersept-project';

const DEFAULT_WIDTH = 271;
const MIN_WIDTH = 220;
const MAX_WIDTH = 400;
const COLLAPSED_WIDTH = 52;

// Coffee mode state pushed by the server (App.jsx relays the 'coffee' event).
export const COFFEE_EVENT = 'agentik-coffee';

// Main screens; ⌘1…⌘5 go to them (App.jsx).
export const NAV = [
  { kind: 'board', label: 'Accueil', Icon: LuHouse },
  { kind: 'tasks', label: 'Tâches', Icon: LuCalendarClock },
  { kind: 'memory', label: 'Mémoire', Icon: LuBrain },
  { kind: 'history', label: 'Historique', Icon: LuHistory },
  { kind: 'agents', label: 'Agents', Icon: LuBot },
];

// "now", "5 min", "3 h", "hier", "4 j", "2 sem."
function shortAgo(ts) {
  const s = (Date.now() - ts) / 1000;
  if (!ts || s < 60) return 'maintenant';
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  if (s < 2 * 86400) return 'hier';
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} j`;
  if (s < 30 * 86400) return `${Math.floor(s / (7 * 86400))} sem.`;
  return new Date(ts).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}
const baseName = (p) => (p || '').replace(/\/+$/, '').split('/').pop();

const SORTS = [
  ['manual', 'Ordre d\'ajout'],
  ['recent', 'Activité récente'],
  ['name', 'Nom'],
];

const persisted = (key, init) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? init; } catch { return init; }
};

export default function Sidebar({ data, route, go, connected, me, onNew, onNewHere = onNew, newLabel = 'Nouveau', onNewSession, onAddProject, onSearch, onCloseWorkspace, onContextMenu, onProjectMenu, renamingId, setRenamingId }) {
  const [width, setWidth] = useState(() => persisted('sb-width', DEFAULT_WIDTH));
  const [collapsed, setCollapsed] = useState(() => persisted('sb-collapsed', false));
  const [closedProjects, setClosedProjects] = useState(() => persisted('sb-closed-projects', {}));
  const [closedSections, setClosedSections] = useState(() => persisted('sb-closed-sections', {}));
  const [sort, setSort] = useState(() => persisted('sb-sort', 'manual'));
  const [filtering, setFiltering] = useState(false);
  const [filter, setFilter] = useState('');
  const [hoverToggle, setHoverToggle] = useState(false);

  useEffect(() => localStorage.setItem('sb-width', JSON.stringify(width)), [width]);
  useEffect(() => localStorage.setItem('sb-collapsed', JSON.stringify(collapsed)), [collapsed]);
  useEffect(() => localStorage.setItem('sb-closed-projects', JSON.stringify(closedProjects)), [closedProjects]);
  useEffect(() => localStorage.setItem('sb-closed-sections', JSON.stringify(closedSections)), [closedSections]);
  useEffect(() => localStorage.setItem('sb-sort', JSON.stringify(sort)), [sort]);

  const badges = useChatBadges();
  const visible = data.workspaces.filter((w) => !w.archived);
  const q = filter.trim().toLowerCase();
  const matches = (w) => !q || w.name.toLowerCase().includes(q) || (w.branch || '').toLowerCase().includes(q);
  const sessions = visible.filter((w) => !w.project_id && matches(w));
  const lastActivity = (p) => Math.max(p.created_at, ...visible.filter((w) => w.project_id === p.id).map((w) => w.updated_at));
  // Optimistic order while the server saves a drag-reorder.
  const [localOrder, setLocalOrder] = useState(null);
  useEffect(() => setLocalOrder(null), [data.projects]);
  const ordered = localOrder ? localOrder.map((id) => data.projects.find((p) => p.id === id)).filter(Boolean) : data.projects;
  const projects = [...ordered]
    .sort((a, b) => (sort === 'name' ? a.name.localeCompare(b.name) : sort === 'recent' ? lastActivity(b) - lastActivity(a) : 0))
    .filter((p) => !q || p.name.toLowerCase().includes(q) || visible.some((w) => w.project_id === p.id && matches(w)));

  const activeWs = route.kind === 'ws' ? route.id : null;
  const shortcut = new Map(visible.slice(0, 9).map((w, i) => [w.id, `⌘⌥${i + 1}`]));

  // Drag a workspace row onto a project (or the Sessions section) to move it there.
  const [dragId, setDragId] = useState(null);
  const [dropTarget, setDropTarget] = useState(null); // project id, or '__sessions__'
  const dragged = data.workspaces.find((w) => w.id === dragId);
  // Drag a project row above/below another to reorder (switches the sort to manual).
  const [projDrag, setProjDrag] = useState(null);
  const [projDrop, setProjDrop] = useState(null); // { id, pos: 'before' | 'after' }
  const projectDragProps = (p) => ({
    draggable: true,
    onDragStart: (e) => {
      e.dataTransfer.setData(DND_PROJECT, p.id);
      e.dataTransfer.effectAllowed = 'move';
      setProjDrag(p.id);
    },
    onDragEnd: () => { setProjDrag(null); setProjDrop(null); },
  });
  const reorder = (dragIdP, overId, pos) => {
    const ids = projects.map((p) => p.id).filter((id) => id !== dragIdP);
    const at = ids.indexOf(overId) + (pos === 'after' ? 1 : 0);
    ids.splice(at, 0, dragIdP);
    // Keep projects hidden by the filter in their place at the end.
    const all = [...ids, ...data.projects.map((p) => p.id).filter((id) => !ids.includes(id))];
    setSort('manual');
    setLocalOrder(all);
    api.post('/api/projects/order', { ids: all }).catch((err) => { setLocalOrder(null); alert(err.message); });
  };

  const dropProps = (target) => ({
    onDragOver: (e) => {
      if (e.dataTransfer.types.includes(DND_PROJECT)) {
        if (target === '__sessions__' || target === projDrag) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const r = e.currentTarget.getBoundingClientRect();
        const pos = e.clientY < r.top + r.height / 2 ? 'before' : 'after';
        if (projDrop?.id !== target || projDrop?.pos !== pos) setProjDrop({ id: target, pos });
        return;
      }
      if (!e.dataTransfer.types.includes(DND_TYPE)) return;
      if ((dragged?.project_id ?? '__sessions__') === target) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (dropTarget !== target) setDropTarget(target);
    },
    onDragLeave: (e) => {
      if (e.currentTarget.contains(e.relatedTarget)) return;
      setDropTarget((t) => (t === target ? null : t));
      setProjDrop((d) => (d?.id === target ? null : d));
    },
    onDrop: (e) => {
      e.preventDefault();
      const pid = e.dataTransfer.getData(DND_PROJECT);
      if (pid) {
        const pos = projDrop?.id === target ? projDrop.pos : 'before';
        setProjDrop(null);
        setProjDrag(null);
        if (pid !== target && target !== '__sessions__') reorder(pid, target, pos);
        return;
      }
      const id = e.dataTransfer.getData(DND_TYPE);
      setDropTarget(null);
      setDragId(null);
      if (!id) return;
      if (target !== '__sessions__') setClosedProjects((c) => ({ ...c, [target]: false }));
      else setClosedSections((c) => ({ ...c, sessions: false }));
      const projectId = target === '__sessions__' ? null : target;
      api.patch(`/api/workspaces/${id}`, { project_id: projectId })
        .then((w) => { if ((w.project_id ?? null) !== projectId) throw new Error("Le serveur Agentik n'a pas pris en compte le déplacement : il doit être redémarré pour cette version."); })
        .catch((err) => alert(err.message));
    },
  });
  const dragProps = (w) => ({
    draggable: true,
    onDragStart: (e) => {
      e.dataTransfer.setData(DND_TYPE, w.id);
      e.dataTransfer.effectAllowed = 'move';
      setDragId(w.id);
    },
    onDragEnd: () => { setDragId(null); setDropTarget(null); },
  });

  const row = (w, project) => (
    <WorkspaceRow key={w.id} ws={w} project={project} active={activeWs === w.id} shortcut={shortcut.get(w.id)} dragging={dragId === w.id} dragProps={dragProps(w)} renaming={renamingId === w.id} onRename={() => setRenamingId(w.id)} onRenameDone={() => setRenamingId(null)} onClick={() => go({ kind: 'ws', id: w.id })} onClose={() => onCloseWorkspace(w)} onContextMenu={(e) => { e.preventDefault(); onContextMenu(w, e); }} />
  );

  if (collapsed) {
    const agents = [...(data.agents || []).filter((a) => a.manager), ...(data.agents || []).filter((a) => !a.manager)];
    return (
      <aside className="sb collapsed" style={{ width: COLLAPSED_WIDTH }}>
        <div className="sb-inner">
          <div className="sb-header">
            <button className="sb-rail-logo" title="Afficher la barre latérale" aria-label="Afficher la barre latérale" onClick={() => setCollapsed(false)}>
              <AgentikLogo size={20} className="sb-rail-logo-mark" />
              <LuPanelLeftOpen size={16} strokeWidth={1.5} className="sb-rail-logo-open" />
            </button>
            <button className="sb-rail-btn" title={`${newLabel} (⌘N)`} onClick={() => onNewHere()}><LuSquarePen size={16} strokeWidth={1.5} /></button>
            {NAV.map(({ kind, label, Icon }, i) => (
              <button key={kind} className={`sb-rail-btn ${route.kind === kind ? 'active' : ''}`} title={`${label} (⌘${i + 1})`} onClick={() => go({ kind })}><Icon size={16} strokeWidth={1.5} /></button>
            ))}
          </div>
          <div className="sb-scroll sb-rail-agents">
            {agents.map((a) => (
              <button key={a.slug} className={`sb-rail-agent ${a.manager ? 'lead' : ''} ${route.kind === 'agent' && route.id === a.slug ? 'active' : ''}`}
                title={a.manager ? `${a.label} · Cheffe d’équipe` : a.label} aria-label={a.label} onClick={() => go({ kind: 'agent', id: a.slug })}>
                <BotAvatar spec={a.avatar} seed={a.slug} size={a.manager ? 26 : 22} running={badges.busy(a.slug)} />
              </button>
            ))}
          </div>
          <div className="sb-rail-foot">
            <CoffeeSwitch compact />
            <button className={`sb-rail-me ${route.kind === 'settings' ? 'active' : ''}`} title={`${me?.name || 'Agentik'} · Réglages`} onClick={() => go({ kind: 'settings' })}>
              <span className="sb-avatar">{initials(me?.name)}</span>
            </button>
          </div>
        </div>
      </aside>
    );
  }

  return (
    <aside className="sb" style={{ width }}>
      <div className="sb-inner">
        <div className="sb-header">
          <div className="sb-toprow">
            <SpaceMenu newLabel={newLabel} onNew={() => onNewHere()} onSearch={onSearch} onAddProject={onAddProject} onSettings={() => go({ kind: 'settings' })} onCollapse={() => setCollapsed(true)} />
            <div className="sb-navctl">
              <button className="sb-iconbtn size-7" title="Retour" onClick={() => history.back()}><LuArrowLeft size={15} strokeWidth={1.5} /></button>
              <button className="sb-iconbtn size-7" title="Suivant" onClick={() => history.forward()}><LuArrowRight size={15} strokeWidth={1.5} /></button>
              <button className="sb-iconbtn size-7" title="Masquer la sidebar" onMouseEnter={() => setHoverToggle(true)} onMouseLeave={() => setHoverToggle(false)} onClick={() => setCollapsed(true)}>
                {hoverToggle ? <LuPanelLeftClose size={15} strokeWidth={1.5} /> : <LuPanelLeft size={15} strokeWidth={1.5} />}
              </button>
            </div>
          </div>

          <nav className="sb-navlist">
            <button className="sb-nav" onClick={() => onNewHere()}>
              <LuSquarePen className="sb-nav-icon" size={16} />
              <span className="sb-nav-label">{newLabel}</span>
              <kbd className="sb-kbd">⌘N</kbd>
            </button>
            {NAV.map(({ kind, label, Icon }, i) => (
              <button key={kind} className={`sb-nav ${route.kind === kind ? 'active' : ''}`} onClick={() => go({ kind })}>
                <Icon className="sb-nav-icon" size={16} />
                <span className="sb-nav-label">{label}</span>
                <kbd className="sb-kbd">⌘{i + 1}</kbd>
              </button>
            ))}
          </nav>
          <Rings workspaces={data.workspaces} projects={data.projects} />
        </div>

        <div className="sb-scroll">
          <div className="sb-section">
            <SectionHeader label="Agents" closed={closedSections.agents} onToggle={() => setClosedSections({ ...closedSections, agents: !closedSections.agents })}>
              <button className="sb-iconbtn size-6" title="Nouvel agent" onClick={() => go({ kind: 'agents', id: 'new' })}><LuPlus size={14} /></button>
            </SectionHeader>
            {!closedSections.agents && (
              <div className="sb-agents">
                {(data.agents || []).filter((a) => a.manager).map((a) => (
                  <AgentTile key={a.slug} lead agent={a} active={route.kind === 'agent' && route.id === a.slug} busy={badges.busy(a.slug)} unread={badges.unread(a.slug)} onClick={() => go({ kind: 'agent', id: a.slug })} />
                ))}
                {(data.agents || []).filter((a) => !a.manager).map((a) => (
                  <AgentTile key={a.slug} agent={a} active={route.kind === 'agent' && route.id === a.slug} busy={badges.busy(a.slug)} unread={badges.unread(a.slug)} onClick={() => go({ kind: 'agent', id: a.slug })} />
                ))}
              </div>
            )}
          </div>
          <div className="sb-zone">
          <div className={`sb-section ${dropTarget === '__sessions__' ? 'drop' : ''}`} {...dropProps('__sessions__')}>
            <SectionHeader label="Sessions" closed={closedSections.sessions} onToggle={() => setClosedSections({ ...closedSections, sessions: !closedSections.sessions })}>
              <button className="sb-iconbtn size-6" title="Nouvelle session" onClick={onNewSession}><LuPlus size={14} /></button>
            </SectionHeader>
            {!closedSections.sessions && (
              <>
                <button className="sb-search" onClick={onSearch}>
                  <LuSearch size={14} />
                  <span className="sb-search-label" title="Rechercher ou lancer une commande">Rechercher…</span>
                  <kbd className="sb-kbd visible">⌘K</kbd>
                </button>
                {sessions.map((w) => row(w))}
                {!sessions.length && <div className="sb-empty"><LuTerminal size={14} /> Aucune session hors projet</div>}
              </>
            )}
          </div>

          <SectionHeader label="Projets" closed={closedSections.projects} onToggle={() => setClosedSections({ ...closedSections, projects: !closedSections.projects })}>
            <button className={`sb-iconbtn size-6 ${filtering ? 'on' : ''}`} title="Filtrer" onClick={() => { setFiltering(!filtering); setFilter(''); }}><LuSearch size={14} /></button>
            <SortButton sort={sort} setSort={setSort} />
            <AddRepoButton onPick={onAddProject} />
          </SectionHeader>
          {filtering && (
            <div className="sb-filter">
              <input autoFocus placeholder="Filtrer les projets et espaces…" value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && (setFiltering(false), setFilter(''))} />
            </div>
          )}

          {!closedSections.projects && projects.map((p) => {
            const list = visible.filter((w) => w.project_id === p.id && (matches(w) || p.name.toLowerCase().includes(q)));
            const open = !closedProjects[p.id] || !!q;
            return (
              <div className={`sb-project ${dropTarget === p.id ? 'drop' : ''} ${projDrop?.id === p.id ? `reorder-${projDrop.pos}` : ''} ${projDrag === p.id ? 'dragging' : ''}`} key={p.id} {...dropProps(p.id)}>
                <div className="sb-project-row" role="button" {...projectDragProps(p)}
                  onClick={() => setClosedProjects({ ...closedProjects, [p.id]: !closedProjects[p.id] })}
                  onContextMenu={(e) => { e.preventDefault(); onProjectMenu(p, e); }}>
                  <div className="sb-project-main">
                    <span className="sb-thumb-slot">
                      <ProjectThumbnail project={p} />
                      <HiChevronRight className={`sb-thumb-chevron ${open ? 'open' : ''}`} size={16} />
                    </span>
                    <span className="sb-project-name">{p.name}</span>
                  </div>
                  <span className="sb-project-add">
                    <button title="Nouvel espace de travail" onClick={(e) => { e.stopPropagation(); onNew(p.id); }}><HiMiniPlus size={16} /></button>
                  </span>
                </div>
                {open && <div className="sb-project-children">{list.map((w) => row(w, p))}</div>}
              </div>
            );
          })}
          </div>
        </div>

        <CoffeeSwitch />
        <footer className="sb-footer">
          <button className="sb-account" onClick={() => go({ kind: 'settings' })}>
            <span className="sb-avatar">{initials(me?.name)}</span>
            <span className="sb-account-text">
              <span className="sb-account-name">{me?.name || 'Agentik'}</span>
              <span className={`sb-pill ${connected ? '' : 'error'}`} title={connected ? 'Serveur local connecté — les sessions tournent' : 'Serveur local injoignable'}>
                <span className="sb-pill-dot" />
                <span>{connected ? 'connecté' : 'hors ligne'}</span>
              </span>
            </span>
          </button>
          <button className={`sb-iconbtn size-8 ${route.kind === 'settings' ? 'on' : ''}`} title="Réglages" onClick={() => go({ kind: 'settings' })}><LuSettings size={15} /></button>
        </footer>
      </div>
      <ResizeHandle width={width} setWidth={setWidth} />
    </aside>
  );
}

function initials(name) {
  const words = (name || 'Agentik').trim().split(/\s+/);
  return ((words[0]?.[0] || '') + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
}

function SectionHeader({ label, closed, onToggle, children }) {
  return (
    <div className="sb-section-header" role="button" tabIndex={0} onClick={onToggle}>
      <span className="sb-section-label">{label}</span>
      <HiChevronRight className={`sb-section-chevron ${closed ? 'closed' : ''}`} size={12} />
      <span className="flex-1" />
      <span className="sb-section-actions" onClick={(e) => e.stopPropagation()}>{children}</span>
    </div>
  );
}

// Superset's add-project dropdown: open a folder, clone from GitHub, or start an empty project.
function AddRepoButton({ onPick }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const close = (e) => !ref.current?.contains(e.target) && setOpen(false);
    addEventListener('mousedown', close);
    return () => removeEventListener('mousedown', close);
  }, [open]);
  const pick = (tab) => { setOpen(false); onPick(tab); };
  return (
    <span className="sb-menu-wrap" ref={ref}>
      <button className={`sb-iconbtn size-6 addrepo ${open ? 'on' : ''}`} title="Ajouter un projet" onClick={() => setOpen(!open)}>
        <VscNewFolder className="i-closed" size={14} /><VscFolderOpened className="i-open" size={14} />
      </button>
      {open && (
        <div className="popover sb-add-menu">
          <button className="popover-item" onClick={() => pick('folder')}><VscFolderOpened size={16} /> Ouvrir un dossier</button>
          <button className="popover-item" onClick={() => pick('github')}><VscGithubAlt size={16} /> Cloner depuis GitHub</button>
          <button className="popover-item" onClick={() => pick('empty')}><VscNewFolder size={16} /> Nouveau projet vide</button>
        </div>
      )}
    </span>
  );
}

function SortButton({ sort, setSort }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const close = (e) => !ref.current?.contains(e.target) && setOpen(false);
    addEventListener('mousedown', close);
    return () => removeEventListener('mousedown', close);
  }, [open]);
  return (
    <span className="sb-menu-wrap" ref={ref}>
      <button className={`sb-iconbtn size-6 ${open ? 'on' : ''}`} title="Trier les projets" onClick={() => setOpen(!open)}><VscListFilter size={14} /></button>
      {open && (
        <div className="popover sb-sort-menu">
          {SORTS.map(([k, label]) => (
            <button key={k} className={`popover-item ${sort === k ? 'checked' : ''}`} onClick={() => { setSort(k); setOpen(false); }}>{label}</button>
          ))}
        </div>
      )}
    </span>
  );
}

function WorkspaceRow({ ws, project, active, shortcut, onClick, onClose, onContextMenu, dragging, dragProps, renaming, onRename, onRenameDone }) {
  const input = useRef(null);
  const openedAt = useRef(0);
  useEffect(() => {
    if (!renaming) return;
    openedAt.current = Date.now();
    // Opening a row also focuses its terminal right after: take the focus back.
    const t = [0, 60, 150].map((d) => setTimeout(() => { input.current?.focus(); if (d === 0) input.current?.select(); }, d));
    return () => t.forEach(clearTimeout);
  }, [renaming]);
  const save = () => {
    const name = input.current?.value.trim();
    onRenameDone();
    if (name && name !== ws.name) api.patch(`/api/workspaces/${ws.id}`, { name }).catch((e) => alert(e.message));
  };
  const ref = useRef(null);
  useEffect(() => { if (active) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [active]);
  return (
    <div ref={ref} className={`sb-ws ${active ? 'active' : ''} ${dragging ? 'dragging' : ''}`} {...dragProps} draggable={!renaming}>
      <div className="sb-ws-inner" role="button" onClick={onClick} onContextMenu={onContextMenu} title={ws.cwd}>
        <span className="sb-ws-icon">
          {project ? <ProjectThumbnail project={project} size={16} /> : <LuTerminal size={14} />}
        </span>
        <div className="sb-ws-grid">
          <span className="sb-ws-line">
            <span className={`sb-ws-dot ${ws.status}`} title={STATUS[ws.status]?.label} />
            {renaming ? (
              <input ref={input} className="sb-ws-rename" defaultValue={ws.name}
                onClick={(e) => e.stopPropagation()} onBlur={() => (Date.now() - openedAt.current < 400 ? input.current?.focus() : save())}
                onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') save(); if (e.key === 'Escape') onRenameDone(); }} />
            ) : (
              <span className="sb-ws-name fade-r" onDoubleClick={(e) => { e.stopPropagation(); onRename(); }} title="Double-clic pour renommer">{ws.name || ws.branch}</span>
            )}
          </span>
          <span className="sb-ws-right">
            {active && <DiffStats stats={ws.stats} active />}
            <span className="sb-ws-hover">
              {shortcut && <span className="sb-ws-shortcut">{shortcut}</span>}
              {(ws.is_worktree || !ws.project_id || ws.name !== 'local') && (
                <button className="sb-ws-close" title="Archiver" onClick={(e) => { e.stopPropagation(); onClose(); }}><HiMiniXMark size={14} /></button>
              )}
            </span>
          </span>
          <span className="sb-ws-sub">
            {project && ws.branch ? <><LuGitBranch size={11} /> {ws.branch}</> : (STATUS[ws.status]?.label || baseName(ws.cwd))}
            {' · '}{shortAgo(ws.updated_at)}
          </span>
        </div>
      </div>
    </div>
  );
}

// Top of the sidebar, like a workspace switcher: the app, and a menu of real actions.
function SpaceMenu({ newLabel, onNew, onSearch, onAddProject, onSettings, onCollapse }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const close = (e) => !ref.current?.contains(e.target) && setOpen(false);
    addEventListener('mousedown', close);
    return () => removeEventListener('mousedown', close);
  }, [open]);
  const pick = (f) => () => { setOpen(false); f(); };
  return (
    <div className="sb-space-wrap" ref={ref}>
      <button className={`sb-space ${open ? 'on' : ''}`} onClick={() => setOpen(!open)}>
        <AgentikLogo size={20} className="sb-space-logo" />
        <span className="sb-space-name">Agentik</span>
        <LuChevronsUpDown size={14} className="sb-space-chevron" />
      </button>
      {open && (
        <div className="popover sb-space-menu">
          <button className="popover-item" onClick={pick(onNew)}><LuSquarePen size={15} /><span className="sb-space-menu-label">{newLabel}</span><kbd>⌘N</kbd></button>
          <button className="popover-item" onClick={pick(onSearch)}><LuSearch size={15} /><span className="sb-space-menu-label">Rechercher</span><kbd>⌘K</kbd></button>
          <button className="popover-item" onClick={pick(() => onAddProject('folder'))}><LuFolderPlus size={15} /><span className="sb-space-menu-label">Ajouter un projet</span></button>
          <div className="popover-sep" />
          <button className="popover-item" onClick={pick(onSettings)}><LuSettings size={15} /><span className="sb-space-menu-label">Réglages</span><kbd>⌘,</kbd></button>
          <button className="popover-item" onClick={pick(onCollapse)}><LuPanelLeftClose size={15} /><span className="sb-space-menu-label">Masquer la barre latérale</span></button>
        </div>
      )}
    </div>
  );
}

// Three progress rings: tokens used today (against yesterday), projects and sessions at work (against all).
const TOKENS_POLL_MS = 60_000;
// Ring number: at most RING_ROOM of the dial width (the hole is ~78% of it, so a margin stays all round).
const RING_FS_MAX = 11;
const RING_FS_MIN = 7.5;
const RING_ROOM = 0.55;
function Rings({ workspaces, projects }) {
  const [tokens, setTokens] = useState(null);
  useEffect(() => {
    let dead = false;
    const load = () => { if (!document.hidden) api.get('/api/usage/today').then((t) => !dead && setTokens(t)).catch(() => {}); };
    load();
    const timer = setInterval(load, TOKENS_POLL_MS);
    addEventListener('visibilitychange', load);
    return () => { dead = true; clearInterval(timer); removeEventListener('visibilitychange', load); };
  }, []);
  const p = pulse(workspaces, projects);
  const items = [
    { key: 'tokens', value: tokens ? compactCount(tokens.today) : '–', label: 'Tokens', sub: tokens ? (tokens.yesterday ? `sur ${compactCount(tokens.yesterday)} hier` : "aujourd'hui") : '', part: tokens ? ratio(tokens.today, tokens.yesterday) : 0,
      title: tokens ? `Tokens consommés aujourd'hui par les sessions et les agents d'Agentik (cache compris) : ${tokens.today.toLocaleString('fr-FR')}\nHier : ${tokens.yesterday.toLocaleString('fr-FR')}` : 'Tokens consommés aujourd\'hui' },
    { key: 'projects', value: p.projects.value, label: 'Projets', sub: `sur ${p.projects.of}`, part: ratio(p.projects.value, p.projects.of), title: `${p.projects.value} projet(s) avec une session en cours, sur ${p.projects.of}` },
    { key: 'sessions', value: p.sessions.value, label: 'Sessions', sub: `sur ${p.sessions.of}`, part: ratio(p.sessions.value, p.sessions.of), title: `${p.sessions.value} session(s) en cours, sur ${p.sessions.of} ouvertes` },
  ];
  // One font size for the three numbers, the largest that keeps the widest of them well inside its ring.
  const box = useRef(null);
  const values = items.map((it) => it.value).join('|');
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.setProperty('--ring-fs', `${RING_FS_MAX}px`);
    const spans = [...el.querySelectorAll('.sb-ring-value')];
    const room = (spans[0]?.parentElement.clientWidth || 0) * RING_ROOM;
    const widest = Math.max(1, ...spans.map((s) => s.getBoundingClientRect().width));
    const fs = Math.max(RING_FS_MIN, Math.min(RING_FS_MAX, Math.floor((RING_FS_MAX * room / widest) * 2) / 2));
    el.style.setProperty('--ring-fs', `${fs}px`);
  }, [values]);
  return (
    <div className="sb-rings" ref={box}>
      {items.map((it) => (
        <div key={it.key} className={`sb-ring ${it.key}`} title={it.title}>
          <span className="sb-ring-dial">
            <svg viewBox="0 0 40 40" aria-hidden="true">
              <circle className="sb-ring-track" cx="20" cy="20" r="17" />
              <circle className="sb-ring-fill" cx="20" cy="20" r="17" pathLength="100" strokeDasharray={`${Math.round(it.part * 100)} 100`} />
            </svg>
            <span className="sb-ring-value">{it.value}</span>
          </span>
          <span className="sb-ring-label">{it.label}</span>
          <span className="sb-ring-sub">{it.sub}</span>
        </div>
      ))}
    </div>
  );
}

// Coffee mode: keeps the Mac awake (server/coffee.js runs caffeinate) so the agents keep working.
function CoffeeSwitch({ compact = false }) {
  const [c, setC] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get('/api/coffee').then(setC).catch(() => {});
    const on = (e) => setC(e.detail);
    addEventListener(COFFEE_EVENT, on);
    return () => removeEventListener(COFFEE_EVENT, on);
  }, []);
  if (!c) return null;
  const on = !!c.on;
  const toggle = () => {
    if (busy || !c.available) return;
    setBusy(true);
    setC({ ...c, on: !on });
    api.put('/api/coffee', { on: !on }).then(setC).catch((e) => { setC(c); alert(e.message); }).finally(() => setBusy(false));
  };
  const title = !c.available ? 'Le Coffee mode ne marche que sur macOS'
    : c.error && on ? `Coffee mode : ${c.error}`
    : on ? 'Coffee mode activé : le Mac ne se met pas en veille, les agents et les sessions continuent de tourner'
    : 'Coffee mode : empêche le Mac (et l\'écran) de se mettre en veille tant que c\'est activé';
  if (compact) {
    return (
      <button className={`sb-rail-btn sb-rail-coffee ${on ? 'on' : ''}`} role="switch" aria-checked={on} aria-label="Coffee mode" title={title} disabled={!c.available} onClick={toggle}>
        <WalkerIcon size={17} walking={on} />
      </button>
    );
  }
  return (
    <div className={`sb-coffee ${on ? 'on' : ''} ${!c.available ? 'off-mac' : ''}`} role="switch" aria-checked={on} tabIndex={0} title={title}
      onClick={toggle} onKeyDown={(e) => (e.key === ' ' || e.key === 'Enter') && (e.preventDefault(), toggle())}>
      <WalkerIcon className="sb-coffee-icon" size={16} walking={on} />
      <span className="sb-coffee-label">Coffee mode</span>
      {on && c.error && <span className="sb-coffee-warn">!</span>}
      <span className="sb-switch" aria-hidden="true"><span className="sb-switch-knob" /></span>
    </div>
  );
}

function ResizeHandle({ width, setWidth }) {
  const [dragging, setDragging] = useState(false);
  const start = (e) => {
    e.preventDefault();
    const x0 = e.clientX, w0 = width;
    setDragging(true);
    const move = (ev) => setWidth(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w0 + ev.clientX - x0)));
    const up = () => { setDragging(false); removeEventListener('mousemove', move); removeEventListener('mouseup', up); };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  };
  return <div className={`sb-resize ${dragging ? 'dragging' : ''}`} onMouseDown={start} onDoubleClick={() => setWidth(DEFAULT_WIDTH)} />;
}

// Agents as a grid of 3: the bot, its name under it; the lead on a card of its own at the top.
function AgentTile({ agent, active, busy, unread, onClick, lead }) {
  return (
    <button className={`sb-agent-tile ${active ? 'active' : ''} ${lead ? 'lead' : ''}`} onClick={onClick} title={agent.description}>
      <span className="sb-agent-bot">
        <BotAvatar spec={agent.avatar} seed={agent.slug} size={lead ? 30 : 26} running={busy} />
        {busy ? <span className="sb-agent-badge busy"><span /><span /><span /></span> : unread > 0 ? <span className="sb-agent-badge">{unread}</span> : null}
      </span>
      {lead ? (
        <span className="sb-agent-lead-text"><span className="sb-agent-name">{agent.label}</span><span className="sb-agent-role">Cheffe d’équipe</span></span>
      ) : <span className="sb-agent-name">{agent.label}</span>}
    </button>
  );
}
