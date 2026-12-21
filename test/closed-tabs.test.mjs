import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.sessionStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
const deleted = [];
globalThis.fetch = async (url, o = {}) => { if (o.method === 'DELETE') deleted.push(url); return new Response('{}', { headers: { 'content-type': 'application/json' } }); };
const { pushClosed, readClosed, closedAgentPanes, MAX_CLOSED } = await import('../src/closedTabs.js');

test('the stack keeps the last closed tabs, newest last, a conversation only once', () => {
  for (let i = 1; i <= 12; i++) pushClosed({ kind: 'conv', agent: 'nami', conversation: i });
  pushClosed({ kind: 'conv', agent: 'nami', conversation: 3 });
  const l = readClosed();
  assert.equal(l.length, 12);
  assert.deepEqual(l.at(-1), { kind: 'conv', agent: 'nami', conversation: 3 });
});

test('past the limit the oldest go, and their agent tab rows are deleted', async () => {
  pushClosed({ kind: 'ws', ws: 'w1', index: 0, tab: { id: 't', panes: ['ag-abc', 'shell-x'], active: 'ag-abc' } });
  assert.deepEqual([...closedAgentPanes('w1')], ['ag-abc']);
  for (let i = 0; i < MAX_CLOSED; i++) pushClosed({ kind: 'conv', agent: 'git', conversation: 100 + i });
  assert.equal(readClosed().length, MAX_CLOSED);
  assert.equal(closedAgentPanes('w1').size, 0);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(deleted.some((u) => u.endsWith('/api/workspaces/w1/agent-tabs/abc')));
});
