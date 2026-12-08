// The three rings of the sidebar: tokens used today, projects at work, sessions at work. Pure functions,
// shared by the server (/api/usage/today) and the sidebar. Tests: test/stats.test.mjs.

// 950, 12,3k, 1,2M, 3,4 Md (French decimal comma).
export function compactCount(n) {
  n = Math.max(0, Math.round(Number(n) || 0));
  const fmt = (v, unit) => `${(v >= 10 ? Math.round(v) : Math.round(v * 10) / 10).toString().replace('.', ',')}${unit}`;
  if (n < 1000) return String(n);
  if (n < 1e6) return fmt(n / 1e3, 'k');
  if (n < 1e9) return fmt(n / 1e6, 'M');
  return fmt(n / 1e9, ' Md');
}

// Part of the ring that is filled, 0…1.
export const ratio = (value, of) => (of > 0 ? Math.min(1, Math.max(0, value / of)) : value > 0 ? 1 : 0);

// usage.report({ range: 2 }).daily → today's and yesterday's tokens (the last two days of the list).
export function todayFromDaily(daily = []) {
  const today = daily[daily.length - 1]?.tokens || 0;
  const yesterday = daily.length > 1 ? daily[daily.length - 2]?.tokens || 0 : 0;
  return { today, yesterday };
}

// Sessions at work = open sessions whose Claude is working; projects at work = projects with one of those.
export function pulse(workspaces = [], projects = []) {
  const open = workspaces.filter((w) => !w.archived);
  const running = open.filter((w) => w.status === 'working');
  const ids = new Set(projects.map((p) => p.id));
  const live = new Set(running.map((w) => w.project_id).filter((id) => id && ids.has(id)));
  return {
    sessions: { value: running.length, of: open.length },
    projects: { value: live.size, of: projects.length },
  };
}
