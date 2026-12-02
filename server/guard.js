// Sessions run in full auto (no permission prompt). This guard, called from the PreToolUse hook, refuses the few
// Bash commands that can't be undone: pushing to main/master, deploying to production, deleting outside the
// session's folder. The mission or a message from the user can lift a rule with a line like « AUTORISÉ: push main ».
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
// Same folder as db.js, without opening the database (the tests load this file alone).
const HUB_DIR = process.env.CLAUDE_HUB_DIR || path.join(os.homedir(), '.claude-hub');
const CONFIG = path.join(HUB_DIR, 'sessions.json');

// fullAuto: sessions launched by the app skip permission prompts. guard: the rules below (both on by default).
export function config() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch {}
  return { fullAuto: saved.fullAuto !== false, guard: saved.guard !== false };
}

export function setConfig(patch = {}) {
  const c = config();
  for (const k of ['fullAuto', 'guard']) if (patch[k] !== undefined) c[k] = !!patch[k];
  fs.mkdirSync(HUB_DIR, { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(c, null, 2) + '\n');
  return c;
}

// Full auto wins over an agent's own permissionMode (acceptEdits… would stop on a question); only a mode
// picked by the user for this very session goes first. A read-only agent (plan, e.g. Franky) runs in dontAsk:
// never a question, and nothing outside READONLY_TOOLS (see readOnlyArgs).
export function permissionMode(chosen, agentMode, fullAuto = config().fullAuto) {
  if (chosen) return chosen;
  if (!fullAuto) return agentMode || null;
  return agentMode === 'plan' ? 'dontAsk' : 'bypassPermissions';
}

export const isReadOnly = (agent) => agent?.permissionMode === 'plan';
const READ_GIT = ['diff', 'log', 'status', 'show', 'blame'];
const READ_CMDS = ['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg'];
export const READONLY_TOOLS = ['Read', 'Glob', 'Grep', ...READ_GIT.map((c) => `Bash(git ${c}:*)`), ...READ_CMDS.map((c) => `Bash(${c}:*)`)];
// Tools for a read-only agent: reading only, and no tool that writes (dontAsk refuses the rest without asking).
export const readOnlyArgs = () => ['--allowedTools', ...READONLY_TOOLS, '--disallowedTools', 'Edit', 'Write', 'NotebookEdit', 'MultiEdit'];

// Read-only agents, second lock in the hook: only reading commands, no redirection into a file.
function writesSomething(p, args, words) {
  if (words.some((w) => w.includes('>') && !/^\d?>(\/dev\/null|&\d)$/.test(w) && w !== '>&2')) return 'redirection vers un fichier';
  if (p === 'git' ? !READ_GIT.includes(args[0]) || args.some((a) => a.startsWith('--output')) : !READ_CMDS.includes(p)) return `commande ${[p, ...(p === 'git' ? args.slice(0, 1) : [])].join(' ')}`;
  return null;
}

// Settings that go with full auto: without it Claude Code asks once to accept bypassPermissions, and waits there.
export const NO_BYPASS_WARNING = { skipDangerousModePermissionPrompt: true };

// A PreToolUse hook on Bash that asks the server's guard (url: the route answering with deny or nothing).
export const guardHook = (url) => ({ PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `curl -s -m 3 -X POST -H 'Content-Type: application/json' --data-binary @- ${url} 2>/dev/null || true` }] }] });

// ---------- authorizations ----------
const GRANTS = {
  push: { line: 'AUTORISÉ: push main', re: /\bpush\b.*\b(main|master)\b/ },
  deploy: { line: 'AUTORISÉ: deploy prod', re: /\b(deploy|d[ée]ploi\w*|publish|publication)\b.*\bprod/ },
  delete: { line: 'AUTORISÉ: suppression', re: /\b(suppression|supprimer|delete|rm)\b/ },
};

// Grants found in the instructions (mission, messages): lines starting with « AUTORISÉ: » (accent and case optional).
export function grantsOf(texts) {
  const out = new Set();
  for (const t of texts) {
    for (const m of String(t || '').matchAll(/^[\s>*_-]*autoris[ée]e?s?\s*:\s*(.+)$/gim)) {
      const what = m[1].toLowerCase();
      for (const [k, g] of Object.entries(GRANTS)) if (g.re.test(what)) out.add(k);
    }
  }
  return out;
}

// ---------- shell parsing ----------
// Words of a command line, split into simple commands at ; & | && || newlines, ( ) and $( ` .
// Quotes are honored; good enough for the commands agents write, not a full shell parser.
export function commandsOf(line) {
  const cmds = [];
  let words = [];
  let w = null;
  const endWord = () => { if (w !== null) words.push(w); w = null; };
  const endCmd = () => { endWord(); if (words.length) cmds.push(words); words = []; };
  const s = String(line || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      w = (w ?? '') + s.slice(i + 1, j < 0 ? s.length : j);
      i = j < 0 ? s.length : j;
    } else if (c === '"') {
      let j = i + 1;
      let v = '';
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && j + 1 < s.length) { v += s[j + 1]; j += 2; } else v += s[j++];
      }
      w = (w ?? '') + v;
      i = j;
    } else if (c === '\\' && i + 1 < s.length) {
      if (s[i + 1] !== '\n') w = (w ?? '') + s[i + 1];
      i++;
    } else if (c === '#' && w === null) {
      while (i < s.length && s[i] !== '\n') i++;
      endCmd();
    } else if (/[;&|()\n`]/.test(c) || (c === '$' && s[i + 1] === '(')) {
      if (c === '$') i++;
      endCmd();
    } else if (/\s/.test(c)) endWord();
    else w = (w ?? '') + c;
  }
  endCmd();
  return cmds;
}

const WRAPPERS = new Set(['sudo', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'env', 'xargs', 'caffeinate']);
const RUNNERS = { npx: 1, bunx: 1, pnpx: 1, pnpm: ['dlx', 'exec'], yarn: ['dlx', 'exec'], npm: ['exec'], bun: ['x'] };

// Drops env assignments and wrappers (sudo, npx…) to get the real program and its arguments.
function unwrap(words) {
  let a = [...words];
  for (let guard = 0; guard < 10 && a.length; guard++) {
    const p = path.basename(a[0]);
    if (/^\w+=/.test(a[0])) a.shift();
    else if (WRAPPERS.has(p)) { a.shift(); while (a[0]?.startsWith('-')) a.shift(); }
    else if (RUNNERS[p] === 1) { a.shift(); while (a[0]?.startsWith('-')) a.shift(); }
    else if (Array.isArray(RUNNERS[p]) && RUNNERS[p].includes(a[1])) { a.splice(0, 2); while (a[0]?.startsWith('-')) a.shift(); }
    else break;
  }
  return a;
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish']);

// ---------- rules ----------
const isMain = (ref) => /^(refs\/heads\/)?(main|master)$/.test(ref);

// git push: refuses a refspec whose target is main/master, --all/--mirror, and a bare push from main.
function pushesMain(args, branch) {
  const git = [];
  let i = 0;
  // git's own options before the subcommand (-C dir, -c k=v, --git-dir=…).
  while (i < args.length && args[i].startsWith('-')) { if (['-C', '-c', '--git-dir', '--work-tree'].includes(args[i])) i++; i++; }
  if (args[i] !== 'push') return null;
  const rest = args.slice(i + 1);
  if (rest.some((a) => a === '--all' || a === '--mirror' || a === '--branches')) return 'git push --all/--mirror (pousse aussi main)';
  const pos = [];
  for (let k = 0; k < rest.length; k++) {
    const a = rest[k];
    if (['-o', '--push-option', '--repo', '--receive-pack', '--exec'].includes(a)) { k++; continue; }
    if (a.startsWith('-')) continue;
    pos.push(a);
  }
  const refs = pos.slice(1);
  const current = branch && branch !== 'HEAD' ? branch : null;
  for (const r of refs) {
    const spec = r.replace(/^\+/, '');
    const dst = spec.includes(':') ? spec.slice(spec.lastIndexOf(':') + 1) : spec;
    const target = dst === 'HEAD' || dst === '@' ? current : dst;
    if (target && isMain(target)) return `git push vers ${target.replace('refs/heads/', '')}`;
  }
  if (!refs.length && current && isMain(current)) return `git push depuis la branche ${current}`;
  return null;
}

// Production deploys and package publishing.
function deploysProd(p, args) {
  const has = (...f) => args.some((a) => f.includes(a) || f.some((x) => a.startsWith(`${x}=`)));
  if (p === 'vercel' && (has('--prod', '--production') || ['promote', 'rollback', 'alias'].includes(args[0]))) return 'déploiement Vercel en production';
  if (p === 'netlify' && args[0] === 'deploy' && has('--prod', '--prodIfUnlocked', '--prod-if-unlocked')) return 'déploiement Netlify en production';
  if (p === 'firebase' && args[0] === 'deploy') return 'déploiement Firebase';
  if (p === 'wrangler' && (['deploy', 'publish'].includes(args[0]) || (args[0] === 'pages' && args[1] === 'deploy'))) return 'déploiement Cloudflare';
  if ((p === 'fly' || p === 'flyctl') && args[0] === 'deploy') return 'déploiement Fly.io';
  if (['npm', 'pnpm', 'yarn'].includes(p) && args[0] === 'publish') return `publication du paquet (${p} publish)`;
  if (p === 'gh' && args[0] === 'release' && args[1] === 'create') return 'publication d\'une release GitHub';
  return null;
}

function inside(p, dir) {
  const rel = path.relative(dir, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
const TMP = [...new Set(['/tmp', '/private/tmp', real(os.tmpdir()), os.tmpdir()])];

// A path the command deletes, resolved against the current folder; null if it can't be known (variables).
function resolve(arg, dir, home) {
  let a = arg.replace(/^~(?=\/|$)/, home).replace(/\$\{?HOME\}?/g, home).replace(/\$\{?(PWD)\}?/g, dir).replace(/\$\{?TMPDIR\}?/g, os.tmpdir());
  if (/\$/.test(a)) return null;
  return path.resolve(dir, a);
}

// Where deletion is fine: the session's folder (not the folder itself) and the temp folders.
// find may start from the folder itself: it deletes what matches below it.
function deletable(p, cwd, rootOk = false) {
  const r = real(p);
  if (TMP.some((t) => inside(r, t) && (rootOk || r !== t))) return true;
  const root = real(cwd);
  return inside(r, root) && (rootOk || r !== root);
}

const DELETERS = new Set(['rm', 'rmdir', 'unlink', 'trash', 'shred', 'srm']);

function deletesOutside(p, args, dir, cwd, home) {
  let targets = null;
  const isFind = p === 'find';
  if (DELETERS.has(p)) {
    const end = args.indexOf('--');
    targets = end < 0 ? args.filter((a) => !a.startsWith('-')) : [...args.slice(0, end).filter((a) => !a.startsWith('-')), ...args.slice(end + 1)];
  } else if (p === 'find' && args.some((a) => a === '-delete' || ((a === '-exec' || a === '-execdir') && /(^|\/)(rm|unlink)$/.test(args[args.indexOf(a) + 1] || '')))) {
    const roots = [];
    for (const a of args) { if (a.startsWith('-') || a === '!' || a === '(') break; roots.push(a); }
    targets = roots.length ? roots : ['.'];
  } else if (p === 'git' && args.includes('rm')) return null; // git rm stays in the repo and is versioned
  if (!targets) return null;
  for (const t of targets) {
    const r = resolve(t, dir, home);
    if (!r) return `suppression d'un chemin non vérifiable (${t}) : écris le chemin en clair`;
    if (!deletable(r, cwd, isFind)) return `suppression hors du dossier de la session (${r})`;
  }
  return null;
}

// Reason to refuse a Bash command, or null. ctx: { cwd (shell's folder), root (session's folder, default cwd), branch, grants: Set, home }.
export function checkCommand(command, { cwd, root = cwd, branch = null, grants = new Set(), home = os.homedir(), readOnly = false } = {}, depth = 0) {
  let dir = cwd;
  for (const words of commandsOf(command)) {
    const a = unwrap(words);
    if (!a.length) continue;
    const p = path.basename(a[0]);
    const args = a.slice(1);
    if (p === 'cd') { const r = resolve(args[0] || home, dir, home); if (r) dir = r; continue; }
    if (readOnly) {
      const w = writesSomething(p, args, words);
      if (w) return `[Agentik] Garde-fou : tu es un agent en lecture seule, ${w} refusée. Tu ne peux que lire (Read, Grep, Glob, git diff/log/status/show/blame, ls, cat, head, tail, wc, grep, rg). Ne modifie rien : signale plutôt ce qu'il faudrait changer.`;
      continue;
    }
    if (SHELLS.has(p) || p === 'eval') {
      const k = p === 'eval' ? 0 : args.indexOf('-c');
      const inner = p === 'eval' ? args.join(' ') : k >= 0 ? args[k + 1] : null;
      if (inner && depth < 3) {
        const r = checkCommand(inner, { cwd: dir, root, branch, grants, home }, depth + 1);
        if (r) return r;
      }
      continue;
    }
    if (p === 'git' && !grants.has('push')) {
      const r = pushesMain(args, branch);
      if (r) return refusal(r, 'push');
    }
    if (!grants.has('deploy')) {
      const r = deploysProd(p, args);
      if (r) return refusal(r, 'deploy');
    }
    if (!grants.has('delete')) {
      const r = deletesOutside(p, args, dir, root, home);
      if (r) return refusal(r, 'delete');
    }
  }
  return null;
}

function refusal(what, grant) {
  return `[Agentik] Garde-fou : ${what}, refusé car irréversible. N'essaie pas de le contourner (autre commande, script, autre outil). `
    + `Arrête-toi ici et signale-le dans ta réponse : si c'est voulu, l'utilisateur te renverra une consigne contenant la ligne « ${GRANTS[grant].line} ».`;
}
