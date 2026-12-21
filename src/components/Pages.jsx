import { useEffect, useMemo, useRef, useState } from 'react';
import { LuSearch, LuPlay, LuBrain, LuHistory, LuMessageSquare } from 'react-icons/lu';
import BotAvatar from './BotAvatar.jsx';
import { Markdown, UserText } from './AgentChat.jsx';
import { api, ago } from '../api.js';
import { ProjectThumbnail } from './ui.jsx';
import { UsageSection } from './UsagePage.jsx';
import { UpdateSection } from './UpdateSection.jsx';
import { THEME_PREFS, setThemePref, useThemePref } from '../theme.js';
import AccentPicker from './AccentPicker.jsx';
import CloudflareMcp from './CloudflareMcp.jsx';

export function PageHeader({ title, children }) {
  return (
    <header className="page-head">
      <h1>{title}</h1>
      <div className="page-head-actions">{children}</div>
    </header>
  );
}

// Markdown memory file shared by every agent of a project (or by free sessions).
export function MemoryEditor({ memoryId }) {
  const [mem, setMem] = useState(null);
  const [saved, setSaved] = useState(true);
  const timer = useRef(null);
  const load = () => api.get(`/api/projects/${memoryId}/memory`).then((m) => { setMem(m); setSaved(true); });
  useEffect(() => { load(); }, [memoryId]);
  // Agents edit this file too: pick up their changes when coming back to the window.
  useEffect(() => {
    const onFocus = () => saved && load();
    addEventListener('focus', onFocus);
    return () => removeEventListener('focus', onFocus);
  }, [saved, memoryId]);

  const change = (content) => {
    setMem({ ...mem, content });
    setSaved(false);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => api.put(`/api/projects/${memoryId}/memory`, { content }).then(() => setSaved(true)), 600);
  };
  if (!mem) return null;
  return (
    <div className="memory">
      <div className="memory-head">
        <p>Injectée au lancement de chaque agent. Claude la complète lui-même quand il apprend quelque chose de durable.</p>
        <span className="memory-path">{saved ? 'Enregistré' : 'Modification…'} · {mem.path.replace(/^\/Users\/[^/]+/, '~')}</span>
      </div>
      <textarea spellCheck={false} value={mem.content} onChange={(e) => change(e.target.value)} placeholder="# Conventions, décisions, commandes utiles…" />
    </div>
  );
}

export function MemoryPage({ projects, initial }) {
  const [sel, setSel] = useState(initial || projects[0]?.id || 'sessions');
  return (
    <div className="page">
      <PageHeader title="Mémoire" />
      <div className="split-page">
        <nav className="split-nav">
          {projects.map((p) => (
            <button key={p.id} className={`split-nav-item ${sel === p.id ? 'active' : ''}`} onClick={() => setSel(p.id)}>
              <ProjectThumbnail project={p} /> <span className="fade-r">{p.name}</span>
            </button>
          ))}
          <button className={`split-nav-item ${sel === 'sessions' ? 'active' : ''}`} onClick={() => setSel('sessions')}>
            <span className="thumb"><LuBrain size={10} /></span> <span>Sessions libres</span>
          </button>
        </nav>
        <div className="split-body"><MemoryEditor key={sel} memoryId={sel} /></div>
      </div>
    </div>
  );
}

// History rows open the conversation: an agent's chat on its thread, or else the read-only conversation view.
export function SessionList({ sessions, projectsById, agentsBySlug = {}, highlight, go }) {
  return (
    <div className="list">
      {sessions.map((s) => {
        const agent = s.agent && agentsBySlug[s.agent];
        const open = () => go(agent && s.conversation != null ? { kind: 'agent', id: `${s.agent}/${s.conversation}` } : { kind: 'conv', id: s.sessionId });
        return (
          <div key={s.sessionId} className={`list-row clickable ${highlight === s.sessionId ? 'highlight' : ''}`} role="button" tabIndex={0} title={s.firstPrompt || s.title}
            onClick={open} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } }}>
            {agent ? <BotAvatar spec={agent.avatar} seed={agent.slug} size={16} className="list-bot" /> : <LuMessageSquare size={14} className="list-icon" />}
            <span className="list-title fade-r">{s.title}</span>
            <span className="list-meta">{agent ? agent.label : projectsById?.[s.projectId]?.name ?? s.cwd.replace(/^\/Users\/[^/]+/, '~')}</span>
            <span className="list-meta">{s.prompts} msg</span>
            <span className="list-time">{ago(s.updatedAt)}</span>
          </div>
        );
      })}
      {!sessions.length && <p className="empty-note">Aucune conversation trouvée.</p>}
    </div>
  );
}

// A past Claude Code session as a conversation (no terminal, no workspace); it can still be resumed in a terminal.
export function TranscriptPage({ sessionId, projects, go }) {
  const [t, setT] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const end = useRef(null);
  useEffect(() => {
    api.get(`/api/history/${sessionId}`).then(setT).catch(async (e) => {
      // A server older than this page has no transcript route: show the list entry so it can still be resumed.
      const entry = await api.get('/api/history').then((l) => l.find((s) => s.sessionId === sessionId)).catch(() => null);
      if (entry) setT({ ...entry, partial: true, messages: entry.firstPrompt ? [{ role: 'user', text: entry.firstPrompt }] : [] });
      else setError(e.message);
    });
  }, [sessionId]);
  useEffect(() => { if (t) end.current?.scrollIntoView({ block: 'end' }); }, [t]);
  const project = t && projects.find((p) => t.cwd === p.path || t.cwd?.startsWith(p.path + '/'));
  const resume = async () => { setBusy(true); try { await resumeSession({ ...t, projectId: project?.id ?? null }, go); } finally { setBusy(false); } };
  return (
    <div className="chat transcript">
      <header className="chat-head">
        <div className="chat-head-text">
          <span className="chat-conv-title">{t?.title || 'Conversation'}</span>
          <span className="chat-status">{t ? `${project?.name ?? t.cwd.replace(/^\/Users\/[^/]+/, '~')} · ${ago(t.updatedAt)}` : error || 'Lecture…'}</span>
        </div>
        <div className="chat-head-actions">
          <button className="btn-ghost" onClick={() => go({ kind: 'history', id: sessionId })}><LuHistory size={13} /> Historique</button>
          <button className="btn-ghost" disabled={!t || busy} onClick={resume}><LuPlay size={12} /> Reprendre dans un terminal</button>
        </div>
      </header>
      <div className="chat-list">
        <div className="chat-column">
          {t?.truncated > 0 && <div className="msg-system">{t.truncated} messages plus anciens non affichés</div>}
          {t?.messages.map((m, i) => (m.role === 'user'
            ? <div key={i} className="msg user"><UserText text={m.text} /></div>
            : <div key={i} className="msg agent"><div className="msg-body"><div className="msg-text"><Markdown text={m.text} name={`conversation-${sessionId.slice(0, 8)}`} /></div></div></div>))}
          {t?.partial && <div className="msg-system">Fil complet disponible après le prochain redémarrage d'Agentik</div>}
          {t && !t.partial && !t.messages.length && <p className="empty-note">Cette conversation ne contient aucun message texte.</p>}
          <div ref={end} />
        </div>
      </div>
    </div>
  );
}

export async function resumeSession(s, go) {
  try {
    const w = await api.post('/api/workspaces', { projectId: s.projectId, name: s.title.slice(0, 80), resumeSessionId: s.sessionId });
    go({ kind: 'ws', id: w.id });
  } catch (e) {
    alert(e.message);
  }
}

export function HistoryPage({ projects, agents = [], go, routeId }) {
  const [list, setList] = useState(null);
  const [q, setQ] = useState('');
  const [project, setProject] = useState(routeId?.startsWith('p-') ? routeId.slice(2) : 'all');
  const highlight = routeId?.startsWith('p-') ? null : routeId;
  useEffect(() => { api.get('/api/history').then(setList); }, []);
  const projectsById = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p])), [projects]);
  const agentsBySlug = useMemo(() => Object.fromEntries(agents.map((a) => [a.slug, a])), [agents]);
  const filtered = (list || []).filter((s) =>
    (project === 'all' || (project === 'none' ? !s.projectId : s.projectId === project)) &&
    (!q || (s.title + ' ' + (s.firstPrompt || '')).toLowerCase().includes(q.toLowerCase())));
  return (
    <div className="page">
      <PageHeader title="Historique">
        <div className="search-field">
          <LuSearch size={14} />
          <input placeholder={`Rechercher dans ${list?.length ?? '…'} conversations`} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </PageHeader>
      <div className="chips">
        <button className={`chip ${project === 'all' ? 'on' : ''}`} onClick={() => setProject('all')}>Tout</button>
        {projects.map((p) => (
          <button key={p.id} className={`chip ${project === p.id ? 'on' : ''}`} onClick={() => setProject(p.id)}><ProjectThumbnail project={p} size={14} /> {p.name}</button>
        ))}
        <button className={`chip ${project === 'none' ? 'on' : ''}`} onClick={() => setProject('none')}>Hors projet</button>
      </div>
      <div className="page-scroll">
        {list ? <SessionList sessions={filtered} projectsById={projectsById} agentsBySlug={agentsBySlug} highlight={highlight} go={go} /> : <p className="empty-note">Lecture de ~/.claude/projects…</p>}
      </div>
    </div>
  );
}

export function SettingsPage({ me }) {
  const [perm, setPerm] = useState(() => ('Notification' in window ? Notification.permission : 'unsupported'));
  const [tab, setTab] = useState('general');
  const rows = me ? [
    ['Serveur', `http://localhost:${me.port}`],
    ['Claude Code', me.claude],
    ['Données', `${me.hubDir} — base, mémoires, worktrees`],
    ['Historique lu depuis', `${me.home}/.claude/projects`],
  ] : [];
  return (
    <div className="page">
      <PageHeader title="Réglages" />
      <div className="chips settings-tabs">
        <button className={`chip ${tab === 'general' ? 'on' : ''}`} onClick={() => setTab('general')}>Général</button>
        <button className={`chip ${tab === 'usage' ? 'on' : ''}`} onClick={() => setTab('usage')}>Utilisation</button>
        <button className={`chip ${tab === 'integrations' ? 'on' : ''}`} onClick={() => setTab('integrations')}>Intégrations</button>
      </div>
      <div className="page-scroll">
        {tab === 'usage' ? <div className="settings wide"><UsageSection /></div> : tab === 'integrations' ? <Integrations /> : (
        <div className="settings">
          <Appearance />
          <UpdateSection />
          <section>
            <h2>Notifications</h2>
            <div className="settings-row">
              <span>Prévenir quand un agent a fini ou attend une réponse</span>
              {perm === 'granted' ? <span className="tag green">activées</span> : (
                <button className="btn-ghost" onClick={() => Notification.requestPermission().then(setPerm)} disabled={perm === 'unsupported'}>Activer</button>
              )}
            </div>
          </section>
          <section>
            <h2>Agent chef d'équipe</h2>
            <div className="settings-row">
              <span>Choisir à nouveau le genre, le nom, l'avatar et ton prénom. L'agent chef est mis à jour (ou créé) ; les autres agents ne changent pas.</span>
              <button className="btn-ghost" onClick={() => { location.hash = '#/onboarding'; }}>Refaire l'onboarding</button>
            </div>
            <LeadManagesAgents />
          </section>
          <SessionsAutonomy />
          <ContextRelay />
          <SessionsLifecycle />
          <RemoteAccess />
          <section>
            <h2>Emplacements</h2>
            {rows.map(([k, v]) => (
              <div key={k} className="settings-row"><span>{k}</span><code>{v}</code></div>
            ))}
          </section>
          <section>
            <h2>Raccourcis</h2>
            {[['⌘N', 'Nouvel espace de travail (dans un chat d\'agent : nouvelle conversation)'], ['⌥⌘← →', 'Conversation précédente / suivante'], ['⌘K', 'Rechercher'], ['⌘T', 'Nouveau terminal'], ['⌘⇧T', 'Rouvrir le dernier onglet fermé'], ['⌘D', 'Diviser le panneau'], ['⌘⌥1…9', 'Aller à l\'espace n'], ['⇧↵', 'Nouvelle ligne dans Claude']].map(([k, v]) => (
              <div key={k} className="settings-row"><span>{v}</span><kbd className="sb-kbd visible">{k}</kbd></div>
            ))}
          </section>
        </div>
        )}
      </div>
    </div>
  );
}

// MCP servers set up from Agentik, for every session and agent (user scope of Claude Code).
function Integrations() {
  return (
    <div className="settings">
      <section>
        <h2>Portail MCP Cloudflare</h2>
        <p className="settings-intro">Les outils internes de ton entreprise, publiés par Cloudflare. Une fois connecté, toutes les sessions et tous les agents peuvent les utiliser (serveur MCP « cloudflare » de Claude Code).</p>
        <CloudflareMcp />
      </section>
    </div>
  );
}

// Light, dark, or whatever the system uses (followed live), kept in this browser only; the accent colour is saved on the Mac.
function Appearance() {
  const pref = useThemePref();
  return (
    <section>
      <h2>Apparence</h2>
      <div className="settings-row">
        <span>Thème de l'interface{pref === 'system' && <span className="muted"> — suit le réglage du système</span>}</span>
        <div className="wsp-segmented">
          {THEME_PREFS.map(([k, label]) => <button key={k} className={pref === k ? 'on' : ''} onClick={() => setThemePref(k)}>{label}</button>)}
        </div>
      </div>
      <div className="settings-row">
        <span>Couleur d'accent<span className="muted"> — liens, sélections, pastilles et indicateurs ; partagée avec le téléphone</span></span>
        <AccentPicker />
      </div>
    </section>
  );
}

// The team lead may edit and delete agents from the CLI (update-agent, delete-agent), never itself.
function LeadManagesAgents() {
  const [cfg, setCfg] = useState(null);
  useEffect(() => { api.get('/api/lead-settings').then(setCfg).catch(() => {}); }, []);
  if (!cfg) return null;
  const toggle = () => api.put('/api/lead-settings', { manageAgents: !cfg.manageAgents }).then(setCfg).catch((e) => alert(e.message));
  return (
    <div className="settings-row">
      <span>L'agent chef peut gérer les agents : les modifier et les supprimer (jamais lui-même)</span>
      <span className="settings-row-actions">
        <span className={`tag ${cfg.manageAgents ? 'green' : ''}`}>{cfg.manageAgents ? 'activé' : 'désactivé'}</span>
        <button className="btn-ghost" onClick={toggle}>{cfg.manageAgents ? 'Désactiver' : 'Activer'}</button>
      </span>
    </div>
  );
}

// Sessions launched by the app run without permission prompts; a guard refuses what can't be undone.
function SessionsAutonomy() {
  const [cfg, setCfg] = useState(null);
  useEffect(() => { api.get('/api/sessions-settings').then(setCfg).catch(() => {}); }, []);
  if (!cfg) return null;
  const save = (patch) => api.put('/api/sessions-settings', patch).then(setCfg).catch((e) => alert(e.message));
  const row = (k, label) => (
    <div className="settings-row">
      <span>{label}</span>
      <span className="settings-row-actions">
        <span className={`tag ${cfg[k] ? 'green' : ''}`}>{cfg[k] ? 'activé' : 'désactivé'}</span>
        <button className="btn-ghost" onClick={() => save({ [k]: !cfg[k] })}>{cfg[k] ? 'Désactiver' : 'Activer'}</button>
      </span>
    </div>
  );
  return (
    <section>
      <h2>Sessions en full auto</h2>
      {row('fullAuto', "Les sessions, les onglets et le chat des agents ne s'arrêtent jamais sur une demande d'autorisation, quel que soit le mode réglé dans l'agent ; seul un mode choisi pour une session reste prioritaire. S'applique aux sessions et aux tours démarrés ensuite.")}
      {row('guard', "Garde-fou : refuser git push vers main/master, les déploiements en production et les suppressions hors du dossier de la session (sauf ligne « AUTORISÉ: push main », « AUTORISÉ: deploy prod » ou « AUTORISÉ: suppression » dans la mission ou une consigne)")}
    </section>
  );
}

// Automatic relay: past a share of the model's context window, a session hands over to a fresh one.
function ContextRelay() {
  const [cfg, setCfg] = useState(null);
  useEffect(() => { api.get('/api/relay').then(setCfg).catch(() => {}); }, []);
  const save = (patch) => api.put('/api/relay', patch).then(setCfg).catch((e) => alert(e.message));
  if (!cfg) return null;
  const learned = Object.entries(cfg.learned || {});
  return (
    <section>
      <h2>Relais automatique (contexte plein)</h2>
      <div className="settings-row">
        <span>Quand une session a un contexte trop rempli, elle écrit un résumé de passation et une nouvelle session reprend le travail</span>
        <button className="btn-ghost" onClick={() => save({ enabled: !cfg.enabled })}>{cfg.enabled ? 'Désactiver' : 'Activer'}</button>
      </div>
      <div className="settings-row">
        <span>Seuil, en % de la fenêtre du modèle</span>
        <input type="number" min="1" max="95" defaultValue={cfg.percent} key={`p${cfg.percent}`} onBlur={(e) => Number(e.target.value) !== cfg.percent && save({ percent: Number(e.target.value) })} />
      </div>
      <div className="settings-row">
        <span>Plafond en tokens, quelle que soit la fenêtre (200k par défaut, vide = aucun)</span>
        <input type="number" min="0" step="1000" placeholder="aucun" defaultValue={cfg.maxTokens ?? ''} key={`m${cfg.maxTokens}`} onBlur={(e) => (Number(e.target.value) || null) !== cfg.maxTokens && save({ maxTokens: Number(e.target.value) || null })} />
      </div>
      <div className="settings-row">
        <span>Fenêtres connues (apprises des agents ; 200k par défaut, 1M si le modèle finit par [1m])</span>
        <code>{learned.length ? learned.map(([m, w]) => `${m} : ${w >= 1e6 ? `${w / 1e6}M` : `${Math.round(w / 1000)}k`}`).join(' · ') : 'aucune encore'}</code>
      </div>
    </section>
  );
}

// Finished sessions close after a while (Claude stops, the conversation resumes when opened), then get archived.
function SessionsLifecycle() {
  const [cfg, setCfg] = useState(null);
  useEffect(() => { api.get('/api/sessions-lifecycle').then(setCfg).catch(() => {}); }, []);
  const save = (patch) => api.put('/api/sessions-lifecycle', patch).then(setCfg).catch((e) => alert(e.message));
  if (!cfg) return null;
  const num = (key, props) => (
    <input type="number" min="0" {...props} defaultValue={cfg[key]} key={`${key}${cfg[key]}`}
      onBlur={(e) => Number(e.target.value) !== cfg[key] && save({ [key]: Number(e.target.value) || 0 })} />
  );
  return (
    <section>
      <h2>Sessions ouvertes</h2>
      <div className="settings-row">
        <span>Arrêter Claude dans une session terminée et inactive depuis (heures, 0 = jamais). La conversation reprend quand on ouvre la session.</span>
        {num('closeAfterHours', { max: 720 })}
      </div>
      <div className="settings-row">
        <span>Archiver une session fermée inactive depuis (jours, 0 = jamais). Jamais si son dossier a des modifications non commitées ou des commits ni poussés ni mergés.</span>
        {num('archiveAfterDays', { max: 365 })}
      </div>
      <div className="settings-row">
        <span>Sessions ouvertes en même temps, au plus (0 = sans limite). Au-delà, les plus anciennes inactives sont fermées, jamais une session au travail ou en attente.</span>
        {num('maxOpen', { max: 500 })}
      </div>
      <div className="settings-row">
        <span>Rafraîchir la barre d'état de Claude toutes les quelques secondes dans les sessions (refreshInterval de ta statusline ; désactivé, elle se met à jour à chaque événement)</span>
        <button className="btn-ghost" onClick={() => save({ statuslineRefresh: !cfg.statuslineRefresh })}>{cfg.statuslineRefresh ? 'Désactiver' : 'Activer'}</button>
      </div>
    </section>
  );
}

// Phone access: the Mac listens on the network, a QR code carries the pairing token.
function RemoteAccess() {
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.get('/api/remote').then(setSt).catch(() => {}); }, []);
  const call = async (url, body) => {
    setBusy(true);
    try { setSt(await api.post(url, body)); } catch (e) { alert(e.message); }
    setBusy(false);
  };
  if (!st) return null;
  return (
    <section>
      <h2>Accès depuis le téléphone</h2>
      <div className="settings-row">
        <span>Piloter tes sessions depuis ton iPhone (Safari, puis « Sur l'écran d'accueil »)</span>
        {st.enabled
          ? <button className="btn-ghost" disabled={busy} onClick={() => call('/api/remote', { enabled: false })}>Désactiver</button>
          : <button className="btn-ghost" disabled={busy} onClick={() => call('/api/remote', { enabled: true })}>Activer</button>}
      </div>
      {st.enabled && (
        <>
          {!st.addresses.length && <p className="remote-hint">Aucun réseau détecté. Connecte le Mac au Wi‑Fi ou à Tailscale.</p>}
          <div className="remote-qrs">
            {st.addresses.map((a) => (
              <div key={a.address} className="remote-qr">
                <div className="remote-qr-img" dangerouslySetInnerHTML={{ __html: a.qr }} />
                <strong>{a.label}</strong>
                <code>{a.address}</code>
                <span className="muted">{a.tailscale ? 'Marche partout, chiffré' : 'Même Wi‑Fi uniquement'}</span>
              </div>
            ))}
          </div>
          <p className="remote-hint">
            Scanne avec l'appareil photo de l'iPhone, puis dans Safari : Partager → Sur l'écran d'accueil.
            Ce QR code donne un accès complet à tes sessions, ne le partage pas.
            {!st.addresses.some((a) => a.tailscale) && <> Pour y accéder hors de chez toi, installe <a href="https://tailscale.com/download" target="_blank" rel="noreferrer">Tailscale</a> sur le Mac et l'iPhone.</>}
          </p>
          <div className="settings-row">
            <span>Déconnecter tous les téléphones reliés (nouveau QR code)</span>
            <button className="btn-ghost" disabled={busy} onClick={() => confirm('Déconnecter tous les téléphones ?') && call('/api/remote/rotate')}>Révoquer</button>
          </div>
        </>
      )}
    </section>
  );
}
