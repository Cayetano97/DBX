import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hideColumn, isHidden, moveBy, moveColumn, resolveLayout, sameLayout, shownIndexes, shownNames, showAll, showColumn, type ColumnLayout } from '../src/webview/table/layout.ts';

const NAMES = ['a', 'b', 'c', 'd', 'e'];
const fresh = (): ColumnLayout => resolveLayout(NAMES);

test('a table nobody has arranged shows its columns as they are', () => {
  const layout = fresh();
  assert.deepEqual(layout, { order: NAMES, hidden: [] });
  assert.deepEqual(shownIndexes(NAMES, layout), [0, 1, 2, 3, 4]);
});

test('a saved layout is read against the columns the table has now', () => {
  // `x` is gone, `e` is new (it comes last and is shown), `c` stays hidden
  const layout = resolveLayout(['a', 'b', 'c', 'e'], { order: ['c', 'x', 'a', 'b'], hidden: ['c', 'x'] });
  assert.deepEqual(layout, { order: ['c', 'a', 'b', 'e'], hidden: ['c'] });
  assert.deepEqual(shownNames(layout), ['a', 'b', 'e']);
  assert.deepEqual(shownIndexes(['a', 'b', 'c', 'e'], layout), [0, 1, 3]);
  // repeated names are one
  assert.deepEqual(resolveLayout(NAMES, { order: ['b', 'b', 'a'], hidden: ['d', 'd'] }), { order: ['b', 'a', 'c', 'd', 'e'], hidden: ['d'] });
});

test('every column hidden is not a layout: they are all shown', () => {
  assert.deepEqual(resolveLayout(['a', 'b'], { order: ['a', 'b'], hidden: ['a', 'b'] }), { order: ['a', 'b'], hidden: [] });
  assert.deepEqual(resolveLayout(['a', 'b'], { hidden: ['a', 'b', 'gone'] }), { order: ['a', 'b'], hidden: [] });
});

test('hiding and showing, and the one column that cannot be hidden', () => {
  let layout = hideColumn(fresh(), 'b');
  assert.deepEqual(shownNames(layout), ['a', 'c', 'd', 'e']);
  assert.equal(isHidden(layout, 'b'), true);
  assert.equal(hideColumn(layout, 'b'), layout, 'hiding what is hidden changes nothing');
  assert.equal(hideColumn(layout, 'nope'), layout);
  layout = showColumn(layout, 'b');
  assert.deepEqual(layout, fresh());
  assert.equal(showColumn(layout, 'b'), layout);
  layout = hideColumn(hideColumn(hideColumn(hideColumn(fresh(), 'a'), 'b'), 'c'), 'd');
  assert.deepEqual(shownNames(layout), ['e']);
  assert.equal(hideColumn(layout, 'e'), layout, 'the last shown column stays');
  assert.deepEqual(showAll(layout), fresh());
  assert.equal(showAll(fresh()).hidden.length, 0);
});

test('moving a column to a place among the shown ones', () => {
  const order = (layout: ColumnLayout): string => shownNames(layout).join('');
  assert.equal(order(moveColumn(fresh(), 'a', 2)), 'bcade', 'two columns come before it afterwards');
  assert.equal(order(moveColumn(fresh(), 'e', 0)), 'eabcd');
  assert.equal(order(moveColumn(fresh(), 'c', 4)), 'abdec', 'at the end');
  assert.equal(order(moveColumn(fresh(), 'c', 99)), 'abdec', 'past the end is the end');
  assert.equal(order(moveColumn(fresh(), 'c', -3)), 'cabde', 'before the start is the start');
  assert.deepEqual(moveColumn(fresh(), 'c', 2), fresh(), 'to where it is: nothing changes');
  assert.equal(moveColumn(fresh(), 'nope', 1).order.join(''), 'abcde');
});

test('hidden columns keep their neighbours when others move', () => {
  // b is hidden, between a and c
  const start = hideColumn(fresh(), 'b');
  const moved = moveColumn(start, 'a', 1); // shown: c a d e
  assert.deepEqual(shownNames(moved), ['c', 'a', 'd', 'e']);
  // b did not move: it is still in front of c, and showing it puts it there
  assert.deepEqual(shownNames(showColumn(moved, 'b')), ['b', 'c', 'a', 'd', 'e']);
  // a hidden column is not moved, and does not get in the way of the place that was asked for
  assert.deepEqual(shownNames(moveColumn(start, 'd', 1)), ['a', 'd', 'c', 'e']);
  assert.deepEqual(shownNames(moveColumn(hideColumn(fresh(), 'e'), 'a', 3)), ['b', 'c', 'd', 'a']);
  assert.deepEqual(moveColumn(hideColumn(fresh(), 'e'), 'a', 3).order, ['b', 'c', 'd', 'a', 'e']);
});

test('one place to the left or right', () => {
  const layout = hideColumn(fresh(), 'c');
  assert.deepEqual(shownNames(moveBy(layout, 'd', -1)), ['a', 'd', 'b', 'e']);
  assert.deepEqual(shownNames(moveBy(layout, 'b', 1)), ['a', 'd', 'b', 'e']);
  assert.equal(moveBy(layout, 'a', -1), layout, 'the first cannot go further left');
  assert.deepEqual(moveBy(layout, 'e', 1), layout, 'nor the last further right');
  assert.equal(moveBy(layout, 'c', 1), layout, 'a hidden column is not moved');
});

test('layouts are compared by what they show', () => {
  assert.equal(sameLayout(fresh(), fresh()), true);
  assert.equal(sameLayout(fresh(), hideColumn(fresh(), 'a')), false);
  assert.equal(sameLayout(fresh(), moveColumn(fresh(), 'a', 1)), false);
  assert.equal(sameLayout({ order: ['a', 'b'], hidden: ['a'] }, { order: ['a', 'b'], hidden: ['a'] }), true);
});
