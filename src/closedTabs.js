// ⌘⇧T (Ctrl+Shift+T elsewhere), like Chrome: reopen the last closed tab, again and again down the stack.
// One stack per window (sessionStorage: survives a reload, not shared with the other windows).
//   { kind: 'conv', agent, conversation }           agent chat conversation (reopens at its place: tabs are sorted by number)
//   { kind: 'ws', ws, index, tab: { id, panes, active } }   workspace tab, put back at `index`
// Workspace agent tabs (ag-<id>) keep their server row while they sit in the stack, so they resume their
// conversation; the row is deleted when the entry falls off the stack.
import { api } from './api.js';

const KEY = 'agentik-closed-tabs';
export const MAX_CLOSED = 25;

export function readClosed() {
  try { const v = JSON.parse(sessionStorage.getItem(KEY)); return Array.isArray(v) ? v : []; } catch { return []; }
}
const write = (list) => { try { sessionStorage.setItem(KEY, JSON.stringify(list)); } catch {} };

const agentPanes = (e) => (e?.kind === 'ws' ? e.tab.panes.filter((p) => p.startsWith('ag-')) : []);
export const dropAgentTab = (wsId, pane) => api.del(`/api/workspaces/${wsId}/agent-tabs/${pane.slice(3)}`).catch(() => {});

export function pushClosed(entry) {
  const list = readClosed().filter((e) => !(e.kind === 'conv' && entry.kind === 'conv' && e.agent === entry.agent && e.conversation === entry.conversation));
  list.push(entry);
  const evicted = list.splice(0, Math.max(0, list.length - MAX_CLOSED));
  write(list);
  for (const e of evicted) for (const p of agentPanes(e)) dropAgentTab(e.ws, p);
}

// Agent tab panes of a workspace that are waiting in the stack (their server row must stay).
export const closedAgentPanes = (wsId) => new Set(readClosed().filter((e) => e.ws === wsId).flatMap(agentPanes));

export const tabsKey = (wsId) => `tabs:${wsId}`;

// Pops entries until one can be reopened. `workspaces`: the live list, to skip archived or deleted ones.
export async function reopenClosed({ workspaces = [] } = {}) {
  for (let list = readClosed(); list.length; list = readClosed()) {
    const e = list.pop();
    write(list);
    try {
      if (e.kind === 'conv') {
        await api.patch(`/api/agents/${e.agent}/conversations/${e.conversation}`, { open: true });
        location.hash = `#/agent/${e.agent}/${e.conversation}`;
        return e;
      }
      if (e.kind === 'ws') {
        const w = workspaces.find((x) => x.id === e.ws);
        if (!w || w.archived) { for (const p of agentPanes(e)) dropAgentTab(e.ws, p); continue; }
        let state;
        try { state = JSON.parse(localStorage.getItem(tabsKey(e.ws))); } catch {}
        if (!state?.tabs) state = { tabs: [], active: null };
        if (!state.tabs.some((t) => t.id === e.tab.id)) state.tabs.splice(Math.min(e.index, state.tabs.length), 0, e.tab);
        state.active = e.tab.id;
        localStorage.setItem(tabsKey(e.ws), JSON.stringify(state));
        dispatchEvent(new CustomEvent('agentik:tabs-changed', { detail: { ws: e.ws } }));
        location.hash = `#/ws/${e.ws}`;
        return e;
      }
    } catch { /* conversation gone: try the next one */ }
  }
  return null;
}
