import test from 'node:test';
import assert from 'node:assert/strict';
import { moveId, sortByOrder, mergeOrder } from '../src/tabOrder.js';

test('a dragged tab lands before or after the target', () => {
  assert.deepEqual(moveId([1, 2, 3, 4], 4, 2), [1, 4, 2, 3]);
  assert.deepEqual(moveId([1, 2, 3, 4], 1, 3, true), [2, 3, 1, 4]);
  assert.deepEqual(moveId([1, 2, 3], 2, 2), [1, 2, 3]);
  assert.deepEqual(moveId([1, 2, 3], 9, 2), [1, 2, 3]);
});

test('tabs follow the saved order, unknown (new) ones at the end', () => {
  const items = [1, 2, 3, 5].map((n) => ({ n }));
  assert.deepEqual(sortByOrder(items, [3, 1, 4, 2], (x) => x.n).map((x) => x.n), [3, 1, 2, 5]);
  assert.deepEqual(sortByOrder(items, [], (x) => x.n).map((x) => x.n), [1, 2, 3, 5]);
});

test('closed conversations keep their slot, so a reopened one comes back at its place', () => {
  // saved 3 1 4 2 ; 4 is closed ; user drags 2 first among the open ones
  const saved = mergeOrder([3, 1, 4, 2], [2, 3, 1], [1, 2, 3, 4]);
  assert.deepEqual(saved, [2, 3, 4, 1]);
  // 4 reopened → between 3 and 1
  assert.deepEqual(sortByOrder([1, 2, 3, 4].map((n) => ({ n })), saved, (x) => x.n).map((x) => x.n), [2, 3, 4, 1]);
  // deleted conversations leave, new open ones are added
  assert.deepEqual(mergeOrder([3, 9, 1], [1, 3, 7], [1, 3, 7]), [1, 3, 7]);
});
