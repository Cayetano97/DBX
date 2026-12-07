import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_SORT_COLUMNS } from '../src/shared/view.ts';
import type { SortKey } from '../src/worker/protocol.ts';
import { clickSort, removeSort, sortBy, sortMarks, sortSummary } from '../src/webview/table/sort.ts';

const asc = (column: string): SortKey => ({ column, desc: false });
const desc = (column: string): SortKey => ({ column, desc: true });

test('a plain click goes ascending, descending, and back to nothing', () => {
  let sort = clickSort([], 'name', false);
  assert.deepEqual(sort, [asc('name')]);
  sort = clickSort(sort, 'name', false);
  assert.deepEqual(sort, [desc('name')]);
  sort = clickSort(sort, 'name', false);
  assert.deepEqual(sort, []);
});

test('a plain click on another column replaces the sort', () => {
  assert.deepEqual(clickSort([asc('a'), desc('b')], 'c', false), [asc('c')]);
  // from a sort of several, a click on one of its columns starts over with that one
  assert.deepEqual(clickSort([asc('a'), desc('b')], 'b', false), [asc('b')]);
  assert.deepEqual(clickSort([asc('a'), desc('b')], 'a', false), [asc('a')]);
});

test('Shift keeps the others: add, turn around, take out', () => {
  let sort = clickSort([asc('a')], 'b', true);
  assert.deepEqual(sort, [asc('a'), asc('b')]);
  sort = clickSort(sort, 'a', true);
  assert.deepEqual(sort, [desc('a'), asc('b')], 'ascending turns descending in place');
  sort = clickSort(sort, 'a', true);
  assert.deepEqual(sort, [asc('b')], 'descending takes it out');
  assert.deepEqual(clickSort([], 'x', true), [asc('x')]);
});

test('the sort is never changed in place, and never has more columns than the server takes', () => {
  const before: SortKey[] = [asc('a'), asc('b')];
  const snapshot = JSON.stringify(before);
  clickSort(before, 'a', true);
  clickSort(before, 'c', true);
  sortBy(before, 'a', true, true);
  removeSort(before, 'a');
  assert.equal(JSON.stringify(before), snapshot);
  const full = Array.from({ length: MAX_SORT_COLUMNS }, (_, i) => asc(`c${i}`));
  assert.equal(clickSort(full, 'extra', true).length, MAX_SORT_COLUMNS);
  assert.equal(sortBy(full, 'extra', false, true).length, MAX_SORT_COLUMNS);
});

test('choosing a direction from a menu or a key', () => {
  assert.deepEqual(sortBy([asc('a'), asc('b')], 'c', true, false), [desc('c')]);
  assert.deepEqual(sortBy([asc('a')], 'b', true, true), [asc('a'), desc('b')]);
  assert.deepEqual(sortBy([asc('a'), asc('b')], 'a', true, true), [desc('a'), asc('b')], 'a column already in the sort keeps its place');
  assert.deepEqual(sortBy([asc('a'), desc('b')], 'b', false, true), [asc('a'), asc('b')]);
  assert.deepEqual(removeSort([asc('a'), desc('b'), asc('c')], 'b'), [asc('a'), asc('c')]);
  assert.deepEqual(removeSort([asc('a')], 'zzz'), [asc('a')]);
});

test('what the headers show', () => {
  const names = ['id', 'name', 'born'];
  const indexOf = (column: string): number => names.indexOf(column);
  assert.deepEqual([...sortMarks([desc('born'), asc('id')], indexOf)], [
    [2, { desc: true, rank: 1 }],
    [0, { desc: false, rank: 2 }],
  ]);
  assert.equal(sortMarks([asc('gone')], indexOf).size, 0, 'a column the table does not have is not marked');
  assert.equal(sortMarks([], indexOf).size, 0);
});

test('the sort in words, for a screen reader', () => {
  assert.equal(sortSummary([]), 'not sorted');
  assert.equal(sortSummary([asc('name')]), 'sorted by name ascending');
  assert.equal(sortSummary([desc('born'), asc('id')]), 'sorted by born descending, id ascending');
});
