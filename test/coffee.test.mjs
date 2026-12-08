import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { makeCoffee, ARGS } from '../server/coffee.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coffee-'));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (f, ms = 3000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 20)); } return true; };

// A fake spawn that records calls and returns controllable children.
function fakeSpawn() {
  const calls = [];
  const spawn = (bin, args) => {
    const c = new EventEmitter();
    c.killed = false;
    c.kill = (sig) => { c.killed = sig; setImmediate(() => c.emit('exit', null, sig)); return true; };
    calls.push({ bin, args, child: c });
    return c;
  };
  return { spawn, calls };
}

test('off by default, nothing launched', () => {
  const dir = tmp(), f = fakeSpawn();
  const c = makeCoffee({ file: path.join(dir, 'coffee.json'), spawn: f.spawn, platform: 'darwin', pid: 42 });
  assert.deepEqual(c.init(), { on: false, active: false, available: true, error: null });
  assert.equal(f.calls.length, 0);
});

test('turning it on launches one caffeinate -dimsu -w <hub pid>, saves the choice; off kills it', () => {
  const dir = tmp(), f = fakeSpawn(), file = path.join(dir, 'coffee.json');
  const changes = [];
  const c = makeCoffee({ file, spawn: f.spawn, platform: 'darwin', pid: 42, onChange: (s) => changes.push(s) });
  const s = c.set(true);
  assert.equal(s.on, true);
  assert.equal(s.active, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].bin, '/usr/bin/caffeinate');
  assert.deepEqual(f.calls[0].args, [...ARGS, '-w', '42']);
  assert.deepEqual(ARGS, ['-dimsu']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).on, true);
  c.set(true); // already on: still one process
  assert.equal(f.calls.length, 1);
  const off = c.set(false);
  assert.equal(f.calls[0].child.killed, 'SIGTERM');
  assert.equal(off.on, false);
  assert.equal(off.active, false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).on, false);
  assert.equal(changes.length, 3);
});

test('the saved choice comes back when the hub starts again', () => {
  const dir = tmp(), file = path.join(dir, 'coffee.json');
  makeCoffee({ file, spawn: fakeSpawn().spawn, platform: 'darwin' }).set(true);
  const f = fakeSpawn();
  const again = makeCoffee({ file, spawn: f.spawn, platform: 'darwin' });
  assert.equal(again.init().active, true);
  assert.equal(f.calls.length, 1);
});

test('shutdown kills the process but keeps the choice', () => {
  const dir = tmp(), f = fakeSpawn(), file = path.join(dir, 'coffee.json');
  const c = makeCoffee({ file, spawn: f.spawn, platform: 'darwin' });
  c.set(true);
  c.shutdown();
  assert.equal(f.calls[0].child.killed, 'SIGTERM');
  assert.equal(c.state().active, false);
  assert.equal(c.state().on, true);
});

test('an unexpected exit is reported, a missing binary too', () => {
  const dir = tmp(), f = fakeSpawn();
  const c = makeCoffee({ file: path.join(dir, 'coffee.json'), spawn: f.spawn, platform: 'darwin' });
  c.set(true);
  f.calls[0].child.emit('exit', 1, null);
  assert.equal(c.state().active, false);
  assert.match(c.state().error, /code 1/);
  c.set(false);
  const bad = makeCoffee({ file: path.join(dir, 'b.json'), bin: path.join(dir, 'nope'), platform: 'darwin' });
  bad.set(true);
  return waitFor(() => bad.state().error).then((ok) => { assert.ok(ok); assert.equal(bad.state().active, false); });
});

test('refused outside macOS', () => {
  const dir = tmp(), f = fakeSpawn();
  const c = makeCoffee({ file: path.join(dir, 'coffee.json'), spawn: f.spawn, platform: 'linux' });
  assert.equal(c.state().available, false);
  assert.throws(() => c.set(true), (e) => e.status === 409);
  assert.equal(f.calls.length, 0);
});

test('a real process: started once, gone after off, no orphan', async () => {
  const dir = tmp(), bin = path.join(dir, 'fake-caffeinate');
  fs.writeFileSync(bin, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const spawned = [];
  // Read the pid through a wrapped spawn.
  const { spawn } = await import('node:child_process');
  const c2 = makeCoffee({ file: path.join(dir, 'c2.json'), bin, platform: 'darwin', spawn: (...a) => { const p = spawn(...a); spawned.push(p); return p; } });
  c2.set(true);
  assert.equal(spawned.length, 1);
  const pid = spawned[0].pid;
  assert.ok(alive(pid));
  c2.set(false);
  assert.ok(await waitFor(() => !alive(pid)), 'caffeinate still alive after off');
});

test('the real caffeinate exits by itself when the process it watches is gone (-w)', { skip: process.platform !== 'darwin' || !fs.existsSync('/usr/bin/caffeinate') }, async () => {
  const { spawn } = await import('node:child_process');
  const watched = spawn('/bin/sleep', ['0.3'], { stdio: 'ignore' });
  const dir = tmp(), spawned = [];
  const c = makeCoffee({ file: path.join(dir, 'coffee.json'), platform: 'darwin', pid: watched.pid, spawn: (...a) => { const p = spawn(...a); spawned.push(p); return p; } });
  c.set(true);
  const pid = spawned[0].pid;
  assert.ok(await waitFor(() => !alive(pid), 5000), 'caffeinate outlived the watched process');
});
