// Chat agents: each message runs one headless Claude Code turn (`claude -p`, stream-json) that
// resumes the agent's conversation. Agents act mostly through the agentik CLI (projects, sessions…);
// in full auto (default) they have every tool without approval, behind the guard. They speak briefly.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, HUB_DIR, HOOKS_DIR } from './db.js';
import * as guard from './guard.js';
import { getAgent, listAgents, saveAgent, deleteAgent, slugify, AGENTS_DIR } from './agents.js';
import { leadSettings, unnamedLeadPrompt, renamed, complete } from './onboarding.js';
import * as relay from './relay.js';
import { isRAS } from '../src/ras.js';
import { quoteOf, replyPrefix, truncate } from '../src/reply.js';
import { delimiterName } from '../src/csv.js';
import { publicMeta } from './csv-attach.js';
import { keyedQueue } from './queue.js';
import { titleDue, titlePrompt, sanitizeTitle, TITLE_ARGS } from './titles.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');
// Each conversation runs on its own, so several can work in parallel. Keyed by "agent:conversation".
const running = new Map(); // key → child process
const queues = new Map(); // key → pending turns
const key = (agent, conv) => `${agent}:${conv}`;

let ctx = null; // { claude, port, userName, broadcast, env }
// While the hub shuts down, keep the "running" marks so interrupted turns resume at next boot.
let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { shuttingDown = true; });
export function initChat(c) { ctx = c; }

const now = () => Date.now();
const getConv = (agent, n) => db.prepare('SELECT * FROM agent_convs WHERE agent = ? AND conversation = ?').get(agent, n);
function createConv(agent, { manager = null, managerConv = null, title = null, titleSource = title ? 'system' : null } = {}) {
  const n = 1 + (db.prepare(`SELECT MAX(n) AS n FROM (SELECT MAX(conversation) AS n FROM agent_convs WHERE agent = ?
    UNION ALL SELECT MAX(conversation) FROM chat_messages WHERE agent = ?)`).get(agent, agent)?.n ?? -1);
  db.prepare('INSERT INTO agent_convs (agent, conversation, session_id, manager, manager_conv, title, title_source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(agent, n, crypto.randomUUID(), manager, managerConv, title, titleSource, now(), now());
  ctx.broadcast({ type: 'chat-convs', agent });
  return n;
}
// The conversation a message goes to when none is given: the last active open one.
function latestConv(agent) {
  const row = db.prepare('SELECT conversation FROM agent_convs WHERE agent = ? AND open = 1 ORDER BY updated_at DESC LIMIT 1').get(agent);
  return row ? row.conversation : createConv(agent);
}

function addMessage(agent, conv, role, text, meta = null) {
  const r = db.prepare('INSERT INTO chat_messages (agent, role, text, meta, at, conversation) VALUES (?, ?, ?, ?, ?, ?)').run(agent, role, text ?? null, meta ? JSON.stringify(meta) : null, now(), conv);
  db.prepare('UPDATE agent_convs SET updated_at = ? WHERE agent = ? AND conversation = ?').run(now(), agent, conv);
  const msg = { id: Number(r.lastInsertRowid), agent, role, text, meta, at: now(), conversation: conv };
  ctx.broadcast({ type: 'chat', agent, conversation: conv, message: msg });
  return msg;
}
function updateMessage(msg, patch) {
  Object.assign(msg, patch);
  db.prepare('UPDATE chat_messages SET text = ?, meta = ? WHERE id = ?').run(msg.text ?? null, msg.meta ? JSON.stringify(msg.meta) : null, msg.id);
  ctx.broadcast({ type: 'chat', agent: msg.agent, conversation: msg.conversation, message: msg });
}

// Whole conversation (the last active one by default), oldest first.
export function chatHistory(agent, conversation = null) {
  const conv = conversation ?? latestConv(agent);
  const labels = new Map(listAgents().map((a) => [a.slug, a.label]));
  return db.prepare('SELECT * FROM chat_messages WHERE agent = ? AND conversation = ? ORDER BY id').all(agent, conv)
    .map((m) => {
      const meta = m.meta ? JSON.parse(m.meta) : null;
      // « de Nova » on a delegated message follows the sender's current name.
      if (meta?.from && labels.has(meta.from)) meta.fromLabel = labels.get(meta.from);
      return { ...m, meta };
    });
}

// Saves an agent edited in the app or by `agentik update-agent`. A new name renames it: its slug goes
// from `from` to `slug` ('new' = creation), and everything stored under the old slug or name follows.
export function saveAgentAs(from, slug, data) {
  const before = from !== 'new' ? getAgent(from) : null;
  if (before?.manager) data = { ...data, prompt: unnamedLeadPrompt(data.prompt) };
  // The old file goes first: while both exist, the renamed agent's avatar would look taken and be changed.
  const file = path.join(AGENTS_DIR, `${from}.md`);
  const old = before && slug !== from ? fs.readFileSync(file, 'utf8') : null;
  if (old !== null) deleteAgent(from);
  let a;
  try { a = saveAgent(slug, data, before ? from : slug); } catch (e) { if (old !== null) fs.writeFileSync(file, old); throw e; }
  if (before) {
    if (old !== null) renamed(from, slug);
    renameAgentData(from, slug, before.label, a.label);
  }
  return a;
}

// Onboarding, first run or redone: the team lead already there (found by its manager flag, whatever
// its name now is) is renamed to the chosen name and updated; a second lead is never created.
export function onboard(body = {}) {
  const lead = listAgents().find((a) => a.manager);
  const slug = slugify(String(body.name || '').trim());
  if (lead && String(body.name || '').trim() && slug !== lead.slug) {
    const other = getAgent(slug);
    if (other) throw new Error(`un agent « ${other.label} » existe déjà : choisis un autre nom`);
    saveAgentAs(lead.slug, slug, { ...lead, label: String(body.name).trim() });
  }
  return complete(body);
}

// An agent renamed: its slug changes from `from` to `to` (or stays the same) and its name from `oldLabel`
// to `label`. Everything stored under the old slug or showing the old name follows.
function renameAgentData(from, to, oldLabel, label) {
  if (from !== to) {
    db.prepare('UPDATE workspaces SET agent = ? WHERE agent = ?').run(to, from);
    db.prepare('UPDATE agent_tabs SET agent = ? WHERE agent = ?').run(to, from);
    // Keep its chat and the sessions it launched attached to the renamed agent.
    db.prepare('UPDATE workspaces SET owner_agent = ? WHERE owner_agent = ?').run(to, from);
    db.prepare('UPDATE workspaces SET sender_agent = ? WHERE sender_agent = ?').run(to, from);
    db.prepare('UPDATE agent_chats SET manager = ? WHERE manager = ?').run(to, from);
    db.prepare('UPDATE agent_convs SET manager = ? WHERE manager = ?').run(to, from);
    if (!db.prepare('SELECT 1 FROM agent_convs WHERE agent = ?').get(to)) db.prepare('UPDATE agent_convs SET agent = ? WHERE agent = ?').run(to, from);
    if (!db.prepare('SELECT 1 FROM agent_chats WHERE agent = ?').get(to)) {
      db.prepare('UPDATE agent_chats SET agent = ? WHERE agent = ?').run(to, from);
      db.prepare('UPDATE chat_messages SET agent = ? WHERE agent = ?').run(to, from);
    }
    db.prepare("UPDATE chat_messages SET meta = json_set(meta, '$.from', ?) WHERE meta IS NOT NULL AND json_valid(meta) AND json_extract(meta, '$.from') = ?").run(to, from);
    db.prepare('UPDATE schedules SET agent = ? WHERE agent = ?').run(to, from);
    db.prepare('UPDATE schedules SET created_by = ? WHERE created_by = ?').run(to, from);
  }
  if (oldLabel && label && oldLabel !== label) {
    db.prepare('UPDATE agent_convs SET title = ? WHERE manager = ? AND title = ?').run(`Mission de ${label}`, to, `Mission de ${oldLabel}`);
  }
}

export function conversations(agent) {
  return db.prepare(`SELECT c.conversation, c.title, c.open, c.manager, c.created_at AS started, c.updated_at AS last,
      (SELECT COUNT(*) FROM chat_messages m WHERE m.agent = c.agent AND m.conversation = c.conversation) AS count,
      (SELECT text FROM chat_messages f WHERE f.agent = c.agent AND f.conversation = c.conversation AND f.role = 'user' ORDER BY id LIMIT 1) AS first
    FROM agent_convs c WHERE c.agent = ? ORDER BY c.updated_at DESC`).all(agent)
    .map((c) => ({ ...c, open: !!c.open, busy: running.has(key(agent, c.conversation)), since: busySince(agent, c.conversation), now: now() }));
}
// When the turn being handled started (server clock, ms): the chat's « Pris en charge depuis » pill.
const since = new Map(); // "agent:conversation" → ms
export function busySince(agent, conv) {
  return running.has(key(agent, conv)) ? since.get(key(agent, conv)) ?? null : null;
}
function setBusy(agent, conv, busy) {
  const k = key(agent, conv);
  if (busy) since.set(k, now()); else since.delete(k);
  ctx.broadcast({ type: 'chat-busy', agent, conversation: conv, busy, since: busy ? since.get(k) : null, now: now() });
}
export const isBusy = (agent, conv = null) => (conv === null ? [...running.keys()].some((k) => k.startsWith(`${agent}:`)) : running.has(key(agent, conv)));

// What a conversation has handed off, for the live strip above the composer: missions given to other
// agents (their conversation runs, waits on its own missions, answered or failed) and sessions it launched.
// Finished ones are only listed for a short while; the UI drops them after a few seconds.
const DONE_FOR = 5 * 60 * 1000;
const ERROR_FOR = 30 * 60 * 1000;
const SESSION_STATE = { working: 'running', waiting: 'waiting', review: 'done', done: 'done', error: 'error' };
const short = (s, n = 90) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
function rootPrompt(ws) {
  const seen = new Set();
  while (ws?.predecessor && !seen.has(ws.id)) {
    seen.add(ws.id);
    const prev = db.prepare('SELECT id, predecessor, initial_prompt FROM workspaces WHERE id = ?').get(ws.predecessor);
    if (!prev) break;
    ws = prev;
  }
  return ws?.initial_prompt;
}
export function missions(agent, conv, depth = 0) {
  const t = now();
  const out = [];
  for (const c of db.prepare('SELECT agent, conversation, title FROM agent_convs WHERE manager = ? AND manager_conv = ?').all(agent, conv)) {
    const a = getAgent(c.agent);
    if (!a || c.agent === agent) continue;
    const k = key(c.agent, c.conversation);
    const ask = db.prepare("SELECT text, at FROM chat_messages WHERE agent = ? AND conversation = ? AND role = 'user' AND meta LIKE '%\"from\"%' ORDER BY id DESC LIMIT 1").get(c.agent, c.conversation);
    const last = db.prepare('SELECT role, at FROM chat_messages WHERE agent = ? AND conversation = ? ORDER BY id DESC LIMIT 1').get(c.agent, c.conversation);
    let state;
    if (running.has(k) || queues.get(k)?.length) state = 'running';
    else if (depth < 3 && missions(c.agent, c.conversation, depth + 1).some((m) => m.state === 'running' || m.state === 'waiting')) state = 'waiting';
    else state = last?.role === 'error' ? 'error' : 'done';
    const since = state === 'running' ? ask?.at ?? last?.at ?? t : last?.at ?? t;
    out.push({ kind: 'agent', key: `a:${k}`, agent: c.agent, conversation: c.conversation, label: a.label, avatar: a.avatar || null, mission: short(ask?.text || c.title), state, since });
  }
  for (const ws of db.prepare('SELECT * FROM workspaces WHERE owner_agent = ? AND owner_conv = ? AND archived = 0').all(agent, conv)) {
    // Just created, its Claude session still booting: already at work.
    let state = SESSION_STATE[ws.status] || (ws.status === 'idle' && !ws.has_conversation && t - ws.created_at < 2 * 60 * 1000 ? 'running' : null);
    if (!state) continue;
    const a = ws.agent ? getAgent(ws.agent) : null;
    out.push({ kind: 'session', key: `w:${ws.id}`, workspace: ws.id, agent: a ? ws.agent : null, label: ws.name, avatar: a?.avatar || null, mission: short(rootPrompt(ws)), state, since: ws.status_since });
  }
  // What needs the user first, and the just finished (shown a few seconds), so they stay visible when the strip folds.
  const order = { waiting: 0, error: 1, done: 2, running: 3 };
  return out.filter((m) => m.state === 'running' || m.state === 'waiting' || t - m.since < (m.state === 'error' ? ERROR_FOR : DONE_FOR))
    .sort((x, y) => order[x.state] - order[y.state] || x.since - y.since);
}

export function newConversation(agent) { return createConv(agent); }
// Close (hide the tab, the conversation stays in the history) or reopen, rename.
export function updateConversation(agent, conv, { open, title } = {}) {
  if (!getConv(agent, conv)) throw new Error('conversation introuvable');
  const name = title === undefined ? undefined : String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (name === '') throw new Error('nom de conversation vide');
  if (open !== undefined) db.prepare('UPDATE agent_convs SET open = ? WHERE agent = ? AND conversation = ?').run(open ? 1 : 0, agent, conv);
  // A name given by the user is never replaced by an automatic title.
  if (name !== undefined) db.prepare("UPDATE agent_convs SET title = ?, title_source = 'user' WHERE agent = ? AND conversation = ?").run(name, agent, conv);
  ctx.broadcast({ type: 'chat-convs', agent });
}

// Kept for older clients: "Nouvelle conversation" now just opens another one next to the others.
export function resetChat(agent) { return createConv(agent); }

// At boot: tell conversations whose turn was cut by the restart to check where they were.
export function resumeInterrupted() {
  for (const { agent, conversation } of db.prepare('SELECT agent, conversation FROM agent_convs WHERE running = 1').all()) {
    db.prepare('UPDATE agent_convs SET running = 0 WHERE agent = ? AND conversation = ?').run(agent, conversation);
    if (!getAgent(agent)) continue;
    try {
      sendToAgent(agent, "[Supersept] Ton dernier tour a été interrompu par un redémarrage de Supersept. Regarde où tu en étais (supersept sessions --mine) et termine ce qui restait à faire, sans refaire ce qui est déjà fait.", { internal: true, conversation });
    } catch {}
  }
}

export function stopTurn(agent, conv = null) {
  for (const k of [...queues.keys(), ...running.keys()]) {
    if (conv === null ? !k.startsWith(`${agent}:`) : k !== key(agent, conv)) continue;
    queues.delete(k);
    running.get(k)?.kill('SIGTERM');
  }
}

function systemPrompt(a) {
  return [
    `Tu es « ${a.label} », un agent de Supersept. Tu parles avec ${ctx.userName} dans un chat.`,
    `Ton nom est « ${a.label} » : présente-toi et signe toujours sous ce nom, même si un autre nom (un ancien nom) apparaît plus bas.`,
    '',
    'Style — très important :',
    '- Réponds très simplement et efficacement : 1 à 3 phrases courtes, en français, comme un collègue.',
    "- Pas de jargon, pas de détails techniques, pas de titres. Une petite liste seulement si c'est vraiment plus clair.",
    "- Ne raconte pas ce que tu vas faire en détail : fais-le, puis dis le résultat en une phrase.",
    '',
    'Comment tu travailles :',
    guard.config().fullAuto && !guard.isReadOnly(a)
      ? "- Tu pilotes Agentik avec la commande `supersept` (outil Bash). Tu as aussi tous les autres outils (Bash, Read, Write, Edit…), sans demande d'autorisation : sers-t'en quand on te le demande ou pour une petite tâche, et confie un vrai travail de code à une session. Un garde-fou refuse git push vers main, les déploiements en production et les suppressions hors de ton dossier : si ça arrive, dis-le simplement. Les commandes :"
      : "- Tu agis uniquement avec la commande `supersept`, lancée via l'outil Bash (aucune autre commande n'est autorisée, et tu ne modifies aucun fichier toi-même) :",
    '    supersept projects                         → projets et leurs sessions',
    '    supersept create-project --name "Nom" [--github owner/repo | --folder ~/chemin]',
    '    supersept start-session --task "mission complète et précise" [--project ID] [--name "Nom court"] [--mode local|worktree] [--agent slug]',
    '    supersept sessions [--project ID] [--mine]',
    '    supersept session ID                       → statut, dernier message, activité',
    '    supersept send ID "message"                → répondre ou donner une consigne à une session',
    '    supersept archive ID',
    '    supersept memory PROJECT_ID   /   supersept set-memory PROJECT_ID --content "…"',
    '    supersept create-task --every 2h|30m|1d --prompt "ce que tu dois faire à chaque réveil" [--until AAAA-MM-JJ]   (ou --cron "0 9,16 * * *" = tous les jours à 9 h et 16 h) → tâche planifiée : Agentik te réveille dans cette conversation avec ce message, même après un redémarrage (--agent SLUG pour un autre agent)',
    '    supersept list-tasks [--all]               → tes tâches planifiées (id, prochaine exécution, dernier statut)',
    '    supersept pause-task ID / resume-task ID / run-task ID / delete-task ID   (supprime une tâche dès qu\'elle est accomplie)',
    "- Le travail concret est fait par les sessions que tu lances : donne-leur une mission complète, précise et autonome.",
    "- Avant de créer un projet, regarde les projets existants (supersept projects) et réutilise le plus pertinent. Crée un projet seulement si rien ne convient.",
    "- Pour une surveillance ou un rappel récurrent (« deux fois par jour, vérifie… »), ne fais pas de boucle : crée une tâche planifiée (supersept create-task). À chaque réveil tu reçois un message « [Supersept] Tâche planifiée … » : fais le travail, écris le résultat à l'utilisateur (ou seulement « RAS » si rien à signaler) et supprime la tâche (supersept delete-task ID) quand elle est accomplie.",
    "- Ne fais jamais de boucle d'attente. Tu recevras automatiquement un message « [Supersept] » quand une de tes sessions se termine ou attend une réponse. Alors regarde-la (supersept session ID) et fais un point d'une phrase.",
    "- Si une session te pose une question que tu peux trancher sans risque, réponds-lui toi-même (supersept send). Demande à l'utilisateur seulement pour les décisions importantes : supprimer, publier, payer, envoyer quelque chose à l'extérieur.",
    '',
    ...(a.manager ? managerSection(a) : [
      "- Si un message vient d'un autre agent qui coordonne l'équipe (l'agent chef), traite sa demande comme celle de l'utilisateur et réponds-lui aussi court ; ta réponse lui est transmise automatiquement.",
    ]),
    '',
    `Ton rôle : ${a.description || ''}`,
    '',
    a.prompt || '',
  ].join('\n');
}

function managerSection(a) {
  const team = listAgents().filter((x) => x.slug !== a.slug);
  return [
    '',
    "Tu coordonnes l'équipe d'agents de l'utilisateur :",
    ...(team.length ? team.map((x) => `    - ${x.label} (identifiant ${x.slug}) : ${x.description || 'pas de description'}`) : ["    (aucun autre agent pour l'instant)"]),
    "- Pour chaque mission, choisis l'agent le plus adapté et confie-la-lui : supersept ask-agent IDENTIFIANT \"mission complète\". Sa réponse te revient automatiquement dans un message « [Supersept] … a répondu ». Fais alors une synthèse d'une ou deux phrases à l'utilisateur.",
    "- Tu peux confier plusieurs missions en parallèle à des agents différents.",
    '- Si aucun agent ne convient, lance toi-même une session (supersept start-session).',
    "- Les sessions tournent sans demande d'autorisation, mais refusent git push vers main/master, les déploiements en production et les suppressions hors de leur dossier. Ajoute la ligne « AUTORISÉ: push main », « AUTORISÉ: deploy prod » ou « AUTORISÉ: suppression » à la mission seulement si l'utilisateur l'a demandé explicitement.",
    "- Si un besoin revient souvent et qu'aucun agent ne le couvre, propose à l'utilisateur de créer un agent ; crée-le seulement après son accord : supersept create-agent --name \"Nom\" --description \"quand l'utiliser\" --prompt \"instructions\".",
    "- supersept agents liste l'équipe à jour.",
    ...(leadSettings().manageAgents ? [
      '- Modifier un agent (seuls les champs passés changent) : supersept update-agent IDENTIFIANT [--name "Nom"] [--description "…"] [--prompt "…"] [--model sonnet]',
      "- Supprimer un agent, seulement après l'accord de l'utilisateur : supersept delete-agent IDENTIFIANT (tu ne peux pas te supprimer toi-même).",
    ] : []),
  ];
}

// MCP servers the user set up in Claude Code (~/.claude.json): their tools are allowed in chat turns.
function userMcpTools() {
  try {
    const servers = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).mcpServers || {};
    return Object.keys(servers).map((name) => `mcp__${name}`);
  } catch { return []; }
}

// Each agent gets a home folder with `agentik`, `agentic` and `supersept` (aliases) launchers on its PATH.
function agentHome(agent) {
  const dir = path.join(HUB_DIR, 'agent-home', agent);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['agentik', 'agentic', 'supersept']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
  }
  return { dir, bin };
}

// Short, human labels for what the agent does in the background.
// Pull `--flag "value"` out of a supersept command line, for the activity labels.
const flag = (cmd, f) => (new RegExp(`--${f}\\s+("([^"]*)"|'([^']*)'|(\\S+))`).exec(cmd) || []).slice(2).find(Boolean);
function describeTool(name, input = {}) {
  const q = (s) => (s ? ` « ${String(s).slice(0, 70)} »` : '');
  if (name === 'Bash') {
    const cmd = String(input.command || '');
    if (/^\s*unzip\s+-l\b/.test(cmd)) return { icon: 'archive', label: "Regarde le contenu de l'archive" };
    if (/^\s*unzip\s+-p\b/.test(cmd)) return { icon: 'eye', label: "Lit un fichier de l'archive" };
    const verb = (/(?:agentik|agentic|supersept)\s+([\w-]+)/.exec(cmd) || [])[1];
    switch (verb) {
      case 'projects': return { icon: 'folder', label: 'Regarde tes projets' };
      case 'create-project': return { icon: 'folder-plus', label: `Crée le projet${q(flag(cmd, 'name'))}` };
      case 'start-session': return { icon: 'play', label: `Lance une session${q(flag(cmd, 'name') || flag(cmd, 'task'))}` };
      case 'sessions': return { icon: 'layers', label: 'Regarde les sessions' };
      case 'session': return { icon: 'eye', label: 'Vérifie une session' };
      case 'send': return { icon: 'send', label: 'Répond à une session' };
      case 'archive': return { icon: 'archive', label: 'Archive une session' };
      case 'memory': return { icon: 'brain', label: 'Lit la mémoire du projet' };
      case 'set-memory': return { icon: 'brain', label: 'Met à jour la mémoire du projet' };
      case 'agents': return { icon: 'users', label: "Regarde l'équipe" };
      case 'ask-agent': {
        const who = (/ask-agent\s+([\w-]+)/.exec(cmd) || [])[1];
        const label = listAgents().find((x) => x.slug === who)?.label || who;
        return { icon: 'send', label: `Confie une mission à ${label}`, agent: who };
      }
      case 'create-task': case 'schedule': return { icon: 'clock', label: `Planifie une tâche${q(flag(cmd, 'cron') || flag(cmd, 'every'))}` };
      case 'list-tasks': case 'schedules': return { icon: 'clock', label: 'Regarde les tâches planifiées' };
      case 'pause-task': return { icon: 'clock', label: 'Met en pause une tâche planifiée' };
      case 'resume-task': return { icon: 'clock', label: 'Reprend une tâche planifiée' };
      case 'run-task': return { icon: 'clock', label: 'Lance une tâche planifiée' };
      case 'delete-task': case 'unschedule': return { icon: 'clock', label: 'Supprime une tâche planifiée' };
      case 'create-agent': return { icon: 'bot', label: `Crée l'agent${q(flag(cmd, 'name'))}` };
      default: return { icon: 'tool', label: 'Commande Agentik' };
    }
  }
  const t = name;
  switch (t) {
    case 'WebSearch': return { icon: 'search', label: `Cherche sur le web${q(input.query)}` };
    case 'WebFetch': return { icon: 'globe', label: 'Lit une page web' };
    case 'Read': return String(input.file_path || '').includes(`${path.sep}attachments${path.sep}`) ? (/\.(md|markdown|csv|tsv)$/i.test(input.file_path) ? { icon: 'eye', label: 'Lit la pièce jointe' } : { icon: 'image', label: "Regarde l'image" }) : { icon: 'eye', label: 'Lit un fichier' };
    default: return { icon: 'tool', label: t.startsWith('mcp__') ? t.split('__').slice(1).join(' · ') : t };
  }
}

// A conversation that has messages but no Claude session yet (archived before conversations could be
// continued): give Claude a recap so it picks up where it was.
function recap(agent, conv) {
  const msgs = db.prepare("SELECT role, text, meta FROM chat_messages WHERE agent = ? AND conversation = ? AND role IN ('user', 'assistant') ORDER BY id DESC LIMIT 30").all(agent, conv).reverse();
  if (msgs.length < 2) return '';
  const quoted = (m) => {
    let q = null;
    try { q = m.meta ? JSON.parse(m.meta).reply : null; } catch {}
    return q?.text ? `[en réponse à « ${truncate(q.text, 120)} »] ` : '';
  };
  const lines = msgs.slice(0, -1).map((m) => `${m.role === 'user' ? 'Utilisateur' : 'Toi'} : ${quoted(m)}${String(m.text || '').slice(0, 600)}`);
  return `[Supersept] Reprise d'une ancienne conversation. Voici ce qui s'était dit :\n${lines.join('\n')}\n\nNouveau message :\n`;
}

// from: slug of the agent delegating this message (the team lead), fromConv: its conversation;
// replies go back there. conversation: where the message goes (default: the last active one).
// images: [{ path, name }] attached files (images, Markdown), read by the agent with the Read tool.
// replyTo: id of a message of this conversation the user answers ("Répondre"): quoted in the prompt and kept
// in the message's meta.reply ({ id, role, author, text }), so the chat shows it after a reload too.
// quiet (scheduled wake-up): the turn's messages, this one included, only reach the chat once it is over,
// and not at all when the answer is "RAS". onReply(text | null): called with the turn's last answer.
// Returns the conversation number.
export function sendToAgent(agent, text, { internal = false, from = null, fromConv = null, conversation = null, images = [], quiet = false, onReply = null, replyTo = null } = {}) {
  const a = getAgent(agent);
  if (!a) throw new Error('agent introuvable');
  if (from && from === agent) throw new Error('un agent ne peut pas se déléguer une mission à lui-même');
  const sender = from ? getAgent(from) : null;
  let conv = conversation !== null && getConv(agent, conversation) ? conversation : null;
  if (conv === null && sender) {
    // Each conversation of the manager gets its own conversation here, so parallel missions don't mix.
    const row = db.prepare('SELECT conversation FROM agent_convs WHERE agent = ? AND manager = ? AND manager_conv IS ? ORDER BY updated_at DESC LIMIT 1').get(agent, sender.slug, fromConv);
    conv = row ? row.conversation : createConv(agent, { manager: sender.slug, managerConv: fromConv, title: `Mission de ${sender.label}` });
  }
  if (conv === null) conv = latestConv(agent);
  const st = getConv(agent, conv);
  if (!st.open) db.prepare('UPDATE agent_convs SET open = 1 WHERE agent = ? AND conversation = ?').run(agent, conv);
  // Talking directly to an agent takes the conversation back from its manager; a delegation hands it over.
  if (!internal) db.prepare('UPDATE agent_convs SET manager = ?, manager_conv = ? WHERE agent = ? AND conversation = ?').run(sender ? sender.slug : null, sender ? fromConv : null, agent, conv);
  const meta = {};
  if (sender) Object.assign(meta, { from: sender.slug, fromLabel: sender.label });
  const reply = replyTo ? quoteFor(agent, conv, replyTo) : null;
  if (reply) meta.reply = reply;
  if (images.length) meta.images = images.map((i) => (i.csv ? { path: i.path, name: i.name, csv: publicMeta(i.csv) } : { path: i.path, name: i.name }));
  const shown = [internal ? 'system' : 'user', text, Object.keys(meta).length ? meta : null];
  if (!quiet) addMessage(agent, conv, ...shown);
  if (!st.open) ctx.broadcast({ type: 'chat-convs', agent });
  if (reply) text = replyPrefix(reply) + text;
  if (sender) text = `[Message de ${sender.label}, qui coordonne l'équipe] ${text}`;
  if (images.length) text += attachmentNote(images);
  if (!st.started && !st.handoff) text = recap(agent, conv) + text;
  const k = key(agent, conv);
  const q = queues.get(k) || [];
  q.push({ text, quiet: quiet ? [shown] : null, onReply });
  queues.set(k, q);
  if (!running.has(k)) runNext(agent, conv);
  return conv;
}

// The quote of message `id` if it belongs to this conversation (a message of another one, or gone, is ignored).
function quoteFor(agent, conv, id) {
  const row = db.prepare('SELECT id, role, text, meta FROM chat_messages WHERE id = ? AND agent = ? AND conversation = ?').get(Number(id) || 0, agent, conv);
  if (!row) return null;
  let meta = null;
  try { meta = row.meta ? JSON.parse(row.meta) : null; } catch {}
  return quoteOf({ ...row, meta }, { agentLabel: getAgent(agent)?.label || agent, userName: ctx.userName });
}

// How the agent is told about attached files: paths it reads with Read. A zip archive is read without
// extracting it: listed with unzip -l, its files printed with unzip -p. Extraction is not allowed in the
// chat: Claude Code's Bash rules cannot pin `unzip -d` to a folder (a rule naming a path never matches,
// `unzip -d:*` lets it write anywhere), and chat agents have no write access by design.
const ZIP = /\.zip$/i;
const sh = (p) => (/[^\w./-]/.test(p) ? `'${p.replace(/'/g, "'\\''")}'` : p);
export function attachmentNote(files) {
  const zips = files.filter((f) => ZIP.test(f.name || f.path));
  const csvs = files.filter((f) => f.csv);
  const others = files.filter((f) => !zips.includes(f) && !csvs.includes(f));
  let note = '';
  for (const c of csvs) note += `\n\n${csvNote(c)}`;
  if (others.length) note += `\n\n[Fichiers joints, lis-les avec l'outil Read : ${others.map((i) => i.path).join(' , ')}]`;
  for (const z of zips) {
    note += `\n\n[Archive zip jointe : ${z.path}. C'est une archive zip : liste son contenu avec « unzip -l ${sh(z.path)} », `
      + `puis lis les fichiers texte dont tu as besoin avec « unzip -p ${sh(z.path)} <chemin dans l'archive> ». `
      + `L'extraction (unzip -d) n'est pas autorisée dans ce chat : s'il faut tout extraire ou regarder une image ou un PDF de l'archive, `
      + `lance une session avec agentik start-session en lui donnant ce chemin.]`;
  }
  return note;
}
// A CSV/TSV: its shape (analysed at upload) so the agent knows how to read it, the UTF-8 copy when the
// file is not UTF-8 (Read decodes UTF-8 only), and to read a big file in pieces.
const CSV_BIG = 256 * 1024;
const mo = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} Mo` : `${Math.max(1, Math.round(n / 1024))} Ko`);
function csvNote({ path: p, csv: m }) {
  const read = m.utf8 || p;
  let note = `[Fichier CSV joint : ${p}. Séparateur : ${delimiterName(m.delimiter)} (« ${m.delimiter === '\t' ? '\\t' : m.delimiter} »), encodage ${m.encoding}, `
    + `${m.rows.toLocaleString('fr-FR')} lignes en comptant l'en-tête, ${m.cols} colonnes, ${mo(m.size)}.`;
  note += m.utf8 ? ` Il n'est pas en UTF-8 : lis plutôt sa copie convertie en UTF-8 avec l'outil Read : ${read} (mêmes lignes).` : ' Lis-le avec l\'outil Read.';
  if (m.size > CSV_BIG || m.rows > 2000) {
    note += ` Il est gros : ne le lis pas d'un coup, lis-le par morceaux avec Read (offset et limit, par ex. 1000 lignes à la fois, `
      + `en commençant par les 50 premières pour voir les colonnes) et cherche des valeurs précises avec Grep sur ce chemin.`
      + ` Un champ entre guillemets peut contenir des retours à la ligne : une ligne du fichier n'est pas toujours un enregistrement.`;
  }
  return `${note}]`;
}

// Read-only: unzip -l lists, unzip -p prints to stdout; neither writes anything.
export const UNZIP_TOOLS = ['Bash(unzip -l:*)', 'Bash(unzip -p:*)'];

function chatSettings(agent, conv) {
  const file = path.join(HOOKS_DIR, `chat-${agent}-${conv}.json`);
  fs.writeFileSync(file, JSON.stringify({ hooks: guard.guardHook(`http://127.0.0.1:${ctx.port}/api/hook-chat/${agent}/${conv}`), ...guard.NO_BYPASS_WARNING }, null, 2));
  return file;
}

// For the guard: deletions stay in the agent's home folder; AUTORISÉ lines come from the messages it received.
export function chatGuardContext(agent, conv) {
  if (!getConv(agent, conv)) return null;
  const texts = db.prepare("SELECT text FROM chat_messages WHERE agent = ? AND conversation = ? AND role = 'user'").all(agent, conv).map((m) => m.text);
  return { root: path.join(HUB_DIR, 'agent-home', agent), texts };
}

// One headless Claude Code turn on the conversation's session.
function spawnTurn(a, agent, conv, st, text, format) {
  const { dir, bin } = agentHome(agent);
  // Full auto (default): every tool, nothing to approve, the guard on Bash. Otherwise the original read-only set.
  // A read-only agent (plan, e.g. Franky) keeps that set even in full auto.
  const auto = guard.config().fullAuto && !guard.isReadOnly(a);
  const args = ['-p', '--output-format', format, ...(format === 'stream-json' ? ['--verbose'] : []),
    '--allowedTools', 'Bash(agentik:*)', 'Bash(agentic:*)', 'Bash(supersept:*)', ...UNZIP_TOOLS, ...userMcpTools(), 'WebSearch', 'WebFetch', 'Read', 'Glob', 'Grep',
    ...(auto ? ['--permission-mode', 'bypassPermissions', '--settings', chatSettings(agent, conv)] : ['--disallowedTools', 'Edit', 'Write', 'NotebookEdit']),
    '--add-dir', path.join(HUB_DIR, 'attachments'),
    '--append-system-prompt', systemPrompt(a)];
  if (a.model) args.push('--model', a.model);
  if (a.effort) args.push('--effort', a.effort);
  args.push(...(st.started ? ['--resume', st.session_id] : ['--session-id', st.session_id]));
  const env = ctx.env();
  env.PATH = `${bin}:${env.PATH}`;
  env.SUPERSEPT_URL = `http://127.0.0.1:${ctx.port}`;
  env.SUPERSEPT_AGENT = agent;
  env.SUPERSEPT_CONV = String(conv);
  fs.mkdirSync(path.join(HUB_DIR, 'attachments'), { recursive: true });
  // The prompt goes through stdin: as an argument, a message starting with "-" was read as an unknown option.
  const child = spawn(ctx.claude, args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  child.stdin.end(text);
  return child;
}

// Context full: the conversation keeps its number (so managers, sessions it launched and the chat UI don't
// notice), but continues on a new Claude session that starts from a handoff summary. The summary is asked
// to the old session in a hidden turn; queued messages wait meanwhile.
function relayConv(agent, conv, m, reason) {
  const k = key(agent, conv);
  const a = getAgent(agent);
  const st = getConv(agent, conv);
  const child = spawnTurn(a, agent, conv, st, relay.HANDOFF_REQUEST, 'json');
  running.set(k, child);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.on('close', () => {
    running.delete(k);
    let summary = null;
    try { summary = JSON.parse(out).result; } catch {}
    let source = 'session';
    if (!summary || String(summary).trim().length < 80) {
      // No usable answer: the chat's own messages are the best record left.
      summary = recap(agent, conv).replace(/\n\nNouveau message :\n$/, '') || '(pas de résumé disponible)';
      source = 'messages';
    }
    const sessionId = crypto.randomUUID();
    db.prepare('UPDATE agent_convs SET session_id = ?, started = 0, handoff = ?, context_tokens = NULL, updated_at = ? WHERE agent = ? AND conversation = ?')
      .run(sessionId, relay.handoffIntro(String(summary), 'cette conversation', source === 'session'), now(), agent, conv);
    db.prepare('INSERT INTO relays (kind, from_ref, to_ref, old_session, new_session, tokens, window, summary_source, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('chat', k, k, st.session_id, sessionId, m?.tokens ?? null, m?.window ?? null, source, now());
    addMessage(agent, conv, 'system', `Session relayée : contexte plein (${m ? `${Math.round(m.tokens / 1000)}k / ${Math.round(m.window / 1000)}k tokens` : reason}), la conversation continue sur une nouvelle session à partir d'un résumé.`, { relay: true });
    ctx.broadcast({ type: 'relay', kind: 'chat', agent, conversation: conv, label: a.label, tokens: m?.tokens, window: m?.window });
    setBusy(agent, conv, false);
    runNext(agent, conv);
  });
}

function runNext(agent, conv) {
  const k = key(agent, conv);
  const q = queues.get(k);
  if (!q?.length) { queues.delete(k); return; }
  const { text, quiet, onReply } = q.shift();
  const a = getAgent(agent);
  if (!a) return;
  const st = getConv(agent, conv);
  // First turn after a relay: the new Claude session starts from the handoff summary.
  const firstAfterRelay = !st.started && !!st.handoff;
  const prompt = firstAfterRelay ? `${st.handoff}\n\nNouveau message :\n${text}` : text;
  const child = spawnTurn(a, agent, conv, st, prompt, 'stream-json');
  running.set(k, child);
  db.prepare('UPDATE agent_convs SET running = 1, started = 1 WHERE agent = ? AND conversation = ?').run(agent, conv);
  setBusy(agent, conv, true);

  // A quiet turn keeps its messages aside (same shape, no id yet) until it is over.
  const held = [];
  if (quiet) for (const m of quiet) held.push({ role: m[0], text: m[1], meta: m[2] });
  const show = (role, text, meta = null) => {
    if (!quiet) return addMessage(agent, conv, role, text, meta);
    const m = { role, text, meta };
    held.push(m);
    return m;
  };
  const tools = new Map(); // tool_use id → activity message
  let reply = null; // last answer of the turn: { text, ras }
  let buf = '';
  let errText = '';
  let usage = null; // last main-chain call of the turn → context size
  let compacted = false;
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'assistant' && !ev.parent_tool_use_id && ev.message?.usage) usage = { tokens: relay.contextOf(ev.message.usage), model: ev.message.model };
      if (ev.type === 'system' && ev.subtype === 'compact_boundary') compacted = true;
      if (ev.type === 'result' && ev.modelUsage) {
        for (const [m, u] of Object.entries(ev.modelUsage)) relay.learnWindow(m, u.contextWindow);
        const main = usage && Object.entries(ev.modelUsage).find(([m]) => m.endsWith(String(usage.model).replace(/\[.*$/, '')));
        if (main && usage) usage.window = main[1].contextWindow;
      }
      if (ev.type === 'assistant') {
        for (const c of ev.message?.content || []) {
          if (c.type === 'text' && c.text.trim()) {
            // "RAS": nothing for the user, so nothing in the chat (no unread badge either).
            const t = c.text.trim();
            reply = isRAS(t) ? { text: t, ras: true } : { ...show('assistant', t), ras: false };
          } else if (c.type === 'tool_use') {
            const d = describeTool(c.name, c.input);
            tools.set(c.id, show('activity', d.label, { ...d, status: 'running' }));
          }
        }
      } else if (ev.type === 'user') {
        for (const c of ev.message?.content || []) {
          if (c.type !== 'tool_result' || !tools.has(c.tool_use_id)) continue;
          const msg = tools.get(c.tool_use_id);
          const out = Array.isArray(c.content) ? c.content.map((x) => x.text || '').join('') : String(c.content || '');
          const meta = { ...msg.meta, status: c.is_error ? 'error' : 'done' };
          // Link the chip to the session/project it created.
          try {
            const j = JSON.parse(out);
            if (j?.id && msg.meta.icon === 'play') meta.workspace = j.id;
            if (j?.id && msg.meta.icon === 'folder-plus') meta.project = j.id;
          } catch {}
          if (msg.id) updateMessage(msg, { meta }); else msg.meta = meta;
        }
      } else if (ev.type === 'result' && ev.is_error && !reply) {
        errText = ev.result || 'erreur';
      }
    }
  });
  child.stderr.on('data', (d) => { errText += d; });
  child.on('close', (code) => {
    running.delete(k);
    if (!shuttingDown) db.prepare('UPDATE agent_convs SET running = 0 WHERE agent = ? AND conversation = ?').run(agent, conv);
    for (const m of tools.values()) {
      if (m.meta.status !== 'running') continue;
      const meta = { ...m.meta, status: code ? 'error' : 'done' };
      if (m.id) updateMessage(m, { meta }); else m.meta = meta;
    }
    // A quiet turn that ended on "RAS" leaves no trace in the chat; any other outcome shows it all, in order.
    if (quiet && !reply?.ras) for (const m of held) Object.assign(m, addMessage(agent, conv, m.role, m.text, m.meta));
    try { onReply?.(reply?.text ?? null); } catch {}
    // A delegated conversation reports each answer back to the manager's conversation, which sums it up.
    const { manager, manager_conv: managerConv } = getConv(agent, conv) || {};
    if (reply && !reply.ras && manager && manager !== agent && getAgent(manager)) {
      try { sendToAgent(manager, `[Supersept] ${a.label} a répondu : ${reply.text.slice(0, 2000)}`, { internal: true, conversation: managerConv }); } catch {}
    }
    if (code && !reply && code !== 143 && code !== null) addMessage(agent, conv, 'error', `Je n'ai pas pu répondre (${String(errText).trim().split('\n').pop()?.slice(0, 200) || `code ${code}`}).`);
    const m = usage && relay.measure(usage);
    if (m) db.prepare('UPDATE agent_convs SET context_tokens = ?, context_window = ? WHERE agent = ? AND conversation = ?').run(m.tokens, m.window, agent, conv);
    // Checked once the turn is over, never in the middle of one.
    if (!shuttingDown && code === 0) maybeTitle(agent, conv);
    if (!shuttingDown && code === 0 && !firstAfterRelay && (m?.over || (compacted && relay.config().enabled))) return relayConv(agent, conv, m, 'auto-compact');
    setBusy(agent, conv, false);
    runNext(agent, conv);
  });
}

// Automatic titles (titles.js): after a turn, when due, Haiku names the conversation. One call at a time
// (no bursts of spawns on a managed Mac), 60 s at most; any failure just leaves the title as it was.
const TITLE_TIMEOUT = 60 * 1000;
const countMessages = (agent, conv) => db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE agent = ? AND conversation = ? AND role IN ('user', 'assistant')").get(agent, conv).n;
export function titleState(agent, conv) {
  const c = getConv(agent, conv);
  return c && { source: c.title_source ?? null, title: c.title ?? null, count: countMessages(agent, conv), titledAt: c.title_count ?? null };
}
export function maybeTitle(agent, conv) {
  const st = titleState(agent, conv);
  if (st && titleDue(st)) titleQueue.push(key(agent, conv));
}
function askTitle(prompt) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(ctx.claude, TITLE_ARGS, { cwd: HUB_DIR, env: ctx.env(), stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { resolve(null); return; }
    const timer = setTimeout(() => child.kill('SIGTERM'), TITLE_TIMEOUT);
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.stdout.on('data', (d) => { out += d; if (out.length > 4000) child.kill('SIGTERM'); });
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? out : null); });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}
// Stores a generated title unless the user (or the system) named the conversation meanwhile. Returns true if
// the title changed. title null (the call failed): only the count moves, so it is tried again EVERY messages later.
export function applyAutoTitle(agent, conv, title, count) {
  const before = getConv(agent, conv);
  if (!before || before.title_source === 'user' || before.title_source === 'system' || (before.title && !before.title_source)) return false;
  const next = title || before.title;
  const r = db.prepare("UPDATE agent_convs SET title = ?, title_source = CASE WHEN ? IS NULL THEN title_source ELSE 'auto' END, title_count = ? WHERE agent = ? AND conversation = ? AND (title_source IS NULL OR title_source = 'auto')")
    .run(next, title, count, agent, conv);
  const changed = r.changes > 0 && !!title && title !== before.title;
  if (changed) ctx.broadcast({ type: 'chat-convs', agent });
  return changed;
}
async function runTitle(k) {
  const i = k.lastIndexOf(':');
  const agent = k.slice(0, i);
  const conv = Number(k.slice(i + 1));
  const st = titleState(agent, conv);
  if (!st || !titleDue(st)) return;
  const msgs = db.prepare("SELECT role, text FROM chat_messages WHERE agent = ? AND conversation = ? AND role IN ('user', 'assistant') ORDER BY id").all(agent, conv);
  const raw = await askTitle(titlePrompt(msgs, st.source === 'auto' ? st.title : null));
  applyAutoTitle(agent, conv, sanitizeTitle(raw), st.count);
}
const titleQueue = keyedQueue(runTitle, 1);
