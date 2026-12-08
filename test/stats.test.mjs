import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compactCount, ratio, todayFromDaily, pulse } from '../src/stats.js';

test('compact token counts, French decimal comma', () => {
  assert.equal(compactCount(0), '0');
  assert.equal(compactCount(950), '950');
  assert.equal(compactCount(1234), '1,2k');
  assert.equal(compactCount(12_345), '12k');
  assert.equal(compactCount(1_234_567), '1,2M');
  assert.equal(compactCount(45_600_000), '46M');
  assert.equal(compactCount(3_400_000_000), '3,4 Md');
  assert.equal(compactCount(undefined), '0');
});

test('ring part: capped at 1, empty without a reference unless something happened', () => {
  assert.equal(ratio(1, 4), 0.25);
  assert.equal(ratio(10, 4), 1);
  assert.equal(ratio(0, 0), 0);
  assert.equal(ratio(5, 0), 1);
});

test("today's and yesterday's tokens are the last two days of the usage report", () => {
  assert.deepEqual(todayFromDaily([{ day: 'a', tokens: 300 }, { day: 'b', tokens: 120 }]), { today: 120, yesterday: 300 });
  assert.deepEqual(todayFromDaily([{ day: 'b', tokens: 7 }]), { today: 7, yesterday: 0 });
  assert.deepEqual(todayFromDaily([]), { today: 0, yesterday: 0 });
});

test('sessions at work = open working sessions; projects at work = projects with one of them', () => {
  const projects = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];
  const ws = [
    { id: 1, project_id: 'p1', status: 'working' },
    { id: 2, project_id: 'p1', status: 'working' },
    { id: 3, project_id: 'p2', status: 'review' },
    { id: 4, project_id: null, status: 'working' },
    { id: 5, project_id: 'p3', status: 'working', archived: true },
    { id: 6, project_id: 'gone', status: 'working' },
  ];
  assert.deepEqual(pulse(ws, projects), { sessions: { value: 4, of: 5 }, projects: { value: 1, of: 3 } });
  assert.deepEqual(pulse([], []), { sessions: { value: 0, of: 0 }, projects: { value: 0, of: 0 } });
});
