import test from 'node:test';
import assert from 'node:assert/strict';

// A localStorage for Node, installed before the module reads it.
class Store {
  constructor() { this.m = new Map(); }
  get length() { return this.m.size; }
  key(i) { return [...this.m.keys()][i] ?? null; }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}
globalThis.localStorage = new Store();
const D = await import('../src/drafts.js');
const raw = (id) => localStorage.getItem(`agentik-draft:${id}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a draft is readable at once, written to storage after a short pause, one per conversation', async () => {
  D.updateDraft('agent:nami:1', { text: 'bonjour' });
  D.updateDraft('agent:nami:2', { text: 'autre conv' });
  assert.equal(D.readDraft('agent:nami:1').text, 'bonjour');
  assert.equal(raw('agent:nami:1'), null, 'not written on every keystroke');
  await wait(350);
  assert.equal(JSON.parse(raw('agent:nami:1')).text, 'bonjour');
  assert.equal(JSON.parse(raw('agent:nami:2')).text, 'autre conv');
  assert.equal(D.hasDraft('agent:nami:1'), true);
  assert.equal(D.hasDraft('agent:nami:3'), false);
});

test('attachments are kept with the text; flushDrafts writes pending drafts right away (page closing)', () => {
  const img = { path: '/tmp/a.png', name: 'a.png' };
  D.updateDraft('agent:git:4', (d) => ({ ...d, images: [...d.images, img] }));
  D.updateDraft('agent:git:4', (d) => ({ ...d, text: 'regarde ça' }));
  D.flushDrafts();
  assert.deepEqual(JSON.parse(raw('agent:git:4')), { text: 'regarde ça', images: [img], links: [], pastes: [], at: JSON.parse(raw('agent:git:4')).at });
});

test('sending clears the draft at once; an empty draft leaves nothing in storage', async () => {
  D.updateDraft('ws:abc', { text: 'réponse' });
  D.flushDrafts();
  D.clearDraft('ws:abc');
  assert.equal(raw('ws:abc'), null);
  assert.equal(D.readDraft('ws:abc').text, '');
  D.updateDraft('ws:def', { text: '   ' });
  await wait(350);
  assert.equal(raw('ws:def'), null);
});

test('another window: its draft is taken, unless one is being typed here (pending write)', () => {
  const seen = [];
  const off = D.onDraft((id, d, remote) => seen.push([id, d.text, remote]));
  D.onStorage({ key: 'agentik-draft:agent:nami:7', newValue: JSON.stringify({ text: 'tapé ailleurs', images: [] }) });
  assert.equal(D.readDraft('agent:nami:7').text, 'tapé ailleurs');
  assert.deepEqual(seen.at(-1), ['agent:nami:7', 'tapé ailleurs', true]);

  D.updateDraft('agent:nami:8', { text: 'en cours ici' });
  D.onStorage({ key: 'agentik-draft:agent:nami:8', newValue: JSON.stringify({ text: 'ancienne version', images: [] }) });
  assert.equal(D.readDraft('agent:nami:8').text, 'en cours ici');

  D.onStorage({ key: 'agentik-draft:agent:nami:7', newValue: null }); // sent from the other window
  assert.equal(D.readDraft('agent:nami:7').text, '');
  D.onStorage({ key: 'other-key', newValue: 'x' });
  off();
});

test('broken or month-old drafts are dropped', () => {
  localStorage.setItem('agentik-draft:old', JSON.stringify({ text: 'vieux', images: [], at: Date.now() - 31 * 86400e3 }));
  localStorage.setItem('agentik-draft:bad', '{oops');
  localStorage.setItem('agentik-draft:recent', JSON.stringify({ text: 'récent', images: [], at: Date.now() }));
  localStorage.setItem('agentik-theme', 'dark');
  D.pruneDrafts();
  assert.equal(raw('old'), null);
  assert.equal(raw('bad'), null);
  assert.notEqual(raw('recent'), null);
  assert.equal(localStorage.getItem('agentik-theme'), 'dark');
  assert.equal(D.readDraft('nothing-here').text, '');
});
