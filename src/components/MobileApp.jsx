import { useEffect, useRef, useState } from 'react';
import { LuChevronLeft, LuPlus, LuArrowUp, LuZap, LuGitBranch, LuMoon, LuSun, LuSunMoon, LuCalendarClock, LuPalette } from 'react-icons/lu';
import { THEME_PREFS, setThemePref, useThemePref } from '../theme.js';
import { api, ago, STATUS } from '../api.js';
import { TasksScreen } from './TasksPage.jsx';
import AccentPicker from './AccentPicker.jsx';
import AgentikLogo from './AgentikLogo.jsx';
import Terminal, { sendInput, restartTerminal } from './Terminal.jsx';
import { StatusIndicator, ProjectThumbnail, DiffStats, TrustAsk } from './ui.jsx';
import { useDraft, clearDraft } from '../drafts.js';
import { ComposeField } from './Composer.jsx';
import { compose } from '../compose.js';
import { SpinCircle } from './TakenPill.jsx';

// No settings page on the phone (and the installed app keeps its own storage): one button cycles
// Sombre → Clair → Système.
const THEME_ICON = { dark: LuMoon, light: LuSun, system: LuSunMoon };
function ThemeButton() {
  const pref = useThemePref();
  const i = THEME_PREFS.findIndex(([k]) => k === pref);
  const [next, nextLabel] = THEME_PREFS[(i + 2) % 3];
  const Icon = THEME_ICON[pref];
  return <button className="m-iconbtn" onClick={() => setThemePref(next)} aria-label={`Thème : ${THEME_PREFS[i][1]} (passer à ${nextLabel})`}><Icon size={19} /></button>;
}

// Keys Claude Code needs that the iOS keyboard doesn't have.
const KEYS = [
  ['Esc', '\x1b'], ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['⏎', '\r'], ['⇧Tab', '\x1b[Z'], ['Tab', '\t'],
  ['1', '1'], ['2', '2'], ['3', '3'], ['^C', '\x03'],
];

// iOS lays the keyboard over the page: size the app to what is actually visible.
function useVisualViewport() {
  const [vv, setVv] = useState(() => ({ height: innerHeight, top: 0 }));
  useEffect(() => {
    const v = window.visualViewport;
    if (!v) return;
    const on = () => setVv({ height: v.height, top: v.offsetTop });
    v.addEventListener('resize', on);
    v.addEventListener('scroll', on);
    return () => { v.removeEventListener('resize', on); v.removeEventListener('scroll', on); };
  }, []);
  return vv;
}

export default function MobileApp({ data, projectsById, route, go, connected, load }) {
  const vv = useVisualViewport();
  // A relayed session (context full) opens the one that took over.
  let current = route.kind === 'ws' ? data.workspaces.find((w) => w.id === route.id) : null;
  for (let i = 0; current?.successor && i < 50; i++) current = data.workspaces.find((w) => w.id === current.successor) || null;
  let screen;
  if (current) screen = <WorkspaceScreen key={current.id} ws={current} project={projectsById[current.project_id]} go={go} />;
  else if (route.kind === 'tasks') screen = <TasksScreen agents={data.agents || []} connected={connected} go={go} />;
  else if (route.kind === 'new') screen = <NewScreen projects={data.projects} go={go} load={load} />;
  else screen = <ListScreen data={data} projectsById={projectsById} go={go} connected={connected} />;
  return <div className="m-app" style={{ height: vv.height, transform: `translateY(${vv.top}px)` }}>{screen}</div>;
}

function ListScreen({ data, projectsById, go, connected }) {
  const [colors, setColors] = useState(false);
  const live = data.workspaces.filter((w) => !w.archived);
  const groups = [
    ['À traiter', live.filter((w) => ['waiting', 'review', 'error'].includes(w.status))],
    ['En cours', live.filter((w) => w.status === 'working')],
    ['Autres', live.filter((w) => !['waiting', 'review', 'working', 'error'].includes(w.status)).sort((a, b) => b.updated_at - a.updated_at)],
  ];
  return (
    <>
      <header className="m-head">
        <h1><AgentikLogo className="m-logo" size={22} />Agentik</h1>
        <span className={`m-conn ${connected ? 'on' : ''}`} title={connected ? 'Connecté au Mac' : 'Mac injoignable'} />
        <button className={`m-iconbtn ${colors ? 'on' : ''}`} onClick={() => setColors((v) => !v)} aria-label="Couleur d'accent" aria-expanded={colors}><LuPalette size={19} /></button>
        <ThemeButton />
        <button className="m-iconbtn" onClick={() => go({ kind: 'tasks' })} aria-label="Tâches"><LuCalendarClock size={19} /></button>
        <button className="m-iconbtn" onClick={() => go({ kind: 'new' })} aria-label="Nouvel espace"><LuPlus size={20} /></button>
      </header>
      {colors && <div className="m-accent"><span>Couleur d'accent</span><AccentPicker /></div>}
      <div className="m-scroll">
        {!connected && <p className="m-note">Connexion au Mac… Vérifie qu'il est allumé et sur le même réseau (ou Tailscale).</p>}
        {groups.map(([title, list]) => list.length > 0 && (
          <section key={title}>
            <h2 className="m-section">{title}</h2>
            {list.map((w) => <Row key={w.id} ws={w} project={projectsById[w.project_id]} onClick={() => go({ kind: 'ws', id: w.id })} />)}
          </section>
        ))}
        {!live.length && <p className="m-note">Aucun espace de travail. Touche + pour en lancer un.</p>}
      </div>
    </>
  );
}

function Row({ ws, project, onClick }) {
  return (
    <button className="m-row" onClick={onClick}>
      <span className="m-row-icon">{project ? <ProjectThumbnail project={project} size={20} /> : <span className="thumb" style={{ width: 20, height: 20 }}>·</span>}</span>
      <span className="m-row-body">
        <span className="m-row-top">
          <span className="m-row-name">{ws.name}</span>
          <StatusIndicator status={ws.status} />
          <span className="m-row-ago">{ago(ws.status_since || ws.updated_at)}</span>
        </span>
        <span className="m-row-sub">
          {project?.name || 'Session libre'}{ws.branch ? ` · ${ws.branch}` : ''} <DiffStats stats={ws.stats} />
        </span>
        {ws.last_message && ['waiting', 'review', 'error'].includes(ws.status) && <span className="m-row-msg">{ws.last_message}</span>}
      </span>
    </button>
  );
}

function WorkspaceScreen({ ws, project, go }) {
  const key = `${ws.id}:agent`;
  const input = useRef(null);
  // The reply being written is a draft of this session (kept when leaving it or reloading).
  const [draft, setDraft] = useDraft(`ws:${ws.id}`, { editing: () => document.activeElement === input.current });
  const text = draft.text;
  const send = () => {
    const t = compose(draft); // words linked on the phone go as [mot](url)
    if (!t) return;
    // Newlines become Claude Code's own "new line" (what ⇧↵ sends), then submit.
    sendInput(key, t.replace(/\n/g, '\x1b\r'));
    setTimeout(() => sendInput(key, '\r'), 60);
    clearDraft(`ws:${ws.id}`);
  };
  useEffect(() => {
    const el = input.current;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [text]);

  return (
    <>
      <header className="m-head">
        <button className="m-iconbtn" onClick={() => go({ kind: 'board' })} aria-label="Retour"><LuChevronLeft size={22} /></button>
        <div className="m-head-title">
          <span className="m-head-name">{ws.status === 'working' && <SpinCircle size={14} />}{ws.name}</span>
          <span className="m-head-sub">{STATUS[ws.status]?.label}{project ? ` · ${project.name}` : ''}{ws.branch ? <> · <LuGitBranch size={10} /> {ws.branch}</> : null}</span>
        </div>
        <button className="m-iconbtn" onClick={() => confirm(ws.running ? 'Relancer Claude ?' : 'Lancer Claude ?') && restartTerminal(key)} aria-label="Relancer Claude"><LuZap size={18} /></button>
      </header>
      <TrustAsk ws={ws} />
      <div className="m-term"><Terminal termKey={key} active={false} keyboard={false} /></div>
      <div className="m-keys">
        {KEYS.map(([label, seq]) => (
          <button key={label} className="m-key" onPointerDown={(e) => e.preventDefault()} onClick={() => sendInput(key, seq)}>{label}</button>
        ))}
      </div>
      <div className="m-composer">
        <ComposeField inputRef={input} draft={draft} setDraft={setDraft} placeholder="Répondre à Claude…" foldPastes={false} />
        <button className="m-send" disabled={!text.trim()} onPointerDown={(e) => e.preventDefault()} onClick={send} aria-label="Envoyer"><LuArrowUp size={18} /></button>
      </div>
    </>
  );
}

function NewScreen({ projects, go, load }) {
  const [projectId, setProjectId] = useState(projects[0]?.id || null);
  const [worktree, setWorktree] = useState(true);
  const [draft, setDraft] = useDraft('new-workspace');
  const prompt = draft.text;
  const setPrompt = (v) => setDraft((d) => ({ ...d, text: v }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const w = await api.post('/api/workspaces', { projectId, prompt: prompt.trim(), worktree: !!projectId && worktree });
      clearDraft('new-workspace');
      await load();
      go({ kind: 'ws', id: w.id });
    } catch (e) { setError(e.message); setBusy(false); }
  };
  return (
    <>
      <header className="m-head">
        <button className="m-iconbtn" onClick={() => go({ kind: 'board' })} aria-label="Retour"><LuChevronLeft size={22} /></button>
        <h1>Nouvel espace</h1>
      </header>
      <div className="m-scroll m-form">
        <textarea className="m-prompt" autoFocus value={prompt} placeholder="Décris la tâche…" onChange={(e) => setPrompt(e.target.value)} />
        <h2 className="m-section">Projet</h2>
        <div className="m-chips">
          {projects.map((p) => (
            <button key={p.id} className={`m-chip ${projectId === p.id ? 'on' : ''}`} onClick={() => setProjectId(p.id)}><ProjectThumbnail project={p} /> {p.name}</button>
          ))}
          <button className={`m-chip ${projectId === null ? 'on' : ''}`} onClick={() => setProjectId(null)}>Session libre</button>
        </div>
        {projectId && (
          <>
            <h2 className="m-section">Où</h2>
            <div className="m-chips">
              <button className={`m-chip ${worktree ? 'on' : ''}`} onClick={() => setWorktree(true)}>Worktree (branche isolée)</button>
              <button className={`m-chip ${!worktree ? 'on' : ''}`} onClick={() => setWorktree(false)}>Local</button>
            </div>
          </>
        )}
        {error && <div className="error-bar">{error}</div>}
        <button className="m-primary" disabled={busy} onClick={create}>{busy ? 'Création…' : 'Lancer Claude'}</button>
      </div>
    </>
  );
}
