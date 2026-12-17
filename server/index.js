import express from 'express';
import { WebSocketServer } from 'ws';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { db, HUB_DIR, HOOKS_DIR, WORKTREES_DIR, MEMORY_DIR, memoryFile, resolveWorkspaceId } from './db.js';
import * as git from './git.js';
import { listSessions, lastAssistantText, recentAssistantTexts, firstPrompt, readTranscript } from './history.js';
import { listAgents, getAgent, deleteAgent, isSlug, slugify } from './agents.js';
import * as onboarding from './onboarding.js';
import { appearance, setAppearance } from './appearance.js';
import { sessions, spawn, spawnShell, killWorkspace, which, homedir, childEnv } from './pty.js';
import { createSchedule, listSchedules, deleteSchedule, setActive, updateSchedule, runNow, forUi, onSchedulesChange, startScheduler } from './schedules.js';
import { initChat, sendToAgent, chatHistory, isBusy, busySince, resetChat, stopTurn, conversations, resumeInterrupted, newConversation, updateConversation, missions, saveAgentAs, onboard, chatGuardContext } from './chat.js';
import * as remote from './remote.js';
import * as relay from './relay.js';
import * as usage from './usage.js';
import { todayFromDaily } from '../src/stats.js';
import { promptTracker, reportTargets, typedByUser } from './reports.js';
import { makeUpdater, describe as describeUpdate, BOOT_ID } from './update.js';
import { keyedQueue } from './queue.js';
import * as lifecycle from './lifecycle.js';
import { makeCoffee } from './coffee.js';
import * as integrations from './integrations.js';
import { isRAS } from '../src/ras.js';
import { addDirAsked, isFolderTrustAsked, squashScreen } from './trust.js';
import { trustDirs } from './claude-config.js';
import { isCsvName, saveCsvMeta, readCsvMeta, publicMeta } from './csv-attach.js';
import { CSV_MAX } from '../src/csv.js';
import * as guard from './guard.js';
import { typeText, cleanTyped } from './typing.js';

const PORT = Number(process.env.PORT || 4317);
const HOST = '127.0.0.1';
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLAUDE = which('claude') || 'claude';
const GH = which('gh');
const COLORS = ['#7c8cff', '#4fd1a5', '#f6a04d', '#f06292', '#5ec8f2', '#c792ea', '#e6c84f', '#ff7a6b'];
const now = () => Date.now();
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
const uid = () => crypto.randomBytes(5).toString('hex');
const slug = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'ws';

// ---------- state & live updates ----------
const eventClients = new Set();
const statsCache = new Map();

function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const c of eventClients) c.send(s);
}

const getProject = (id) => db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
const getWorkspace = (id) => db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id);

function decorate(ws) {
  return {
    ...ws,
    is_worktree: !!ws.is_worktree,
    has_conversation: !!ws.has_conversation,
    archived: !!ws.archived,
    running: !!sessions.get(`${ws.id}:agent`)?.alive,
    run_running: !!sessions.get(`${ws.id}:run`)?.alive,
    stats: statsCache.get(ws.id) || null,
    // Panes ('agent', 'ag-…') whose Claude waits for "Yes, I trust this folder".
    trust_asks: trustPanes(ws.id),
  };
}

function state() {
  const projects = db.prepare('SELECT * FROM projects ORDER BY sort, created_at').all().map((p) => ({ ...p, has_icon: !!projectIcon(p), github: githubRepo(p.path) }));
  const workspaces = db.prepare('SELECT * FROM workspaces ORDER BY created_at DESC').all().map(decorate);
  return { projects, workspaces, agents: listAgents() };
}

function pushWorkspace(id) {
  const ws = getWorkspace(id);
  if (ws) broadcast({ type: 'workspace', workspace: decorate(ws) });
}

function setStatus(id, status, lastMessage) {
  const ws = getWorkspace(id);
  if (!ws) return;
  if (ws.status !== status) {
    db.prepare('UPDATE workspaces SET status = ?, status_since = ?, updated_at = ? WHERE id = ?').run(status, now(), now(), id);
  }
  if (lastMessage !== undefined) db.prepare('UPDATE workspaces SET last_message = ? WHERE id = ?').run(lastMessage, id);
  pushWorkspace(id);
}

// A (re)started or exited agent is no longer busy, but "to review"/"done" stay meaningful.
function settle(id) {
  const ws = getWorkspace(id);
  if (ws && (ws.status === 'working' || ws.status === 'waiting')) setStatus(id, 'idle');
  else pushWorkspace(id);
}

function logEvent(id, kind, text) {
  db.prepare('INSERT INTO events (workspace_id, kind, text, at) VALUES (?, ?, ?, ?)').run(id, kind, text ?? null, now());
}

// Each refresh spawns several git processes: they go through one queue, two at a time.
const statsQueue = keyedQueue(computeStats, 2);
function refreshStats(id) { statsQueue.push(id); }

async function computeStats(id) {
  const ws = getWorkspace(id);
  if (!ws || !fs.existsSync(ws.cwd)) return;
  try {
    const s = await git.stats(ws);
    const prev = statsCache.get(id);
    statsCache.set(id, s);
    if (JSON.stringify(prev) !== JSON.stringify(s)) pushWorkspace(id);
  } catch {}
}

// ---------- agent launch ----------
// PreToolUse prints the answer: that's how Supersept stops a turn whose context got too heavy (see the hook).
function hookSettings(wsId) {
  const cmd = (event) => ({
    type: 'command',
    command: `curl -s -m 3 -X POST -H 'Content-Type: application/json' --data-binary @- http://${HOST}:${PORT}/api/hook/${wsId}/${event}${event === 'PreToolUse' ? ' 2>/dev/null' : ' >/dev/null 2>&1'} || true`,
  });
  const hooks = {};
  for (const e of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Notification', 'Stop', 'StopFailure', 'SessionEnd', 'PreCompact']) {
    hooks[e] = [{ ...(e === 'PreToolUse' ? { matcher: '*' } : {}), hooks: [cmd(e)] }];
  }
  const file = path.join(HOOKS_DIR, `${wsId}.json`);
  fs.writeFileSync(file, JSON.stringify({ hooks, ...statusLineSettings(), ...guard.NO_BYPASS_WARNING }, null, 2));
  return file;
}

// Agent tabs get no session hooks (status, relay belong to the main session): the status line and the guard only.
function tabSettings(wsId, agent) {
  const file = path.join(HOOKS_DIR, `${wsId}-tabs.json`);
  fs.writeFileSync(file, JSON.stringify({ hooks: guard.guardHook(`http://${HOST}:${PORT}/api/hook/${wsId}/Guard?agent=${agent}`), ...statusLineSettings(), ...guard.NO_BYPASS_WARNING }, null, 2));
  return file;
}

// ---------- session lifecycle (lifecycle.js) ----------
const sessionsCfg = lifecycle.makeConfig(path.join(HUB_DIR, 'lifecycle.json'));
function statusLineSettings() {
  let user = null;
  try { user = JSON.parse(fs.readFileSync(path.join(homedir, '.claude', 'settings.json'), 'utf8')).statusLine; } catch {}
  const statusLine = lifecycle.statusLineOverride(user, sessionsCfg.get());
  return statusLine ? { statusLine } : {};
}

// Sessions outside any project share one memory file.
const SESSIONS_MEMORY_ID = 'sessions';
// Long texts for Claude (missions, messages, handoffs) go through a file it reads, not the command line or the PTY.
const PROMPTS_DIR = path.join(HUB_DIR, 'prompts');
fs.mkdirSync(PROMPTS_DIR, { recursive: true });
const PROMPT_INLINE_MAX = 3000;
const MESSAGE_INLINE_MAX = 1500;
// The memory is resent with every request of every session: past this size, only its beginning is injected.
const MEMORY_INLINE_MAX = 12000;

function promptFile(name, text) {
  const file = path.join(PROMPTS_DIR, `${name}.md`);
  fs.writeFileSync(file, text);
  return file;
}

const memoryExcerpt = (content, file) => {
  if (content.length <= MEMORY_INLINE_MAX) return content;
  const cut = content.lastIndexOf('\n', MEMORY_INLINE_MAX * 0.75);
  return `${content.slice(0, cut > 0 ? cut : MEMORY_INLINE_MAX * 0.75)}\n\n[… mémoire tronquée : ${content.length} caractères au total. Lis le fichier ${file} en entier avec Read avant de commencer, la suite contient aussi des règles.]`;
};

function systemPrompt(ws, project) {
  const mem = memoryFile(project?.id ?? SESSIONS_MEMORY_ID);
  const content = memoryExcerpt(fs.existsSync(mem) ? fs.readFileSync(mem, 'utf8').trim() : '', mem);
  return [
    project
      ? `Tu tournes dans Supersept, workspace "${ws.name}" du projet "${project.name}" (${project.path}).`
      : `Tu tournes dans Supersept, session libre "${ws.name}" (hors projet) dans ${ws.cwd}.`,
    ws.is_worktree ? `Ce workspace est un git worktree isolé sur la branche "${ws.branch}" (base: ${ws.base_branch}). Ne travaille que dans ${ws.cwd}.` : '',
    `Mémoire persistante ${project ? 'du projet' : 'des sessions libres'} : ${mem}`,
    `Elle est partagée entre toutes les sessions ${project ? 'de ce projet' : 'libres'}. Quand tu apprends quelque chose de durable (décisions, conventions, commandes utiles, état d'avancement, pièges), mets-la à jour de façon concise (puces courtes, sections par thème). N'y mets rien d'éphémère. Garde-la courte (moins de ${MEMORY_INLINE_MAX} caractères) : fusionne ou retire les règles redondantes plutôt que d'en empiler.`,
    "Chaque image que tu regardes (capture d'écran, Read d'un .png/.jpg) reste dans le contexte en base64, et au-delà d'environ 30 Mo l'API refuse toute requête : ne regarde que les captures utiles, réduites (par ex. sips -Z 1200), et ne relis pas la même plusieurs fois.",
    content ? `--- Contenu actuel de la mémoire ---\n${content}\n--- fin ---` : 'La mémoire est vide pour l\'instant.',
  ].filter(Boolean).join('\n');
}

// Coffee mode (coffee.js): caffeinate keeps the Mac awake while it is on.
const coffee = makeCoffee({ file: path.join(HUB_DIR, 'coffee.json'), onChange: (c) => broadcast({ type: 'coffee', coffee: c }) });

let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { shuttingDown = true; coffee.shutdown(); process.exit(0); });
process.on('exit', () => coffee.shutdown());

// Workspaces whose next launch must fork the resumed conversation instead of continuing it.
const forkPending = new Set();

// Claude Code records live sessions in ~/.claude/sessions/<pid>.json. Two processes on one
// conversation would interleave its transcript, so refuse to resume one still open elsewhere.
function externalHolder(sessionId) {
  const dir = path.join(homedir, '.claude', 'sessions');
  const ours = new Set([...sessions.values()].filter((s) => s.alive).map((s) => s.proc.pid));
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)); } catch {}
  for (const f of files) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (info.sessionId !== sessionId || ours.has(info.pid)) continue;
      process.kill(info.pid, 0); // throws if the process is gone
      return info.pid;
    } catch {}
  }
  return null;
}

function startAgent(wsId) {
  const ws = getWorkspace(wsId) && { ...getWorkspace(wsId), fork_pending: forkPending.delete(wsId) };
  if (!ws) throw new Error('workspace introuvable');
  const project = ws.project_id ? getProject(ws.project_id) : null;
  if (!fs.existsSync(ws.cwd)) throw new Error(`dossier introuvable : ${ws.cwd}`);
  if (ws.has_conversation) {
    const pid = externalHolder(ws.session_id);
    if (pid) throw Object.assign(new Error(`Cette conversation est encore ouverte dans un autre terminal (process ${pid}, par exemple un onglet iTerm).\r\nFerme-la là-bas : elle reprendra ici automatiquement.`), { busy: true });
  }
  const args = ['--settings', hookSettings(ws.id), '--add-dir', MEMORY_DIR, '--add-dir', PROMPTS_DIR, '--append-system-prompt', systemPrompt(ws, project), '-n', ws.name];
  // A custom agent brings its own instructions/model; the workspace's explicit choices win.
  const agent = ws.agent ? getAgent(ws.agent) : null;
  if (agent) args.push('--agent', agent.slug);
  if (ws.model) args.push('--model', ws.model);
  const effort = ws.effort || agent?.effort;
  if (effort) args.push('--effort', effort);
  // Full auto by default: nothing stops on a permission prompt, the guard (PreToolUse hook) refuses the irreversible.
  const mode = guard.permissionMode(ws.permission_mode, agent?.permissionMode);
  if (mode) args.push('--permission-mode', mode);
  if (mode === 'dontAsk' && guard.isReadOnly(agent)) args.push(...guard.readOnlyArgs());
  if (ws.has_conversation) {
    args.push('--resume', ws.session_id);
    if (ws.fork_pending) args.push('--fork-session');
  }
  else {
    args.push('--session-id', ws.session_id);
    const first = ws.initial_prompt || agent?.initialPrompt;
    // "--" ends the options: a prompt starting with "-" would otherwise be read as one.
    if (first) args.push('--', first.length > PROMPT_INLINE_MAX
      ? `${first.slice(0, 300).trim()}…\n\nCe message est long : il est en entier dans ${promptFile(ws.id, first)}. Lis ce fichier en entier avec Read avant toute action, puis suis-le.`
      : first);
  }
  trustOwnDirs();
  // autostart marks agents to bring back if the hub restarts (update, crash, reboot).
  db.prepare('UPDATE workspaces SET autostart = 1 WHERE id = ?').run(ws.id);
  const s = spawn(`${ws.id}:agent`, CLAUDE, args, ws.cwd, {
    env: { CLAUDE_HUB_WORKSPACE: ws.id },
    onExit: () => {
      // Messages still waiting are kept for the next start.
      clearTimeout(booting.get(ws.id));
      booting.delete(ws.id);
      if (!shuttingDown) db.prepare('UPDATE workspaces SET autostart = 0 WHERE id = ?').run(ws.id);
      // Died while writing its handoff: build it from the transcript instead.
      if (!shuttingDown && relaying.get(ws.id)?.phase === 'asking') finishRelay(ws.id, null, 'transcript');
      settle(ws.id);
      refreshStats(ws.id);
    },
  });
  clearTimeout(booting.get(ws.id));
  booting.set(ws.id, setTimeout(() => ready(ws.id), BOOT_TIMEOUT));
  watchTrustPrompt(s, ws, project);
  settle(ws.id);
  checkCap();
  return s;
}

// Folders the user already trusted in Claude Code (read-only look at ~/.claude.json).
function trustedByUser(dir) {
  try {
    const projects = JSON.parse(fs.readFileSync(path.join(homedir, '.claude.json'), 'utf8')).projects || {};
    return !!projects[real(dir)]?.hasTrustDialogAccepted || !!projects[dir]?.hasTrustDialogAccepted;
  } catch {
    return false;
  }
}

// Claude Code asks "Do you trust this folder?" at launch, and never remembers the answer for the home
// folder, so every hub restart blocked all sessions running in ~. Answer it for the user when trusting is
// already their choice: home folder, a conversation they already worked on there, or a folder/project they
// approved before, or a project they added to the app (its folder, subfolders and the app's worktrees for it).
// A brand-new session in an unknown folder still asks (that's when the check matters): the app shows the
// question above the terminal, and the agent that launched it is told.
const inside = (dir, root) => { const d = real(dir), r = real(root); return d === r || d.startsWith(r.endsWith(path.sep) ? r : r + path.sep); };
function trustIsKnown(ws, project) {
  return real(ws.cwd) === real(homedir) || !!ws.has_conversation || !!ws.predecessor || trustedByUser(ws.cwd)
    || (project && (trustedByUser(project.path) || inside(ws.cwd, project.path) || inside(ws.cwd, WORKTREES_DIR)));
}

// Sessions (PTY key) whose Claude shows the trust question nobody answered yet. In Claude Code 2.1 "No, exit" comes
// first and is selected: any message pasted there followed by Enter quits Claude. So messages wait while it is shown.
const trustAsks = new Map(); // session key → workspace id
const trustPanes = (wsId) => [...trustAsks.keys()].filter((k) => k.startsWith(wsId + ':')).map((k) => k.slice(wsId.length + 1));
const acceptTrust = (s) => setTimeout(() => { s.write('\x1b[B'); setTimeout(() => s.write('\r'), 150); }, 300);

// The question is gone (answered in the app or in the terminal, or Claude quit): messages waiting for the session go on.
function trustAnswered(key) {
  const wsId = trustAsks.get(key);
  if (!wsId || !trustAsks.delete(key)) return;
  if (key.endsWith(':agent') && sessions.get(key)?.alive) {
    if (getWorkspace(wsId)?.status === 'waiting') setStatus(wsId, 'idle', null);
    clearTimeout(booting.get(wsId));
    booting.set(wsId, setTimeout(() => ready(wsId), BOOT_TIMEOUT));
  }
  pushWorkspace(wsId);
}

// Agentik's own folders, passed to every Claude it starts with --add-dir.
// Claude shows the resolved path (/tmp → /private/tmp): both forms are known.
const ownDirs = () => [...new Set([MEMORY_DIR, PROMPTS_DIR, path.join(HUB_DIR, 'attachments')].flatMap((d) => [d, real(d)]))];

// Marks Agentik's folders as trusted in ~/.claude.json when missing (Claude Code then no longer asks about
// them). Checked before each launch: a Claude Code saving its config from memory could drop the mark.
function trustOwnDirs() {
  try {
    const added = trustDirs(ownDirs());
    if (added.length) console.log(`  dossiers Agentik approuvés dans ~/.claude.json : ${added.map((d) => d.replace(homedir, '~')).join(', ')}`);
  } catch (e) { console.log(`  approbation des dossiers Agentik impossible : ${e.message}`); }
}

// Fallback when Claude asks anyway: answers "Yes, add it" for Agentik's folders, following what the terminal
// prints after each key (Claude redraws only what changed: the next question shows just its new path).
// ↓, check "❯ Yes, add it" is selected (sent again if lost), Enter; then a next question about one of our
// folders is answered the same way, one about any other folder is left to the user.
function answerAddDirs(s, ws, first, ask) {
  let dir = first;
  let phase = 'down';
  let mark = s.buffer.length;
  let tries = 0;
  let idle = 0;
  const since = () => squashScreen(s.buffer.slice(mark));
  const step = () => {
    if (!s.alive || ++tries > 30) return;
    const t = since();
    if (phase === 'down') {
      mark = s.buffer.length;
      s.write('\x1b[B');
      phase = 'check';
    } else if (phase === 'check') {
      if (t.includes('❯Yes,addit')) {
        mark = s.buffer.length;
        s.write('\r');
        logEvent(ws.id, 'trust', `Dossier ${dir.replace(homedir, '~')} (Agentik) ajouté automatiquement`);
        phase = 'after';
        idle = 0;
      } else phase = 'down';
    } else {
      // After Enter: another question (its choices drawn again), or Claude goes on.
      if (!/No,exit|Yes,addit/.test(t)) { if (++idle > 5) return; }
      else {
        const next = ownDirs().sort((x, y) => y.length - x.length).find((d) => t.includes(squashScreen(d)) && real(d) !== real(dir));
        if (!next) return ask(t);
        dir = next;
        phase = 'down';
      }
    }
    setTimeout(step, 600);
  };
  setTimeout(step, 800);
}

// Holds the session on a question for the user (banner in the app); messages wait until it is answered.
function askUser(s, ws, msg) {
  trustAsks.set(s.key, ws.id);
  s.proc.onExit(() => trustAnswered(s.key));
  if (s.key.endsWith(':agent')) {
    // Held until the question is answered (the boot timeout would paste them into it).
    clearTimeout(booting.get(ws.id));
    booting.set(ws.id, null);
    logEvent(ws.id, 'waiting', msg);
    setStatus(ws.id, 'waiting', msg);
    if (ws.owner_agent) reportToOwner(ws.id, 'attend une réponse', msg);
  } else pushWorkspace(ws.id);
}

// Startup questions, one after the other: trust the working folder, then (Claude Code 2.1.326+) each
// --add-dir folder never trusted before, asked again at every launch. Unanswered, the session never
// starts, and the next message pasted + Enter picks "No, exit" (selected first) and quits Claude.
function watchTrustPrompt(s, ws, project) {
  let seen = '';
  let folderDone = false;
  let answering = false; // the fallback loop takes care of the questions that follow
  const sub = s.proc.onData((d) => {
    seen = (seen + d).slice(-4000).replace(/\x1b\[[0-9;?<>]*[a-zA-Z]/g, '');
    const added = !answering && addDirAsked(seen, ownDirs());
    if (added) {
      answering = true;
      const askOther = (dir) => askUser(s, ws, `Claude demande s'il peut ajouter le dossier ${String(dir).replace(homedir, '~').slice(0, 200)} : ouvre la session et choisis « Yes, add it ».`);
      if (added.own) answerAddDirs(s, ws, added.dir, () => askOther('demandé'));
      else askOther(added.dir);
      return;
    }
    if (folderDone || !isFolderTrustAsked(seen)) return;
    folderDone = true;
    seen = '';
    if (trustIsKnown(ws, project)) {
      acceptTrust(s);
      logEvent(ws.id, 'trust', `Dossier ${ws.cwd.replace(homedir, '~')} accepté automatiquement`);
      return;
    }
    askUser(s, ws, `Claude demande si tu fais confiance au dossier ${ws.cwd.replace(homedir, '~')} : ouvre la session et choisis « Faire confiance ».`);
  });
  setTimeout(() => sub.dispose(), 60000);
}

// Project "run" command (dev server, etc.) in its own PTY, like Superset's Run button.
function startRun(wsId) {
  const ws = getWorkspace(wsId);
  const project = ws?.project_id && getProject(ws.project_id);
  if (!project?.run_command) throw new Error("aucune commande d'exécution définie pour ce projet");
  const s = spawn(`${wsId}:run`, process.env.SHELL || '/bin/zsh', ['-lc', project.run_command], ws.cwd, { onExit: () => pushWorkspace(wsId) });
  pushWorkspace(wsId);
  return s;
}

// Claude Code stores a conversation once it has a first message: that's when to resume it.
const transcriptPath = (cwd, sessionId) => path.join(homedir, '.claude', 'projects', real(cwd).replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
const transcriptExists = (cwd, sessionId) => fs.existsSync(transcriptPath(cwd, sessionId));

// A secondary tab running a custom agent in the workspace folder, with its own conversation.
function startAgentTab(wsId, tabId) {
  const ws = getWorkspace(wsId);
  const tab = db.prepare('SELECT * FROM agent_tabs WHERE id = ? AND workspace_id = ?').get(tabId, wsId);
  if (!ws || !tab) throw new Error('onglet introuvable');
  const agent = getAgent(tab.agent);
  if (!agent) throw new Error(`l'agent « ${tab.agent} » n'existe plus`);
  const project = ws.project_id ? getProject(ws.project_id) : null;
  const args = ['--agent', agent.slug, '--add-dir', MEMORY_DIR, '--append-system-prompt', systemPrompt(ws, project), '-n', `${agent.label} · ${ws.name}`];
  args.push('--settings', tabSettings(wsId, agent.slug));
  if (agent.effort) args.push('--effort', agent.effort);
  const mode = guard.permissionMode(null, agent.permissionMode);
  if (mode) args.push('--permission-mode', mode);
  if (mode === 'dontAsk' && guard.isReadOnly(agent)) args.push(...guard.readOnlyArgs());
  if (transcriptExists(ws.cwd, tab.session_id)) {
    const pid = externalHolder(tab.session_id);
    if (pid) throw Object.assign(new Error(`Cette conversation est encore ouverte ailleurs (process ${pid}).`), { busy: true });
    args.push('--resume', tab.session_id);
  } else {
    args.push('--session-id', tab.session_id);
    if (agent.initialPrompt) args.push('--', agent.initialPrompt);
  }
  trustOwnDirs();
  const s = spawn(`${wsId}:ag-${tabId}`, CLAUDE, args, ws.cwd, { env: { CLAUDE_HUB_WORKSPACE: ws.id } });
  watchTrustPrompt(s, { ...ws, owner_agent: null, has_conversation: transcriptExists(ws.cwd, tab.session_id) ? 1 : ws.has_conversation }, project);
  return s;
}

function ensureSession(key) {
  const existing = sessions.get(key);
  if (existing) return existing;
  const [wsId, kind] = key.split(':');
  const ws = getWorkspace(wsId);
  if (!ws) return null;
  if (kind === 'agent') return startAgent(wsId);
  if (/^shell(-[\w]+)?$/.test(kind)) return spawnShell(key, ws.cwd);
  if (kind === 'run') return startRun(wsId);
  if (kind?.startsWith('ag-')) return startAgentTab(wsId, kind.slice(3));
  return null;
}

// ---------- http ----------
const app = express();
app.use(express.json({ limit: '5mb' }));

const ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`, `http://supersept.localhost:${PORT}`, 'http://localhost:5173', 'http://127.0.0.1:5173']);
const allowedOrigin = (o) => !o || ORIGINS.has(o);
const dist = path.join(ROOT, 'dist');
// This server can spawn processes: refuse cross-site requests, and anyone off this Mac without the phone token.
function trusted(req) {
  if (remote.isLoopback(req.socket.remoteAddress)) return allowedOrigin(req.headers.origin);
  const o = req.headers.origin;
  return remote.enabled() && remote.authed(req) && (!o || o === `http://${req.headers.host}`);
}
app.use((req, res, next) => {
  const local = remote.isLoopback(req.socket.remoteAddress);
  if (!local && remote.enabled() && req.path === '/pair') {
    if (!remote.tokenOk(req.query.token)) return res.status(403).type('html').send(remote.PAIR_PAGE);
    // Serve the app right here: "Add to Home Screen" keeps this URL, so the home screen app pairs itself on launch.
    res.setHeader('Set-Cookie', remote.cookie());
    return fs.existsSync(dist) ? res.sendFile(path.join(dist, 'index.html')) : res.redirect('/');
  }
  if (!trusted(req)) {
    if (local) return res.status(403).json({ error: 'origin refusée' });
    return res.status(remote.enabled() ? 401 : 403).type('html').send(remote.PAIR_PAGE);
  }
  // Hooks and pairing settings only make sense from the Mac itself.
  if (!local && /^\/api\/(hook|remote|update)\b/.test(req.path)) return res.status(403).json({ error: 'réservé au Mac' });
  next();
});

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => res.status(400).json({ error: e.message }));

app.get('/api/state', (req, res) => res.json(state()));

let fullName = null;
try { fullName = execFileSync('id', ['-F'], { encoding: 'utf8' }).trim(); } catch {}
app.get('/api/me', (req, res) => res.json({ name: fullName || os.userInfo().username, home: homedir, claude: CLAUDE, hubDir: HUB_DIR, port: PORT }));

// ---------- phone access ----------
const remoteSockets = new Set();
const dropRemote = () => { for (const s of remoteSockets) s.destroy(); };
// Re-bind once the response is out: 0.0.0.0 when phone access is on, 127.0.0.1 otherwise.
const relisten = () => { server.close(); server.listen(PORT, remote.listenHost()); };
app.get('/api/remote', wrap(async (req, res) => res.json(await remote.status(PORT))));
app.post('/api/remote', wrap(async (req, res) => {
  remote.setEnabled(!!req.body.enabled);
  if (!remote.enabled()) dropRemote();
  res.on('finish', relisten);
  res.json(await remote.status(PORT));
}));
app.post('/api/remote/rotate', wrap(async (req, res) => {
  remote.rotate();
  dropRemote();
  res.json(await remote.status(PORT));
}));

// ---------- built-in update ----------
// The app on this Mac only: never the phone, never an agent (the CLI sends X-Supersept-Agent), and starting
// one needs the Origin a browser sends, which a plain curl from a session does not.
const updater = makeUpdater();
app.get('/api/health', (req, res) => res.json({ ok: true, bootId: BOOT_ID }));
const appOnly = (req, res, next) => {
  if (req.get('X-Supersept-Agent')) return res.status(403).json({ error: "réservé à l'app : un agent ne peut pas mettre Agentik à jour" });
  if (req.method !== 'GET' && !ORIGINS.has(req.headers.origin)) return res.status(403).json({ error: "réservé à l'app ouverte sur ce Mac" });
  next();
};
const updateRoute = (fn) => [appOnly, (req, res) => fn().then((r) => res.json(r), (e) => { const d = describeUpdate(e); res.status(d.code === 'unknown' ? 500 : 400).json({ error: d.message, ...d }); })];
app.get('/api/update/version', ...updateRoute(() => updater.version()));
app.get('/api/update/check', ...updateRoute(() => updater.check()));
app.get('/api/update/status', ...updateRoute(async () => updater.status()));
app.post('/api/update', ...updateRoute(() => updater.start()));

// ---------- GitHub: list repos, clone a repo into a new project, link a project ----------
const SESSIONS_ROOT = path.join(homedir, 'claude sessions');
const ghRun = (args, opts = {}) => new Promise((ok, ko) => execFile(GH || 'gh', args, { maxBuffer: 20 * 1024 * 1024, timeout: 10 * 60 * 1000, ...opts },
  (e, out, err) => (e ? ko(new Error((err || e.message).trim().split('\n').pop() || 'gh a échoué')) : ok(out))));
const REPO_RE = /^(?:https?:\/\/github\.com\/|git@github\.com:)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;
const parseRepo = (s) => { const m = REPO_RE.exec(String(s || '').trim()); return m ? `${m[1]}/${m[2]}` : null; };

// Sessions started in a new folder would get an empty Claude auto-memory; share the home one instead.
function linkClaudeMemory(dir) {
  const enc = dir.replace(/[^a-zA-Z0-9]/g, '-');
  const pdir = path.join(homedir, '.claude', 'projects', enc);
  const home = path.join(homedir, '.claude', 'projects', homedir.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
  if (enc.length > 200 || !fs.existsSync(home)) return;
  fs.mkdirSync(pdir, { recursive: true });
  if (!fs.existsSync(path.join(pdir, 'memory'))) fs.symlinkSync(path.relative(pdir, home), path.join(pdir, 'memory'));
}

function insertProject(dir, name) {
  const count = db.prepare('SELECT COUNT(*) n FROM projects').get().n;
  const id = uid();
  db.prepare('INSERT INTO projects (id, name, path, color, sort, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, name, dir, COLORS[count % COLORS.length], count, now());
  const mem = memoryFile(id);
  if (!fs.existsSync(mem)) fs.writeFileSync(mem, `# Mémoire — ${name}\n\n`);
  broadcast({ type: 'reload' });
  return getProject(id);
}

app.get('/api/github/owners', wrap(async (req, res) => {
  const [me, orgs] = await Promise.all([ghRun(['api', 'user', '--jq', '.login']), ghRun(['api', 'user/orgs', '--jq', '.[].login']).catch(() => '')]);
  res.json([me.trim(), ...orgs.split('\n').filter(Boolean)]);
}));

app.get('/api/github/repos', wrap(async (req, res) => {
  const args = ['repo', 'list'];
  if (req.query.owner && /^[\w.-]+$/.test(req.query.owner)) args.push(String(req.query.owner));
  args.push('--limit', '200', '--json', 'name,nameWithOwner,description,isPrivate,updatedAt,url');
  const repos = JSON.parse(await ghRun(args));
  const cloned = new Set(db.prepare('SELECT path FROM projects').all().map((r) => githubRepo(r.path)).filter(Boolean));
  res.json(repos.map((r) => ({ ...r, cloned: cloned.has(r.nameWithOwner) })));
}));

app.post('/api/projects/clone', wrap(async (req, res) => {
  const repo = parseRepo(req.body.repo);
  if (!repo) throw new Error('repo invalide : utilise owner/nom ou une URL github.com');
  const name = String(req.body.name || '').trim() || repo.split('/')[1];
  let dest = String(req.body.dest || '').trim().replace(/^~(?=\/|$)/, homedir) || path.join(SESSIONS_ROOT, repo.split('/')[1]);
  dest = path.resolve(dest);
  if (fs.existsSync(dest) && fs.readdirSync(dest).length) throw new Error(`le dossier existe déjà et n'est pas vide : ${dest}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await ghRun(['repo', 'clone', repo, dest]);
  dest = fs.realpathSync(dest); // Claude names its folder after the real path (/tmp → /private/tmp)
  linkClaudeMemory(dest);
  res.json(insertProject(dest, name));
}));

// Empty project folder → clone the repo into it. Existing git repo without origin → add it.
app.post('/api/projects/:id/github', wrap(async (req, res) => {
  const p = getProject(req.params.id);
  if (!p) throw new Error('projet introuvable');
  const repo = parseRepo(req.body.repo);
  if (!repo) throw new Error('repo invalide : utilise owner/nom ou une URL github.com');
  if (p.path === homedir) throw new Error("ce projet pointe sur ton dossier perso : donne-lui d'abord son propre dossier");
  const entries = fs.existsSync(p.path) ? fs.readdirSync(p.path).filter((f) => f !== '.DS_Store') : [];
  if (!entries.length) {
    fs.rmSync(path.join(p.path, '.DS_Store'), { force: true });
    await ghRun(['repo', 'clone', repo, p.path]);
  } else if (await git.isRepo(p.path)) {
    if (githubRepo(p.path)) throw new Error(`ce projet est déjà relié à ${githubRepo(p.path)}`);
    await git.git(p.path, 'remote', 'add', 'origin', `https://github.com/${repo}.git`);
  } else {
    throw new Error("le dossier du projet n'est ni vide ni un repo git : impossible d'y cloner sans écraser tes fichiers");
  }
  iconCache.delete(p.id);
  broadcast({ type: 'reload' });
  res.json({ ...getProject(p.id), github: githubRepo(p.path) });
}));

app.post('/api/projects/empty', wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name || /[/\\:]/.test(name)) throw new Error('nom de projet invalide');
  const dir = path.join(SESSIONS_ROOT, name);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`le dossier existe déjà et n'est pas vide : ${dir}`);
  fs.mkdirSync(dir, { recursive: true });
  linkClaudeMemory(fs.realpathSync(dir));
  res.json(insertProject(fs.realpathSync(dir), name));
}));

app.post('/api/projects', wrap(async (req, res) => {
  let p = String(req.body.path || '').trim().replace(/^~(?=\/|$)/, homedir);
  if (!p || !fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new Error('dossier introuvable');
  p = fs.realpathSync(p);
  if (!req.body.force && db.prepare('SELECT 1 FROM projects WHERE path = ?').get(p)) throw new Error('ce dossier a déjà un projet');
  const count = db.prepare('SELECT COUNT(*) n FROM projects').get().n;
  const id = uid();
  db.prepare('INSERT INTO projects (id, name, path, color, sort, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, req.body.name?.trim() || path.basename(p), p, COLORS[count % COLORS.length], count, now());
  const mem = memoryFile(id);
  if (!fs.existsSync(mem)) fs.writeFileSync(mem, `# Mémoire — ${req.body.name?.trim() || path.basename(p)}\n\n`);
  broadcast({ type: 'reload' });
  res.json(getProject(id));
}));

// Sidebar order of projects: body.ids is the full list in display order.
app.post('/api/projects/order', wrap(async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
  const set = db.prepare('UPDATE projects SET sort = ? WHERE id = ?');
  db.exec('BEGIN');
  try { ids.forEach((id, i) => set.run(i, String(id))); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  broadcast({ type: 'reload' });
  res.json({ ok: true });
}));

app.patch('/api/projects/:id', wrap(async (req, res) => {
  const p = getProject(req.params.id);
  if (!p) throw new Error('projet introuvable');
  const run = req.body.run_command === undefined ? p.run_command : String(req.body.run_command).trim() || null;
  // Changing the folder only affects new workspaces; existing ones keep their own cwd (needed to resume).
  let dir = p.path;
  if (req.body.path !== undefined) {
    dir = String(req.body.path).trim().replace(/^~(?=\/|$)/, homedir);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('dossier introuvable');
    dir = fs.realpathSync(dir);
    iconCache.delete(p.id);
  }
  db.prepare('UPDATE projects SET name = ?, color = ?, run_command = ?, path = ? WHERE id = ?').run(req.body.name ?? p.name, req.body.color ?? p.color, run, dir, p.id);
  broadcast({ type: 'reload' });
  res.json(getProject(p.id));
}));

app.delete('/api/projects/:id', wrap(async (req, res) => {
  for (const ws of db.prepare('SELECT id FROM workspaces WHERE project_id = ?').all(req.params.id)) killWorkspace(ws.id);
  db.prepare('DELETE FROM projects WHERE id = ?').run(req.params.id);
  broadcast({ type: 'reload' });
  res.json({ ok: true });
}));

app.get('/api/projects/:id/info', wrap(async (req, res) => {
  const p = getProject(req.params.id);
  if (!p) throw new Error('projet introuvable');
  const repo = await git.isRepo(p.path);
  res.json({ repo, branch: repo ? await git.currentBranch(p.path) : null, branches: repo ? await git.branches(p.path) : [] });
}));

// Project thumbnail like Superset's: the repo's own favicon/logo when it has one.
const ICON_CANDIDATES = ['public/favicon.svg', 'public/favicon.png', 'public/icon.png', 'public/logo.png', 'public/favicon.ico', 'app/icon.png', 'app/icon.svg', 'app/favicon.ico', 'src/app/icon.png', 'src/app/favicon.ico', 'static/favicon.png', 'favicon.ico', 'favicon.png', 'icon.png', 'logo.png', 'assets/icon.png'];
const iconCache = new Map();
function projectIcon(p) {
  if (!iconCache.has(p.id)) iconCache.set(p.id, ICON_CANDIDATES.map((c) => path.join(p.path, c)).find((f) => fs.existsSync(f)) || null);
  return iconCache.get(p.id);
}
function githubRepo(dir) {
  try {
    let gitDir = path.join(dir, '.git');
    if (fs.statSync(gitDir).isFile()) gitDir = path.resolve(dir, fs.readFileSync(gitDir, 'utf8').replace(/^gitdir:\s*/, '').trim(), '..', '..');
    const cfg = fs.readFileSync(path.join(gitDir, 'config'), 'utf8');
    const m = /\[remote "origin"\][^[]*?url\s*=\s*(\S+)/.exec(cfg);
    const gh = m && /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(m[1]);
    return gh ? `${gh[1]}/${gh[2]}` : null;
  } catch {
    return null;
  }
}

app.get('/api/projects/:id/icon', (req, res) => {
  const p = getProject(req.params.id);
  const icon = p && projectIcon(p);
  if (!icon) return res.status(404).end();
  res.set('Cache-Control', 'max-age=3600').sendFile(icon);
});

app.param('id', (req, res, next, id) => (/^[\w-]+$/.test(id) ? next() : res.status(400).json({ error: 'id invalide' })));

app.get('/api/projects/:id/branches', wrap(async (req, res) => {
  const p = getProject(req.params.id);
  if (!p) throw new Error('projet introuvable');
  res.json(await git.branchList(p.path));
}));

// GitHub issues / PRs through the user's own `gh` login.
app.get('/api/projects/:id/github/:kind', wrap(async (req, res) => {
  const p = getProject(req.params.id);
  if (!p) throw new Error('projet introuvable');
  const kind = req.params.kind === 'prs' ? 'pr' : 'issue';
  const fields = kind === 'pr' ? 'number,title,url,headRefName,author,updatedAt' : 'number,title,url,body,author,updatedAt';
  const args = [kind, 'list', '--limit', '50', '--json', fields];
  if (req.query.q) args.push(`--search=${req.query.q}`);
  const out = await new Promise((ok, ko) => execFile(GH || 'gh', args, { cwd: p.path, env: { ...process.env, PATH: process.env.PATH + ':/opt/homebrew/bin' }, maxBuffer: 10 * 1024 * 1024 },
    (e, stdout, stderr) => (e ? ko(new Error(stderr.trim().split('\n')[0] || 'gh a échoué')) : ok(stdout))));
  res.json(JSON.parse(out || '[]'));
}));

app.get('/api/projects/:id/memory', (req, res) => {
  const f = memoryFile(req.params.id);
  res.json({ path: f, content: fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '' });
});

app.put('/api/projects/:id/memory', (req, res) => {
  fs.writeFileSync(memoryFile(req.params.id), String(req.body.content ?? ''));
  res.json({ ok: true });
});

app.get('/api/projects/:id/history', wrap(async (req, res) => {
  const p = getProject(req.params.id);
  if (!p) throw new Error('projet introuvable');
  const known = new Set(db.prepare('SELECT session_id FROM workspaces').all().map((r) => r.session_id));
  const wsDirs = new Set(db.prepare('SELECT cwd FROM workspaces WHERE project_id = ?').all(p.id).map((r) => real(r.cwd)));
  const inProject = (cwd) => cwd === p.path || cwd.startsWith(p.path + '/') || wsDirs.has(real(cwd));
  res.json(listSessions().filter((s) => inProject(s.cwd)).map((s) => ({ ...s, imported: known.has(s.sessionId) })));
}));

// Every Claude Code session on this machine, tagged with the project it belongs to.
app.get('/api/history', (req, res) => {
  const projects = db.prepare('SELECT id, path FROM projects').all();
  const byCwd = new Map(db.prepare('SELECT cwd, project_id FROM workspaces').all().map((r) => [real(r.cwd), r.project_id]));
  const known = new Set(db.prepare('SELECT session_id FROM workspaces').all().map((r) => r.session_id));
  const chats = chatSessions();
  const agentHome = real(path.join(HUB_DIR, 'agent-home')) + '/';
  res.json(listSessions().map((s) => {
    const cwd = real(s.cwd);
    // An agent's chat: opened in that agent's conversation (found by session, or by its folder for the agent only).
    const chat = chats.get(s.sessionId) || (cwd.startsWith(agentHome) ? { agent: cwd.slice(agentHome.length).split('/')[0], conversation: null } : null);
    return {
      ...s,
      projectId: byCwd.get(cwd) ?? projects.find((p) => s.cwd === p.path || s.cwd.startsWith(p.path + '/'))?.id ?? null,
      imported: known.has(s.sessionId),
      agent: chat?.agent ?? null,
      conversation: chat?.conversation ?? null,
    };
  }));
});

// Claude Code session id → the agent conversation it belongs to: the current session, and the older
// ones a context relay replaced (relays.old_session, from_ref "agent:conversation").
function chatSessions() {
  const out = new Map();
  for (const r of db.prepare("SELECT from_ref, old_session FROM relays WHERE kind = 'chat' AND old_session IS NOT NULL").all()) {
    const i = String(r.from_ref).lastIndexOf(':');
    if (i > 0) out.set(r.old_session, { agent: r.from_ref.slice(0, i), conversation: Number(r.from_ref.slice(i + 1)) });
  }
  for (const r of db.prepare('SELECT agent, conversation, session_id FROM agent_convs WHERE session_id IS NOT NULL').all()) {
    out.set(r.session_id, { agent: r.agent, conversation: r.conversation });
  }
  return out;
}

// A past session as a read-only thread (History → conversation view).
app.get('/api/history/:sessionId', (req, res) => {
  const t = readTranscript(req.params.sessionId);
  if (!t) return res.status(404).json({ error: 'conversation introuvable' });
  res.json(t);
});

// Directories with Claude Code history that aren't projects yet.
app.get('/api/discover', (req, res) => {
  const known = new Set(db.prepare('SELECT path FROM projects').all().map((r) => r.path));
  const byCwd = new Map();
  for (const s of listSessions()) {
    if (!fs.existsSync(s.cwd) || real(s.cwd).startsWith(real(WORKTREES_DIR) + '/')) continue;
    const e = byCwd.get(s.cwd) || { path: s.cwd, sessions: 0, updatedAt: 0 };
    e.sessions++;
    e.updatedAt = Math.max(e.updatedAt, s.updatedAt);
    byCwd.set(s.cwd, e);
  }
  res.json([...byCwd.values()].filter((e) => !known.has(e.path)).sort((a, b) => b.updatedAt - a.updatedAt));
});

app.post('/api/pick-folder', (req, res) => {
  execFile('osascript', ['-e', 'POSIX path of (choose folder with prompt "Choisir un projet")'], (err, out) => {
    res.json({ path: err ? null : out.trim().replace(/\/$/, '') });
  });
});

app.post('/api/workspaces', wrap(async (req, res) => {
  const p = req.body.projectId ? getProject(req.body.projectId) : null;
  if (req.body.projectId && !p) throw new Error('projet introuvable');
  const prompt = req.body.prompt?.trim() || '';
  // Like Superset: a workspace is named after its task, the main checkout is just "local".
  const name = String(req.body.name || '').trim() || prompt.replace(/\s+/g, ' ').slice(0, 80) || (req.body.worktree ? 'nouvel espace' : p ? 'local' : 'session');
  const id = uid();
  let cwd = p?.path ?? homedir, branch = null, base = null, isWorktree = 0;
  if (!p && req.body.cwd) {
    cwd = String(req.body.cwd).replace(/^~(?=\/|$)/, homedir);
    if (!fs.existsSync(cwd)) throw new Error('dossier introuvable');
  }
  if (req.body.worktree && p) {
    if (!(await git.isRepo(p.path))) throw new Error("le projet n'est pas un repo git");
    base = req.body.baseBranch || (await git.currentBranch(p.path));
    if (req.body.prBranch) {
      const head = String(req.body.prBranch).replace(/[^\w./-]/g, '');
      await git.git(p.path, 'fetch', 'origin', head);
      base = `origin/${head}`;
    }
    const existing = new Set(await git.branches(p.path));
    const wanted = slug(req.body.branch || name.split(' ').slice(0, 6).join(' '));
    branch = wanted;
    for (let i = 2; existing.has(branch); i++) branch = `${wanted}-${i}`;
    cwd = path.join(WORKTREES_DIR, slug(p.name), branch);
    await git.addWorktree(p.path, cwd, branch, base);
    isWorktree = 1;
  } else {
    branch = await git.currentBranch(cwd);
  }
  if (req.body.forkFrom) {
    const src = getWorkspace(req.body.forkFrom);
    if (!src?.has_conversation) throw new Error('rien à forker : la session n\'a pas encore de conversation');
    req.body.resumeSessionId = src.session_id;
  }
  const sessionId = req.body.resumeSessionId || crypto.randomUUID();
  if (req.body.resumeSessionId) {
    const s = listSessions().find((x) => x.sessionId === req.body.resumeSessionId);
    if (s?.cwd && fs.existsSync(s.cwd)) cwd = s.cwd; // resume needs the original cwd
  }
  db.prepare(`INSERT INTO workspaces (id, project_id, name, cwd, branch, base_branch, is_worktree, session_id, has_conversation, initial_prompt, status, status_since, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?)`)
    .run(id, p?.id ?? null, name, cwd, branch, base, isWorktree, sessionId, req.body.resumeSessionId ? 1 : 0, prompt || null, now(), now(), now());
  const MODELS = ['fable', 'opus', 'sonnet', 'haiku'];
  const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  const MODES = ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'plan'];
  if (req.body.agent && getAgent(req.body.agent)) db.prepare('UPDATE workspaces SET agent = ? WHERE id = ?').run(req.body.agent, id);
  // Sessions launched by a chat agent report back to it when they finish.
  const owner = req.body.ownerAgent || req.get('X-Supersept-Agent');
  if (owner && getAgent(owner)) {
    const conv = req.get('X-Supersept-Conv');
    db.prepare('UPDATE workspaces SET owner_agent = ?, owner_conv = ? WHERE id = ?').run(owner, conv && /^\d+$/.test(conv) ? Number(conv) : null, id);
  }
  db.prepare('UPDATE workspaces SET model = ?, effort = ?, permission_mode = ? WHERE id = ?').run(
    MODELS.includes(req.body.model) ? req.body.model : null,
    EFFORTS.includes(req.body.effort) ? req.body.effort : null,
    MODES.includes(req.body.permissionMode) ? req.body.permissionMode : null,
    id,
  );
  logEvent(id, 'created', name);
  if (req.body.forkFrom) forkPending.add(id);
  if (req.body.start !== false) startAgent(id);
  refreshStats(id);
  res.json(decorate(getWorkspace(id)));
}));

app.patch('/api/workspaces/:id', wrap(async (req, res) => {
  const ws = getWorkspace(req.query.follow === '1' ? resolveWorkspaceId(req.params.id) : req.params.id);
  if (!ws) throw new Error('workspace introuvable');
  const status = req.body.status && ['idle', 'review', 'done'].includes(req.body.status) ? req.body.status : null;
  const base = typeof req.body.base_branch === 'string' && /^[\w./-]+$/.test(req.body.base_branch) ? req.body.base_branch : ws.base_branch;
  // Moving between projects (null = "Sessions"). Only grouping and memory change; the folder stays.
  let projectId = ws.project_id;
  if (req.body.project_id !== undefined) {
    if (req.body.project_id !== null && !getProject(req.body.project_id)) throw new Error('projet introuvable');
    projectId = req.body.project_id;
  }
  db.prepare('UPDATE workspaces SET name = ?, archived = ?, base_branch = ?, project_id = ?, updated_at = ? WHERE id = ?')
    .run(req.body.name ?? ws.name, req.body.archived === undefined ? ws.archived : req.body.archived ? 1 : 0, base, projectId, now(), ws.id);
  if (projectId !== ws.project_id) logEvent(ws.id, 'moved', getProject(projectId)?.name ?? 'Sessions');
  if (base !== ws.base_branch) refreshStats(ws.id);
  if (req.body.archived) archiveWorkspace(ws.id);
  if (status) setStatus(ws.id, status);
  else pushWorkspace(ws.id);
  res.json(decorate(getWorkspace(ws.id)));
}));

// Archiving only hides the session and stops its processes: folder, branch and conversation stay (it can be unarchived).
function archiveWorkspace(id) {
  db.prepare('UPDATE workspaces SET archived = 1, autostart = 0, updated_at = ? WHERE id = ?').run(now(), id);
  killWorkspace(id);
}

app.delete('/api/workspaces/:id', wrap(async (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws) throw new Error('workspace introuvable');
  killWorkspace(ws.id);
  if (ws.is_worktree && req.query.removeWorktree === '1') await git.removeWorktree(ws.cwd);
  db.prepare('DELETE FROM workspaces WHERE id = ?').run(ws.id);
  fs.rmSync(path.join(HOOKS_DIR, `${ws.id}.json`), { force: true });
  statsCache.delete(ws.id);
  broadcast({ type: 'reload' });
  res.json({ ok: true });
}));

app.post('/api/workspaces/:id/restart', wrap(async (req, res) => {
  startAgent(req.params.id);
  res.json({ ok: true });
}));

app.post('/api/workspaces/:id/run', wrap(async (req, res) => {
  startRun(req.params.id);
  res.json({ ok: true });
}));

app.delete('/api/workspaces/:id/run', wrap(async (req, res) => {
  const s = sessions.get(`${req.params.id}:run`);
  if (s?.alive) req.query.force === '1' ? s.proc.kill('SIGKILL') : s.kill();
  setTimeout(() => pushWorkspace(req.params.id), 200);
  res.json({ ok: true });
}));

// PR for the workspace branch, through the user's gh login.
app.get('/api/workspaces/:id/pr', wrap(async (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws?.branch) return res.json(null);
  const fields = 'number,title,url,state,isDraft,reviewDecision,statusCheckRollup,comments,reviews,headRefName,baseRefName';
  execFile(GH || 'gh', ['pr', 'view', ws.branch, '--json', fields], { cwd: ws.cwd, maxBuffer: 10 * 1024 * 1024 }, (e, out) => {
    if (e) return res.json(null);
    try { res.json(JSON.parse(out)); } catch { res.json(null); }
  });
}));

app.post('/api/workspaces/:id/stop', wrap(async (req, res) => {
  sessions.get(`${req.params.id}:agent`)?.kill();
  res.json({ ok: true });
}));

app.get('/api/workspaces/:id/diff', wrap(async (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws) throw new Error('workspace introuvable');
  refreshStats(ws.id);
  res.json(await git.diff(ws));
}));

app.get('/api/workspaces/:id/changes', wrap(async (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws) throw new Error('workspace introuvable');
  res.json({ base: ws.base_branch || (await git.currentBranch(ws.cwd)), files: await git.changedFiles(ws), commits: await git.commits(ws) });
}));

app.get('/api/workspaces/:id/commit/:sha', wrap(async (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws) throw new Error('workspace introuvable');
  res.json({ patch: await git.showCommit(ws, req.params.sha) });
}));

app.get('/api/workspaces/:id/files', wrap(async (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws) throw new Error('workspace introuvable');
  res.json(await git.listFiles(ws.cwd));
}));

app.get('/api/workspaces/:id/file', wrap(async (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws) throw new Error('workspace introuvable');
  const root = real(ws.cwd);
  const file = real(path.resolve(root, String(req.query.path || '')));
  if (!file.startsWith(root + '/')) throw new Error('chemin hors du workspace');
  const st = fs.statSync(file);
  if (st.size > 1_000_000) return res.json({ binary: true, size: st.size });
  const buf = fs.readFileSync(file);
  res.json(buf.includes(0) ? { binary: true, size: st.size } : { content: buf.toString() });
}));

app.get('/api/agents', (req, res) => res.json(listAgents()));

const convNum = (v) => (v !== undefined && v !== null && v !== '' && Number.isInteger(Number(v)) ? Number(v) : null);
app.get('/api/agents/:slug/chat', (req, res) => {
  const conv = convNum(req.query.conversation);
  res.json({ messages: chatHistory(req.params.slug, conv), busy: isBusy(req.params.slug, conv), since: busySince(req.params.slug, conv), now: Date.now() });
});
app.get('/api/agents/:slug/conversations', (req, res) => res.json(conversations(req.params.slug)));
app.post('/api/agents/:slug/conversations', (req, res) => res.json({ conversation: newConversation(req.params.slug) }));
app.get('/api/agents/:slug/conversations/:n/missions', (req, res) => res.json({ now: Date.now(), missions: missions(req.params.slug, Number(req.params.n)) }));
app.patch('/api/agents/:slug/conversations/:n', wrap(async (req, res) => {
  updateConversation(req.params.slug, Number(req.params.n), req.body);
  res.json({ ok: true });
}));
// Images, Markdown, CSV/TSV files and zip archives attached in the chat: only files saved by /api/attachments.
// A CSV brings its analysis (rows, columns, separator, encoding, UTF-8 copy) made at upload.
const attachmentList = (list) => (Array.isArray(list) ? list : []).slice(0, 8).map((a) => {
  const file = path.resolve(String(a.path || ''));
  if (!file.startsWith(path.join(HUB_DIR, 'attachments') + path.sep) || !fs.existsSync(file)) throw new Error('pièce jointe introuvable');
  const csv = readCsvMeta(file);
  return csv ? { path: file, name: path.basename(file), csv } : { path: file, name: path.basename(file) };
});
app.post('/api/agents/:slug/chat', wrap(async (req, res) => {
  const images = attachmentList(req.body.images);
  const text = String(req.body.text || '').trim() || (images.length ? (images.every((i) => /\.zip$/i.test(i.name)) ? 'Regarde cette archive.' : images.every((i) => /\.(md|markdown|zip|csv|tsv)$/i.test(i.name)) ? 'Lis ce fichier.' : 'Regarde cette image.') : '');
  if (!text) throw new Error('message vide');
  const from = req.get('X-Supersept-Agent') || null;
  const sender = from && getAgent(from) ? from : null;
  const conversation = sender ? null : convNum(req.body.conversation);
  const conv = sendToAgent(req.params.slug, text, { from: sender, fromConv: sender ? convNum(req.get('X-Supersept-Conv')) : null, conversation, images, replyTo: Number(req.body.replyTo) || null });
  res.json({ ok: true, conversation: conv });
}));
// Scheduled tasks (Tâches tab, `agentik create-task / list-tasks / …`): the calling agent comes from the CLI headers.
const callerOf = (req) => { const by = req.get('X-Supersept-Agent') || null; return { by: by && getAgent(by) ? by : null, conv: convNum(req.get('X-Supersept-Conv')) }; };
app.get('/api/schedules', (req, res) => res.json(listSchedules({ agent: req.query.agent || null, all: req.query.all === '1' }, callerOf(req))));
app.post('/api/schedules', wrap(async (req, res) => {
  const { agent, prompt, cron, every, until, conversation } = req.body || {};
  res.json(createSchedule({ agent, prompt, cron, every, until, conversation: convNum(conversation) }, callerOf(req)));
}));
// Tasks page: every task with its raw dates. PATCH: { active } pauses/resumes, other fields edit the task.
app.get('/api/schedules/all', (req, res) => res.json(db.prepare('SELECT * FROM schedules ORDER BY active DESC, next_run, created_at').all().map(forUi)));
app.patch('/api/schedules/:id', wrap(async (req, res) => {
  const { active, prompt, cron, every, until } = req.body || {};
  if ([prompt, cron, every, until].some((v) => v !== undefined)) updateSchedule(req.params.id, { prompt, cron, every, until }, callerOf(req));
  if (active !== undefined) setActive(req.params.id, !!active, callerOf(req));
  res.json(forUi(db.prepare('SELECT * FROM schedules WHERE id = ?').get(req.params.id)));
}));
app.post('/api/schedules/:id/run', wrap(async (req, res) => res.json(runNow(req.params.id, callerOf(req)))));
app.delete('/api/schedules/:id', wrap(async (req, res) => res.json(deleteSchedule(req.params.id, callerOf(req)))));
app.post('/api/agents/:slug/chat/stop', (req, res) => { stopTurn(req.params.slug, convNum(req.body?.conversation)); res.json({ ok: true }); });
app.post('/api/agents/:slug/chat/reset', (req, res) => res.json({ conversation: resetChat(req.params.slug) }));

// Type a message into a session's Claude (used by chat agents to answer or follow up).
// Typed like a keyboard (server/typing.js), never pasted: a simulated paste makes Claude Code look at the
// clipboard, which the company's security tools report. One line (line breaks become spaces), then Enter
// separately once the text is in: sent in the same burst, the Enter would not submit.
// Claude Code refuses to send invisible characters (French non-breaking spaces before « : », zero-width
// chars…) and asks to "review and press Enter": cleanTyped normalises them, and we confirm if it still asks.
// Typed while Claude is still starting, a message is lost: those wait until the session is up.
const booting = new Map(); // workspace id → fallback timer, while its Claude is starting
const inbox = new Map(); // workspace id → messages waiting for the session to be up
const BOOT_TIMEOUT = 20000;

function deliver(s, text) {
  typeText(s, cleanTyped(text), () => setTimeout(() => {
    if (!s.alive) return;
    const mark = s.buffer.length;
    s.write('\r');
    setTimeout(() => {
      if (s.alive && /press\s*Enter\s*to\s*send/i.test(s.buffer.slice(mark).replace(/\x1b\[[0-9;?<>]*[a-zA-Z]/g, ''))) s.write('\r');
    }, 1200);
  }, 400));
}

// The session is up (SessionStart, first prompt taken, or timeout): hand it what was waiting, one by one.
function ready(wsId) {
  if (!booting.has(wsId) || trustAsks.has(`${wsId}:agent`)) return;
  clearTimeout(booting.get(wsId));
  booting.delete(wsId);
  const s = sessions.get(`${wsId}:agent`);
  const queued = inbox.get(wsId) || [];
  if (!s?.alive || !queued.length) return;
  inbox.delete(wsId);
  queued.forEach((t, i) => setTimeout(() => (s.alive ? deliver(s, t) : typeInto(wsId, t)), i * 3000));
}

const typedPrompts = promptTracker(); // prompts typed by Agentik, until their UserPromptSubmit

function typeInto(wsId, text, { logged = false } = {}) {
  let s = sessions.get(`${wsId}:agent`);
  const fresh = !s?.alive;
  // Long messages: Claude reads them from a file, with their formatting (the PTY flattens line breaks).
  if (text.length > MESSAGE_INLINE_MAX) {
    const file = promptFile(`${wsId}-${Date.now()}`, text);
    text = `${text.slice(0, 300).replace(/\s+/g, ' ').trim()}… [Message long : lis le fichier ${file} en entier avec Read avant d'agir, il contient toutes les consignes.]`;
  }
  typedPrompts.typed(wsId, text, { logged });
  if (fresh) s = startAgent(wsId);
  if (booting.has(wsId) || trustAsks.has(`${wsId}:agent`)) {
    inbox.set(wsId, [...(inbox.get(wsId) || []), text]);
  } else setTimeout(() => deliver(s, text), 50);
  return fresh;
}

// Old ids keep working after a relay: messages go to the session that took over.
app.post('/api/workspaces/:id/send', wrap(async (req, res) => {
  const ws = getWorkspace(resolveWorkspaceId(req.params.id));
  if (!ws) throw new Error('session introuvable');
  const text = String(req.body.text || '').trim();
  if (!text) throw new Error('message vide');
  // The last sender hears back from the session, even if it did not launch it; the app or the user's own CLI
  // (no agent header) clears it.
  const caller = req.get('X-Supersept-Agent');
  const sender = caller && getAgent(caller) ? caller : null;
  db.prepare('UPDATE workspaces SET sender_agent = ?, sender_conv = ? WHERE id = ?').run(sender, sender ? convNum(req.get('X-Supersept-Conv')) : null, ws.id);
  const r = relaying.get(ws.id);
  if (r) {
    // Mid-relay: the old session is writing its handoff, the message goes to the new one.
    r.pending.push(text);
    logEvent(ws.id, 'prompt', text);
    return res.json({ ok: true, relais: 'en cours : le message sera remis à la nouvelle session' });
  }
  // Logged here in full (a long message reaches Claude as a pointer to a file): its UserPromptSubmit is not.
  const fresh = typeInto(ws.id, text, { logged: true });
  logEvent(ws.id, 'prompt', text);
  res.json({ ok: true, demarree: fresh, ...(ws.id !== req.params.id ? { relayee_vers: ws.id } : {}) });
}));

// The user answers Claude's "Do you trust this folder?" from the app: trust (Claude goes on) or refuse (Claude stops).
app.post('/api/workspaces/:id/trust', wrap(async (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws) throw new Error('session introuvable');
  const pane = String(req.body.pane || 'agent');
  const key = `${ws.id}:${pane}`;
  const s = sessions.get(key);
  if (!trustAsks.has(key) || !s?.alive) throw new Error("Claude ne demande plus de confiance pour ce dossier");
  if (req.body.accept) {
    acceptTrust(s);
    logEvent(ws.id, 'trust', `Dossier ${ws.cwd.replace(homedir, '~')} accepté depuis l'app`);
    trustAnswered(key);
  } else {
    logEvent(ws.id, 'trust', `Dossier ${ws.cwd.replace(homedir, '~')} refusé : Claude arrêté`);
    s.kill();
  }
  res.json({ ok: true });
}));

// Requests from a chat agent (the CLI sets X-Supersept-Agent) may edit or delete agents only when it is
// the team lead and the "L'agent chef peut gérer les agents" setting is on. The app itself is not limited.
function checkAgentAdmin(req, target) {
  const caller = req.get('X-Supersept-Agent');
  if (!caller) return;
  if (!getAgent(caller)?.manager) throw new Error("seul l'agent chef peut modifier ou supprimer des agents");
  if (!onboarding.leadSettings().manageAgents) throw new Error("la gestion des agents par l'agent chef est désactivée dans les Réglages");
  if (!getAgent(target)) throw new Error(`agent « ${target} » introuvable`);
}

app.put('/api/agents/:slug', wrap(async (req, res) => {
  const slug = req.body.slug ? slugify(req.body.slug) : req.params.slug;
  if (!isSlug(req.params.slug) && req.params.slug !== 'new') throw new Error('agent invalide');
  if (req.params.slug !== 'new') checkAgentAdmin(req, req.params.slug);
  if (slug !== req.params.slug && getAgent(slug)) throw new Error(`un agent « ${slug} » existe déjà`);
  const a = saveAgentAs(req.params.slug, slug, req.body);
  broadcast({ type: 'reload' });
  res.json(a);
}));

app.get('/api/onboarding', (req, res) => res.json(onboarding.status()));
app.get('/api/appearance', (req, res) => res.json(appearance()));
app.put('/api/appearance', wrap(async (req, res) => {
  const s = setAppearance(req.body || {});
  broadcast({ type: 'appearance', ...s });
  res.json(s);
}));
app.get('/api/lead-settings', (req, res) => res.json(onboarding.leadSettings()));
app.put('/api/lead-settings', wrap(async (req, res) => res.json(onboarding.setLeadSettings(req.body || {}))));
app.post('/api/onboarding', wrap(async (req, res) => {
  const a = onboard(req.body || {});
  broadcast({ type: 'reload' });
  res.json(a);
}));

// Cloudflare MCP Portal (user-scope server "cloudflare" in ~/.claude.json), from the onboarding or the settings.
app.get('/api/integrations/cloudflare', (req, res) => res.json(integrations.status()));
app.put('/api/integrations/cloudflare', wrap(async (req, res) => res.json(integrations.save(req.body || {}))));
app.delete('/api/integrations/cloudflare', wrap(async (req, res) => res.json(integrations.disconnect())));
app.post('/api/integrations/cloudflare/test', wrap(async (req, res) => res.json(await integrations.test(req.body || {}))));

app.delete('/api/agents/:slug', wrap(async (req, res) => {
  checkAgentAdmin(req, req.params.slug);
  if (req.get('X-Supersept-Agent') && getAgent(req.params.slug)?.manager) throw new Error("l'agent chef ne peut pas être supprimé");
  deleteAgent(req.params.slug);
  broadcast({ type: 'reload' });
  res.json({ ok: true });
}));

app.post('/api/workspaces/:id/agent-tabs', wrap(async (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws) throw new Error('workspace introuvable');
  if (!getAgent(req.body.agent)) throw new Error('agent introuvable');
  const id = uid();
  db.prepare('INSERT INTO agent_tabs (id, workspace_id, agent, session_id, created_at) VALUES (?, ?, ?, ?, ?)').run(id, ws.id, req.body.agent, crypto.randomUUID(), now());
  res.json({ id, pane: `ag-${id}` });
}));

app.get('/api/workspaces/:id/agent-tabs', (req, res) => {
  res.json(db.prepare('SELECT id, agent FROM agent_tabs WHERE workspace_id = ?').all(req.params.id));
});

app.delete('/api/workspaces/:id/agent-tabs/:tab', wrap(async (req, res) => {
  sessions.get(`${req.params.id}:ag-${req.params.tab}`)?.kill();
  sessions.delete(`${req.params.id}:ag-${req.params.tab}`);
  db.prepare('DELETE FROM agent_tabs WHERE id = ? AND workspace_id = ?').run(req.params.tab, req.params.id);
  res.json({ ok: true });
}));

app.get('/api/prompts', (req, res) => {
  const rows = db.prepare("SELECT text, MAX(at) AS at FROM events WHERE kind = 'prompt' AND text <> '' GROUP BY text ORDER BY at DESC LIMIT 100").all();
  res.json(rows);
});

// Attachments are saved on disk and handed to Claude as paths it reads (an @file would paste images in base64).
// CSV/TSV files may weigh up to CSV_MAX (50 Mo), everything else 10 Mo.
const ATTACH_MAX = 10 * 1024 * 1024;
const rawAttachment = express.raw({ type: '*/*', limit: CSV_MAX });
app.post('/api/attachments', (req, res, next) => {
  const name = path.basename(String(req.query.name || 'fichier'));
  const max = isCsvName(name) ? CSV_MAX : ATTACH_MAX;
  if (Number(req.get('content-length')) > max) return res.status(413).json({ error: `${name} dépasse ${max / 1024 / 1024} Mo` });
  rawAttachment(req, res, (err) => {
    if (err) return res.status(err.status || 400).json({ error: err.type === 'entity.too.large' ? `${name} dépasse ${max / 1024 / 1024} Mo` : "l'envoi du fichier a échoué" });
    if (!Buffer.isBuffer(req.body) || req.body.length > max) return res.status(413).json({ error: `${name} dépasse ${max / 1024 / 1024} Mo` });
    next();
  });
}, (req, res) => {
  const name = path.basename(String(req.query.name || 'fichier')).replace(/[^\w.-]/g, '_').replace(/^\.+/, '') || 'fichier';
  const dir = path.join(HUB_DIR, 'attachments', uid());
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, req.body);
  let csv;
  if (isCsvName(name)) { try { csv = publicMeta(saveCsvMeta(file, req.body)); } catch (e) { console.error('csv', e.message); } }
  res.json(csv ? { path: file, name, size: req.body.length, csv } : { path: file, name, size: req.body.length });
});

app.get('/api/attachments/:id/:name', (req, res) => {
  const dir = path.join(HUB_DIR, 'attachments');
  const file = path.resolve(dir, path.basename(req.params.id), path.basename(req.params.name));
  if (!file.startsWith(dir + path.sep) || !fs.existsSync(file)) return res.status(404).end();
  // Shown through <img> only; opened on its own, an SVG still cannot run scripts or load anything.
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (/\.svg$/i.test(file)) res.type('image/svg+xml');
  // Markdown is shown as plain text, never rendered or downloaded under a guessed type.
  else if (/\.(md|markdown)$/i.test(file)) res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  // CSV/TSV too, in the encoding found at upload (Excel FR writes windows-1252).
  else if (isCsvName(file)) { const m = readCsvMeta(file); res.setHeader('Content-Type', `text/plain; charset=${m?.encoding || 'utf-8'}`); }
  // A zip archive is only ever downloaded, never opened by the browser.
  else if (/\.zip$/i.test(file)) { res.setHeader('Content-Type', 'application/zip'); res.attachment(path.basename(file)); }
  // HUB_DIR sits in ~/.claude-hub: send refuses any path with a dot segment unless told otherwise.
  res.sendFile(file, { dotfiles: 'allow' });
});

app.get('/api/workspaces/:id/events', (req, res) => {
  const id = req.query.follow === '1' ? resolveWorkspaceId(req.params.id) : req.params.id;
  res.json(db.prepare('SELECT * FROM events WHERE workspace_id = ? ORDER BY at DESC LIMIT 100').all(id));
});

// One session, following relays when ?follow=1 (agents keep the id they were given).
app.get('/api/workspaces/:id', wrap(async (req, res) => {
  const ws = getWorkspace(req.query.follow === '1' ? resolveWorkspaceId(req.params.id) : req.params.id);
  if (!ws) throw new Error('session introuvable');
  res.json(decorate(ws));
}));

app.post('/api/workspaces/:id/relay', wrap(async (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws) throw new Error('session introuvable');
  if (!beginRelay(ws.id, { reason: 'manuel', force: true })) throw new Error('relais impossible : session arrêtée, archivée ou déjà relayée');
  res.json({ ok: true });
}));

// Token usage read from the transcripts, priced at the public API rates (see usage.js).
// Tokens of today and yesterday (sidebar ring); the scan is incremental and shared with the Usage page.
app.get('/api/usage/today', wrap(async (req, res) => res.json(todayFromDaily((await usage.report({ range: 2 })).daily))));
app.get('/api/usage', wrap(async (req, res) => {
  const range = ['7', '30', '90'].includes(req.query.range) ? Number(req.query.range) : 'all';
  res.json(await usage.report({ range, refresh: req.query.refresh === '1' }));
}));
app.get('/api/sessions-settings', (req, res) => res.json(guard.config()));
app.put('/api/sessions-settings', wrap(async (req, res) => res.json(guard.setConfig(req.body || {}))));
app.get('/api/relay', (req, res) => res.json({ ...relay.config(), learned: relay.learnedWindows() }));
app.put('/api/relay', wrap(async (req, res) => res.json({ ...relay.setConfig(req.body || {}), learned: relay.learnedWindows() })));

const OPENERS = {
  vscode: ['open', ['-a', 'Visual Studio Code']],
  cursor: ['open', ['-a', 'Cursor']],
  finder: ['open', []],
  terminal: ['open', ['-a', 'Terminal']],
  iterm: ['open', ['-a', 'iTerm']],
};
app.post('/api/projects/:id/open', wrap(async (req, res) => {
  const p = getProject(req.params.id);
  const o = OPENERS[req.body.app];
  if (!p || !o) throw new Error('cible inconnue');
  await new Promise((ok, ko) => execFile(o[0], [...o[1], p.path], (e) => (e ? ko(new Error(`impossible d'ouvrir avec ${req.body.app}`)) : ok())));
  res.json({ ok: true });
}));

app.post('/api/workspaces/:id/open', wrap(async (req, res) => {
  const ws = getWorkspace(req.params.id);
  const o = OPENERS[req.body.app];
  if (!ws || !o) throw new Error('cible inconnue');
  await new Promise((ok, ko) => execFile(o[0], [...o[1], ws.cwd], (e) => (e ? ko(new Error(`impossible d'ouvrir avec ${req.body.app}`)) : ok())));
  res.json({ ok: true });
}));

// Tell the chat agent that launched a session, and the one that sent it the last message, what happened,
// so they can follow up on their own.
function reportToOwner(wsId, what, text, { label = 'Son dernier message' } = {}) {
  const ws = getWorkspace(wsId);
  if (!ws || ws.successor || relaying.has(wsId)) return;
  const t = text ? String(text) : '';
  // "RAS": nothing to report.
  if (isRAS(t)) return;
  const cut = t.length > 1500 ? `… (tronqué : agentik session ${ws.id} pour le texte complet)` : '';
  const msg = `[Supersept] La session « ${ws.name} » (id ${ws.id}) ${what}.${t ? ` ${label} : ${t.slice(0, 1500)}${cut}` : ''}`;
  for (const to of reportTargets(ws, getAgent)) {
    try { sendToAgent(to.agent, msg, { internal: true, conversation: to.conv }); } catch {}
  }
}

// ---------- automatic relay (context full) ----------
const relaying = new Map(); // workspace id → { phase, timer, pending, tokens, window, reason, transcript }
const compactPending = new Set();
const HANDOFF_TIMEOUT = Number(process.env.SUPERSEPT_HANDOFF_TIMEOUT_MS) || 4 * 60 * 1000;

function measureWorkspace(id, transcript) {
  const ws = getWorkspace(id);
  const u = relay.transcriptLoad(transcript || transcriptPath(ws.cwd, ws.session_id));
  const m = u?.tokens ? relay.measure({ tokens: u.tokens, model: u.model, requested: ws.model }) : null;
  if (m) db.prepare('UPDATE workspaces SET context_tokens = ?, context_window = ? WHERE id = ?').run(m.tokens, m.window, id);
  return m;
}

const mb = (bytes) => (bytes / 1048576).toFixed(1).replace('.', ',');
const stopsOf = (id) => db.prepare("SELECT COUNT(*) AS n FROM events WHERE workspace_id = ? AND kind = 'stop'").get(id).n;

// Is the context too heavy to go on? Tokens past the relay threshold, or too many images: each screenshot stays
// in the context as base64, and past ~32 MB the API answers "400 Input is too long" whatever the token count.
// A session that just took over is spared the token threshold on its first turn (the handoff alone may be above
// a low one), up to the hard limit.
function overload(ws, transcript, { firstTurn = false } = {}) {
  if (!relay.config().enabled) return null;
  const l = relay.transcriptLoad(transcript || transcriptPath(ws.cwd, ws.session_id));
  if (!l) return null;
  if (l.imageBytes >= relay.imageBudget()) return { reason: 'images', text: `${l.images} images, ${mb(l.imageBytes)} Mo` };
  const m = l.tokens ? relay.measure({ tokens: l.tokens, model: l.model, requested: ws.model }) : null;
  if (!m?.over || (firstTurn && m.tokens < m.window * 0.9)) return null;
  return { reason: 'seuil', text: `${m.tokens} / ${m.window} tokens` };
}
const wrappingUp = new Set(); // sessions told to end their turn (logged once per turn)

// Step 1: at the end of a turn, ask the old session for a handoff summary (its next Stop carries it).
function beginRelay(id, { reason, force = false } = {}) {
  const ws = getWorkspace(id);
  if (!ws || ws.archived || ws.successor || relaying.has(id) || !sessions.get(`${id}:agent`)?.alive) return false;
  if (!force && !relay.config().enabled) return false;
  compactPending.delete(id);
  const r = { phase: 'asking', pending: [], reason, tokens: ws.context_tokens, window: ws.context_window, transcript: transcriptPath(ws.cwd, ws.session_id) };
  r.timer = setTimeout(() => finishRelay(id, null, 'transcript'), HANDOFF_TIMEOUT);
  relaying.set(id, r);
  logEvent(id, 'relay', `Contexte plein (${ws.context_tokens ?? '?'} / ${ws.context_window ?? '?'} tokens, ${reason}) : demande du résumé de passation`);
  setStatus(id, 'working', 'Relais : écrit son résumé de passation');
  typeInto(id, relay.HANDOFF_REQUEST);
  return true;
}

// The relay chain of a session, oldest first.
function chainOf(ws) {
  const chain = [ws];
  while (chain.length < 50 && chain[0].predecessor) {
    const p = getWorkspace(chain[0].predecessor);
    if (!p) break;
    chain.unshift(p);
  }
  return chain;
}

// Everything the user and agents sent along the chain, word for word: a handoff summary tends to drop the
// instructions given along the way. Messages sent before 2026-11 were logged twice (send + UserPromptSubmit): keep one.
function instructionsOf(ws) {
  const out = [];
  for (const w of chainOf(ws)) {
    for (const e of db.prepare("SELECT text, at FROM events WHERE workspace_id = ? AND kind = 'prompt' ORDER BY at").all(w.id)) {
      const t = String(e.text || '').trim();
      if (!t || /^\[Supersept\]|^<task-notification>|\[Message long : lis le fichier|Ce message est long : il est en entier dans/.test(t)) continue;
      const key = t.replace(/\s+/g, ' ').slice(0, 200);
      if (w.initial_prompt && w.initial_prompt.replace(/\s+/g, ' ').startsWith(key)) continue;
      const dup = out.find((o) => o.key === key && Math.abs(o.at - e.at) < 60000);
      if (dup) { if (t.length > dup.text.length) dup.text = t; continue; }
      out.push({ key, at: e.at, text: t });
    }
  }
  return out;
}

// Without an answer from the session: mission + its last messages, straight from the transcript.
function transcriptHandoff(ws, transcript) {
  const last = recentAssistantTexts(transcript, 3);
  return [
    '## Mission', chainOf(ws)[0].initial_prompt || relay.stripIntro(ws.initial_prompt) || firstPrompt(transcript) || '(inconnue)', '',
    '## Derniers messages de la session précédente', ...(last.length ? last.map((t) => `> ${t.slice(0, 3000).replace(/\n/g, '\n> ')}`) : ['(aucun)']), '',
    '## Repères', `- Dossier : ${ws.cwd}`, ws.branch ? `- Branche : ${ws.branch}${ws.base_branch ? ` (base ${ws.base_branch})` : ''}` : null,
  ].filter((l) => l !== null).join('\n');
}

// Step 2: new session in the same folder/branch/agent, started from the summary; the old one is archived.
function finishRelay(id, summary, source) {
  const r = relaying.get(id);
  const ws = getWorkspace(id);
  if (!r || r.phase !== 'asking' || !ws) return;
  r.phase = 'creating';
  clearTimeout(r.timer);
  // A too short answer is not a handoff (e.g. the session refused or got cut).
  if (!summary || summary.trim().length < 80) { summary = transcriptHandoff(ws, r.transcript); source = 'transcript'; }
  r.pending.push(...(inbox.get(id) || []));
  inbox.delete(id);
  const root = chainOf(ws)[0];
  const asked = instructionsOf(ws).filter((a) => !r.pending.includes(a.text));
  // Long: startAgent hands it over as a file to read.
  const intro = [
    relay.handoffIntro(summary, `la session « ${ws.name} »`, source === 'session'),
    `\n\nTranscript complet de la session précédente, si un détail manque : ${r.transcript}`,
    // The transcript handoff already starts with the mission.
    source === 'session' || asked.length ? `\n\n## Mission d'origine et consignes reçues depuis (texte intégral, toujours valables sauf si une consigne plus récente dit le contraire)` : '',
    source === 'session' ? `\n\n### Mission d'origine\n${root.initial_prompt || '(voir le résumé)'}` : '',
    ...asked.map((a, i) => `\n\n### Consigne ${i + 1} (${new Date(a.at).toLocaleString('fr-FR')})\n${a.text}`),
    r.pending.length ? `\n\n## Messages reçus pendant le relais, à traiter\n${r.pending.map((t) => `- ${t}`).join('\n')}` : '',
  ].join('');
  const newId = uid();
  const sessionId = crypto.randomUUID();
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO workspaces (id, project_id, name, cwd, branch, base_branch, is_worktree, session_id, has_conversation, initial_prompt, status, status_since,
                created_at, updated_at, model, effort, permission_mode, agent, owner_agent, owner_conv, sender_agent, sender_conv, predecessor)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'idle', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(newId, ws.project_id, ws.name, ws.cwd, ws.branch, ws.base_branch, ws.is_worktree, sessionId, intro, now(), now(), now(),
        ws.model, ws.effort, ws.permission_mode, ws.agent, ws.owner_agent, ws.owner_conv, ws.sender_agent, ws.sender_conv, ws.id);
    db.prepare('UPDATE workspaces SET successor = ?, archived = 1, autostart = 0, updated_at = ? WHERE id = ?').run(newId, now(), ws.id);
    db.prepare('UPDATE agent_tabs SET workspace_id = ? WHERE workspace_id = ?').run(newId, ws.id);
    db.prepare('INSERT INTO relays (kind, from_ref, to_ref, old_session, new_session, tokens, window, summary_source, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('workspace', ws.id, newId, ws.session_id, sessionId, r.tokens, r.window, source, now());
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    relaying.delete(id);
    logEvent(id, 'relay', `Relais impossible : ${e.message}`);
    return;
  }
  relaying.delete(id);
  killWorkspace(ws.id);
  logEvent(ws.id, 'relay', `Relayée vers la session ${newId} (résumé : ${source})`);
  logEvent(newId, 'created', ws.name);
  logEvent(newId, 'relay', `Reprend la session ${ws.id}, dont le contexte était plein`);
  try { startAgent(newId); } catch (e) { logEvent(newId, 'relay', `Démarrage impossible : ${e.message}`); }
  refreshStats(newId);
  broadcast({ type: 'reload' });
  broadcast({ type: 'relay', kind: 'workspace', from: ws.id, to: newId, name: ws.name, tokens: r.tokens, window: r.window });
}

// Relay right away from the transcript: the session can't answer any more (its context is too big to send).
function relayNow(id, reason) {
  const ws = getWorkspace(id);
  if (!ws || ws.archived || ws.successor || relaying.has(id)) return false;
  relaying.set(id, { phase: 'asking', pending: [], reason, tokens: ws.context_tokens, window: ws.context_window, transcript: transcriptPath(ws.cwd, ws.session_id) });
  logEvent(id, 'relay', `Relais immédiat (${reason}) : résumé reconstruit depuis le transcript`);
  finishRelay(id, null, 'transcript');
  return true;
}

// The turn ended on an API error. Claude Code then only says "waiting for your input": without this the session
// looked like it had a question, and every new message hit the same error.
function onApiError(id, error, transcript) {
  const ws = getWorkspace(id);
  if (!ws) return;
  if (relaying.get(id)?.phase === 'asking') { finishRelay(id, null, 'transcript'); return; }
  const l = relay.transcriptLoad(transcript || transcriptPath(ws.cwd, ws.session_id));
  const tooLong = relay.isTooLong(error);
  const canRelay = tooLong && relay.config().enabled && !(ws.predecessor && stopsOf(id) === 0);
  const weight = l ? ` Son contexte : ${l.tokens} tokens${l.images ? ` et ${l.images} images (${mb(l.imageBytes)} Mo en base64 ; une requête ne peut pas dépasser ~32 Mo)` : ''}.` : '';
  const msg = `Erreur de l'API : ${String(error).slice(0, 300).replace(/[.\s]+$/, '')}.${tooLong ? weight : ''} ${canRelay
    ? 'Agentik la relaie vers une nouvelle session (même id, même dossier), qui reprend avec la mission et toutes les consignes.'
    : tooLong ? "Elle ne peut plus continuer : relance une nouvelle session avec une mission plus courte, moins de captures, et une mémoire de projet allégée."
    : 'Renvoie-lui un message pour réessayer.'}`;
  logEvent(id, 'error', msg);
  setStatus(id, 'error', msg);
  reportToOwner(id, 'est bloquée par une erreur', msg, { label: 'Détail' });
  if (canRelay) relayNow(id, 'requête trop longue');
}

// The guard against irreversible Bash commands (see guard.js). root: the folder deletions stay in;
// texts(): what the user and agents sent (mission, messages), where the AUTORISÉ lines are looked for.
// readOnly: a read-only agent (plan) whose launch has no mode picked for the session.
function guardRefusal(body, root, texts, readOnly = false) {
  if (body.tool_name !== 'Bash' || !guard.config().guard) return null;
  const command = String(body.tool_input?.command || '');
  const cwd = body.cwd && fs.existsSync(body.cwd) ? body.cwd : root;
  let branch = null;
  if (/\bpush\b/.test(command)) {
    try { branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
  }
  return guard.checkCommand(command, { cwd, root, branch, grants: guard.grantsOf(texts()), home: homedir, readOnly });
}
const sessionTexts = (ws) => () => [...chainOf(ws).map((w) => w.initial_prompt), ...instructionsOf(ws).map((i) => i.text)];
const denyTool = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

// Chat agents run in full auto too: same guard, rooted in the agent's home folder.
app.post('/api/hook-chat/:agent/:conv', (req, res) => {
  const g = chatGuardContext(req.params.agent, Number(req.params.conv));
  const body = req.body || {};
  const refused = g && guardRefusal(body, g.root, () => g.texts);
  if (!refused) return res.json({});
  console.log(`[guard] ${req.params.agent}#${req.params.conv} refusé : ${String(body.tool_input?.command).slice(0, 300)}`);
  res.json(denyTool(refused));
});

// Claude Code hooks (called by curl from inside the agent, no Origin header).
app.post('/api/hook/:id/:event', (req, res) => {
  const { id, event } = req.params;
  const ws = getWorkspace(id);
  if (!ws) return res.json({});
  const body = req.body || {};
  const agent = getAgent(event === 'Guard' ? String(req.query.agent || '') : ws.agent || '');
  const readOnly = guard.isReadOnly(agent) && !(event !== 'Guard' && ws.permission_mode);
  const refused = (event === 'PreToolUse' || event === 'Guard') && guardRefusal(body, ws.cwd, sessionTexts(ws), readOnly);
  if (refused) {
    logEvent(id, 'guard', `Garde-fou, commande refusée : ${String(body.tool_input?.command).slice(0, 300)}`);
    return res.json(denyTool(refused));
  }
  if (event === 'Guard') return res.json({});
  // Mid-turn: a turn that keeps calling tools (dozens of screenshots) never reaches Stop, where relays happen.
  // Refuse its tools so it ends the turn, and the relay starts at its Stop.
  if (event === 'PreToolUse') {
    const o = overload(ws, body.transcript_path, { firstTurn: !!ws.predecessor && stopsOf(id) === 0 });
    if (o) {
      if (!wrappingUp.has(id)) { wrappingUp.add(id); logEvent(id, 'relay', `Contexte trop chargé en cours de tour (${o.text}) : outils refusés, relais à la fin du tour`); }
      const asking = relaying.get(id)?.phase === 'asking';
      return res.json({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: asking
        ? `[Supersept] Contexte trop chargé (${o.text}) : n'appelle aucun outil, écris seulement ton résumé de passation.`
        : `[Supersept] Contexte trop chargé (${o.text}) : au-delà, l'API refusera les requêtes. N'appelle plus aucun outil. Termine ton tour maintenant par un court point d'étape (fait, en cours, reste à faire) : Supersept relaie ensuite ce travail vers une nouvelle session qui reprendra la suite.` } });
    }
  }
  res.json({});
  if (body.session_id && body.session_id !== ws.session_id) {
    // /clear or a fork created a new conversation: follow it so resume picks up the latest.
    db.prepare('UPDATE workspaces SET session_id = ? WHERE id = ?').run(body.session_id, id);
  }
  switch (event) {
    case 'UserPromptSubmit': {
      const prompt = String(body.prompt || '');
      const typed = typedPrompts.submitted(id, prompt);
      db.prepare('UPDATE workspaces SET has_conversation = 1 WHERE id = ?').run(id);
      // Sent through /send: already logged there (logging it again showed every message twice).
      if (!typed.some((p) => p.logged)) logEvent(id, 'prompt', prompt.slice(0, 2000));
      // The user took over in the app: the agent that sent the last message no longer gets the reports.
      if (!typed.length && ws.sender_agent && typedByUser(prompt, ws.initial_prompt)) {
        db.prepare('UPDATE workspaces SET sender_agent = NULL, sender_conv = NULL WHERE id = ?').run(id);
      }
      setStatus(id, 'working', null);
      ready(id); // took its first prompt: messages typed now are queued by Claude Code
      break;
    }
    case 'PreToolUse':
      if (ws.status !== 'working') setStatus(id, 'working');
      break;
    case 'Notification': {
      const msg = String(body.message || 'En attente de ton input');
      if (/idle|waiting for your input/i.test(msg) && (ws.status === 'review' || ws.status === 'error')) break;
      // Without StopFailure (older Claude Code), an API error only shows up as this idle notification.
      const failed = /idle|waiting for your input/i.test(msg) && relay.transcriptLoad(body.transcript_path || transcriptPath(ws.cwd, ws.session_id))?.error;
      if (failed) { onApiError(id, failed, body.transcript_path); break; }
      logEvent(id, 'waiting', msg);
      setStatus(id, 'waiting', msg);
      reportToOwner(id, 'attend une réponse', msg);
      break;
    }
    case 'Stop': {
      const text = body.last_assistant_message || (body.transcript_path && lastAssistantText(body.transcript_path)) || null;
      wrappingUp.delete(id);
      if (relaying.get(id)?.phase === 'asking') { finishRelay(id, text, 'session'); break; }
      measureWorkspace(id, body.transcript_path);
      logEvent(id, 'stop', text?.slice(0, 4000));
      setStatus(id, 'review', text ?? null);
      refreshStats(id);
      reportToOwner(id, 'vient de terminer', text);
      const o = overload(ws, body.transcript_path, { firstTurn: !!ws.predecessor && stopsOf(id) < 2 });
      if (o || compactPending.has(id)) beginRelay(id, { reason: o ? o.reason : 'auto-compact' });
      break;
    }
    case 'StopFailure':
      wrappingUp.delete(id);
      onApiError(id, [body.last_assistant_message, body.error_details, body.error].filter(Boolean).join(' — ') || 'erreur inconnue', body.transcript_path);
      break;
    case 'PreCompact':
      // Auto-compact means the context is full; relay at the end of the turn (never in the middle).
      if (body.trigger !== 'manual') { compactPending.add(id); logEvent(id, 'compact', 'Contexte plein : compaction automatique, relais à la fin du tour'); }
      break;
    case 'SessionStart':
      trustAnswered(`${id}:agent`);
      pushWorkspace(id);
      setTimeout(() => ready(id), 1500);
      break;
    case 'SessionEnd':
      settle(id);
      // The old session died before writing its handoff: build it from the transcript.
      if (relaying.get(id)?.phase === 'asking') finishRelay(id, null, 'transcript');
      break;
  }
});

app.get('/manifest.webmanifest', (req, res) => res.type('application/manifest+json').json({
  id: '/', name: 'Agentik', short_name: 'Agentik', display: 'standalone', background_color: '#151110', theme_color: '#151110',
  start_url: remote.isLoopback(req.socket.remoteAddress) ? '/' : remote.pairPath(),
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
}));

if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^\/(?!api|ws).*/, (req, res) => res.sendFile(path.join(dist, 'index.html')));
}

// ---------- websockets ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('connection', (sock) => {
  if (remote.isLoopback(sock.remoteAddress)) return;
  remoteSockets.add(sock);
  sock.on('close', () => remoteSockets.delete(sock));
});

server.on('upgrade', (req, socket, head) => {
  if (!trusted(req)) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/ws/events') {
    eventClients.add(ws);
    ws.on('close', () => eventClients.delete(ws));
    return;
  }
  if (url.pathname !== '/ws/term') return ws.close();
  const key = url.searchParams.get('key') || '';
  let s;
  try {
    s = ensureSession(key);
  } catch (e) {
    // Replace the screen (the client retries every 2s) instead of stacking error lines.
    ws.send(JSON.stringify({ type: 'reset', alive: false, data: `\x1b[${e.busy ? '33' : '31'}m${e.message}\x1b[0m\r\n` }));
    return ws.close();
  }
  if (!s) return ws.close();
  const attach = (sess) => {
    s = sess;
    s.clients.add(ws);
    ws.send(JSON.stringify({ type: 'reset', data: s.buffer, alive: s.alive }));
  };
  attach(s);
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'input') {
      s.write(m.data);
      if (trustAsks.has(key) && /\r/.test(m.data)) trustAnswered(key);
    }
    else if (m.type === 'resize') s.resize(m.cols, m.rows);
    else if (m.type === 'kill') { s.kill(); sessions.delete(key); }
    else if (m.type === 'restart') {
      s.clients.delete(ws);
      s.kill();
      sessions.delete(key);
      try { attach(ensureSession(key)); } catch (e) { ws.send(JSON.stringify({ type: 'output', data: `\x1b[31m${e.message}\x1b[0m\r\n` })); }
    }
  });
  ws.on('close', () => s.clients.delete(ws));
});

// Keep diff counters fresh for agents at work (an idle one changes nothing; its Stop already refreshed them).
setInterval(() => {
  for (const [key, s] of sessions) {
    if (!s.alive || !key.endsWith(':agent')) continue;
    const id = key.split(':')[0];
    if (getWorkspace(id)?.status === 'working') refreshStats(id);
  }
}, 15000);

// Finished sessions close after a while and get archived later (lifecycle.js); a cap keeps the number open in check.
const CLAUDE_PANE = /:(agent|ag-.+)$/;
const claudeSessions = (wsId) => [...sessions].filter(([k, s]) => s.alive && k.startsWith(wsId + ':') && CLAUDE_PANE.test(k)).map(([, s]) => s);
function lifecycleView(ws, live = []) {
  const held = trustPanes(ws.id).length ? 'question de confiance' : relaying.has(ws.id) ? 'relais en cours' : booting.has(ws.id) ? 'démarrage'
    : inbox.get(ws.id)?.length ? 'messages à remettre' : null;
  return {
    id: ws.id, status: ws.status, statusSince: ws.status_since || ws.updated_at, held,
    viewed: live.some((s) => s.clients.size > 0),
    lastActive: Math.max(ws.status_since || 0, ws.updated_at || 0, ...live.map((s) => Math.max(s.startedAt, s.lastInput))),
  };
}
let lifecycleBusy = false;
async function lifecycleTick() {
  if (lifecycleBusy) return;
  lifecycleBusy = true;
  try {
    const cfg = sessionsCfg.get(), t = now();
    const all = db.prepare('SELECT * FROM workspaces WHERE archived = 0').all();
    const open = [], closed = [];
    for (const ws of all) {
      const live = claudeSessions(ws.id);
      (live.length ? open : closed).push(lifecycleView(ws, live));
    }
    for (const { id, reason } of lifecycle.planClose(open, cfg, t)) {
      for (const s of claudeSessions(id)) s.kill();
      logEvent(id, 'closed', `Claude arrêté automatiquement (${reason}) : la conversation reprend à l'ouverture de la session`);
    }
    // A few per pass, one git check at a time.
    for (const id of lifecycle.planArchive(closed, cfg, t).slice(0, 25)) {
      const ws = getWorkspace(id);
      if (!ws || ws.archived || claudeSessions(id).length) continue;
      const why = await git.pendingWork(ws);
      if (why.length) continue;
      archiveWorkspace(id);
      logEvent(id, 'archived', `Archivée automatiquement après ${cfg.archiveAfterDays} jours d'inactivité`);
      pushWorkspace(id);
    }
  } finally {
    lifecycleBusy = false;
  }
}
setInterval(() => lifecycleTick().catch(() => {}), 10 * 60_000);
// Starting a session may go over the cap: the oldest inactive one makes room (never one at work or waiting).
let capTimer = null;
const checkCap = () => { clearTimeout(capTimer); capTimer = setTimeout(() => lifecycleTick().catch(() => {}), 5000); };

app.get('/api/coffee', (req, res) => res.json(coffee.state()));
app.put('/api/coffee', (req, res) => {
  try { res.json(coffee.set(!!req.body?.on)); } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

app.get('/api/sessions-lifecycle', (req, res) => res.json(sessionsCfg.get()));
app.put('/api/sessions-lifecycle', wrap(async (req, res) => {
  const c = sessionsCfg.set(req.body || {});
  checkCap();
  res.json(c);
}));

// Sessions to bring back, read before the reset below (a session cut while working always comes back).
const bootRows = db.prepare('SELECT * FROM workspaces WHERE autostart = 1 AND archived = 0').all().map((ws) => ({ ...lifecycleView(ws), name: ws.name }));

// On boot nothing is running anymore: reset stale "working" states.
db.prepare("UPDATE workspaces SET status = 'idle' WHERE status IN ('working', 'waiting')").run();
for (const { id } of db.prepare('SELECT id FROM workspaces WHERE archived = 0').all()) refreshStats(id);

// Leads named in their instructions by an older onboarding lose that name (it comes from the agent's name now).
onboarding.fixLeadPrompts();
// The first name given at onboarding, once there is one, is how agents address the user.
integrations.init({ claude: CLAUDE, env: () => childEnv({}) });
initChat({ claude: CLAUDE, port: PORT, get userName() { return onboarding.firstName() || fullName || os.userInfo().username; }, broadcast, env: () => childEnv({}) });

server.listen(PORT, remote.listenHost(), () => {
  coffee.init();
  console.log(`Agentik → http://localhost:${PORT}${remote.enabled() ? ' (accès téléphone activé)' : ''}`);
  // Chat agents whose turn was cut by the restart pick up where they were.
  resumeInterrupted();
  // Agents' scheduled tasks (stored in hub.db) start ticking again; the Tasks tab follows them live.
  onSchedulesChange(() => broadcast({ type: 'schedules' }));
  startScheduler();
  // Bring back the agents that were running when the hub stopped: the recent ones, up to the cap (lifecycle.planBoot).
  // The others stay closed and resume when opened.
  const boot = lifecycle.planBoot(bootRows, sessionsCfg.get(), now());
  for (const id of boot.skip) db.prepare('UPDATE workspaces SET autostart = 0 WHERE id = ?').run(id);
  if (boot.skip.length) console.log(`  ${boot.skip.length} session(s) inactive(s) non relancée(s) : elles reprendront à l'ouverture`);
  for (const id of boot.start) {
    const { name } = bootRows.find((r) => r.id === id);
    try { startAgent(id); console.log(`  reprise : ${name}`); }
    catch (e) { console.log(`  non repris (${name}) : ${e.message.split('\r')[0]}`); }
  }
  setTimeout(() => lifecycleTick().catch(() => {}), 2 * 60_000);
  // Read the transcripts in the background, so the Usage page opens without waiting for a first scan.
  setTimeout(() => usage.scan().catch(() => {}), 10_000);
});
