// Coffee mode: keeps the Mac awake (no system sleep, no idle sleep, no display sleep) so the agents and the
// sessions keep running. One `caffeinate -dimsu -w <hub pid>` process at most: killed when the mode is turned
// off or the hub stops, and `-w` makes it exit by itself if the hub dies without cleaning up (no orphan).
// The choice is saved in coffee.json and applied again when the hub starts.
import fs from 'node:fs';
import { spawn as nodeSpawn } from 'node:child_process';

export const CAFFEINATE = '/usr/bin/caffeinate';
export const ARGS = ['-dimsu'];

export function makeCoffee({ file, bin = CAFFEINATE, spawn = nodeSpawn, platform = process.platform, pid = process.pid, onChange = () => {} } = {}) {
  let child = null;
  let error = null;
  const available = platform === 'darwin';

  const saved = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).on === true; } catch { return false; } };
  const save = (on) => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ on }, null, 2));
    fs.renameSync(tmp, file);
  };
  const state = () => ({ on: saved(), active: !!child, available, error });

  function start() {
    if (child || !available) return;
    error = null;
    let c;
    try {
      c = spawn(bin, [...ARGS, '-w', String(pid)], { stdio: 'ignore' });
    } catch (e) { error = e.message; return; }
    child = c;
    c.on('error', (e) => { error = e.message; if (child === c) child = null; onChange(state()); });
    c.on('exit', (code, signal) => {
      if (child !== c) return; // stopped on purpose
      child = null;
      error = `caffeinate s'est arrêté (${signal || `code ${code}`})`;
      onChange(state());
    });
  }

  function stop() {
    const c = child;
    child = null;
    if (c) try { c.kill('SIGTERM'); } catch {}
  }

  return {
    state,
    // On hub start: back on if it was on.
    init() { if (saved()) start(); return state(); },
    set(on) {
      on = !!on;
      if (on && !available) throw Object.assign(new Error('Le Coffee mode ne marche que sur macOS.'), { status: 409 });
      save(on);
      if (on) start(); else stop();
      const s = state();
      onChange(s);
      return s;
    },
    // On hub stop: kill the process, keep the saved choice.
    shutdown: stop,
  };
}
