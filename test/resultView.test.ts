import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RowBlock, type Cell } from '../src/shared/codec.ts';
import type { ColumnInfo, QueryEvent } from '../src/worker/protocol.ts';
import { buildView, isShaped } from '../src/worker/resultView.ts';
import { QueryRecorder, ResultSpool } from '../src/worker/results.ts';

const unlimited = { maxRows: 10_000_000, maxBytes: 1 << 30 };
const KINDS = ['number', 'text', 'datetime'] as const;
const COLUMNS: ColumnInfo[] = [
  { name: 'id', type: 'int4', kind: 'number', nullable: false, isKey: true },
  { name: 'name', type: 'text', kind: 'text', nullable: true, isKey: false },
  { name: 'at', type: 'timestamp', kind: 'datetime', nullable: true, isKey: false },
];
const decode = (buffer: ArrayBuffer): Cell[][] => {
  const block = new RowBlock(buffer);
  return Array.from({ length: block.rows }, (_, r) => Array.from({ length: block.cols }, (_, c) => block.get(r, c)));
};
const spoolOf = (rows: Cell[][]): ResultSpool => {
  const spool = new ResultSpool(3, unlimited);
  for (const row of rows) spool.push(row);
  return spool;
};
const ROWS: Cell[][] = [
  ['10', 'pear', '2024-03-01'],
  ['9', 'Apple', null],
  ['100', null, '2024-01-15'],
  ['2', 'apple', '2024-02-01'],
  [null, 'Banana', '2023-12-31'],
];

test('numbers sort as numbers, not as text, and nulls go last either way', () => {
  const asc = buildView(spoolOf(ROWS), KINDS, { sort: [{ col: 0, desc: false }], find: '' });
  assert.deepEqual([...asc], [3, 1, 0, 2, 4]); // 2, 9, 10, 100, null
  const desc = buildView(spoolOf(ROWS), KINDS, { sort: [{ col: 0, desc: true }], find: '' });
  assert.deepEqual([...desc], [2, 0, 1, 3, 4]); // 100, 10, 9, 2, null
});

test('text sorts without caring about case, and equal values keep the order they came in', () => {
  const view = buildView(spoolOf(ROWS), KINDS, { sort: [{ col: 1, desc: false }], find: '' });
  assert.deepEqual([...view], [1, 3, 4, 0, 2]); // Apple, apple (as they came), Banana, pear, null
});

test('a second column breaks the ties of the first', () => {
  const rows: Cell[][] = [['1', 'b', '2'], ['1', 'a', '3'], ['0', 'z', '1'], ['1', 'a', '2']];
  const view = buildView(spoolOf(rows), KINDS, { sort: [{ col: 0, desc: false }, { col: 1, desc: true }], find: '' });
  assert.deepEqual([...view], [2, 0, 1, 3]);
});

test('the filter keeps the rows with the text in any cell, whatever its case, and can be sorted too', () => {
  const view = buildView(spoolOf(ROWS), KINDS, { sort: [], find: 'APPLE' });
  assert.deepEqual([...view], [1, 3]);
  assert.deepEqual([...buildView(spoolOf(ROWS), KINDS, { sort: [{ col: 0, desc: false }], find: '2024' })], [3, 0, 2]);
  assert.deepEqual([...buildView(spoolOf(ROWS), KINDS, { sort: [], find: 'nothing like this' })], []);
  assert.deepEqual([...buildView(spoolOf(ROWS), KINDS, { sort: [], find: '  ' })], [0, 1, 2, 3, 4], 'blanks filter nothing');
});

test('a column that is not there is ignored, and isShaped says when there is nothing to do', () => {
  assert.deepEqual([...buildView(spoolOf(ROWS), KINDS, { sort: [{ col: 9, desc: false }], find: '' })], [0, 1, 2, 3, 4]);
  assert.equal(isShaped({ sort: [], find: ' ' }), false);
  assert.equal(isShaped({ sort: [{ col: 0, desc: false }], find: '' }), true);
  assert.equal(isShaped({ sort: [], find: 'a' }), true);
});

test('it works across sealed chunks and the tail of a big result', () => {
  const rows: Cell[][] = Array.from({ length: 1000 }, (_, i) => [String(i), `row ${i % 10}`, null]);
  const spool = spoolOf(rows);
  const view = buildView(spool, KINDS, { sort: [{ col: 0, desc: true }], find: 'row 7' });
  assert.equal(view.length, 100);
  assert.equal(view[0], 997);
  assert.equal(view[99], 7);
  assert.deepEqual(spool.rowsAt(view, 0, 2), [['997', 'row 7', null], ['987', 'row 7', null]]);
  assert.deepEqual(spool.rowsAt(view, 98, 10).map((r) => r[0]), ['17', '7'], 'cut at the end of the view');
});

function recorder(rows: Cell[][]): QueryRecorder {
  const events: QueryEvent[] = [];
  const rec = new QueryRecorder({ maxRows: 1000, maxBytes: 1 << 20, maxCellChars: 4 }, (e) => events.push(e));
  rec.beginStatement(0, 'select');
  const set = rec.beginSet(COLUMNS);
  for (const row of rows) rec.addRow(set, row);
  return rec;
}

test('a recorder shows a set through its view only when asked, and a view needs the rows to have all arrived', () => {
  const rec = recorder(ROWS);
  assert.throws(() => rec.setView(0, { sort: [{ col: 0, desc: false }], find: '' }), /still arriving/);
  rec.endStatement();
  assert.equal(rec.setView(0, { sort: [{ col: 0, desc: false }], find: '' }), 5);
  assert.deepEqual(decode(rec.window(0, 0, 2, true)).map((r) => r[0]), ['2', '9']);
  assert.deepEqual(decode(rec.window(0, 0, 2)).map((r) => r[0]), ['10', '9'], 'not asked: as it came');
  assert.equal(rec.cell(0, 0, 1, true), 'apple', 'row 0 of the view is the row that sorts first');
  assert.equal(rec.cell(0, 1, 1, true), 'Apple');
  assert.deepEqual(rec.rowRange(0, 0, 1, true), [['2', 'apple', '2024-02-01']]);
  assert.throws(() => rec.cell(0, 9, 0, true), /No cell/);
});

test('values in a viewed window are cut like the others, and the whole value stays reachable', () => {
  const rec = recorder([['1', 'a very long value', null], ['2', 'short', null]]);
  rec.endStatement();
  assert.equal(rec.setView(0, { sort: [{ col: 0, desc: true }], find: '' }), 2);
  assert.deepEqual(decode(rec.window(0, 0, 2, true)), [['2', 'short', null], ['1', 'a ver', null]]);
  assert.equal(rec.cell(0, 1, 1, true), 'a very long value');
});

test('an empty spec puts the set back, and asking for a view that is gone is an error', () => {
  const rec = recorder(ROWS);
  rec.endStatement();
  assert.equal(rec.setView(0, { sort: [], find: 'apple' }), 2);
  assert.equal(rec.setView(0, { sort: [], find: '' }), 5);
  assert.throws(() => rec.window(0, 0, 5, true), /no longer sorted or filtered/);
  assert.equal(new RowBlock(rec.window(0, 0, 5)).rows, 5);
});
