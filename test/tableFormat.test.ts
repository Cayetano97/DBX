import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_COPY_ROWS, parseRowNumber, toTsv } from '../src/webview/table/copy.ts';
import { autosizeWidths, columnView, isTruncated, makeFormatter, MAX_WIDTH } from '../src/webview/table/format.ts';
import type { ColumnInfo } from '../src/worker/protocol.ts';

test('values are made to fit on one line', () => {
  const text = makeFormatter('text', 20);
  assert.equal(text('plain'), 'plain');
  assert.equal(text('a\nb'), 'a↵b');
  assert.equal(text('a\r\nb\rc'), 'a↵b↵c');
  assert.equal(text('a\tb'), 'a⇥b');
  assert.equal(text('x'.repeat(21)), `${'x'.repeat(20)}…`, 'a value read one past the cap was cut');
  assert.equal(text('x'.repeat(20)), 'x'.repeat(20), 'exactly the cap is whole');
  assert.equal(text('é'), 'é');
});

test('truncation is detected from the length alone', () => {
  assert.equal(isTruncated('x'.repeat(4097), 4096), true);
  assert.equal(isTruncated('x'.repeat(4096), 4096), false);
});

test('PostgreSQL booleans read as true and false; SQL Server ones are left alone', () => {
  const bool = makeFormatter('boolean', 100);
  assert.deepEqual(['t', 'f', 'true', 'false'].map(bool), ['true', 'false', 'true', 'false']);
});

test('numbers align right and the header says what the column is', () => {
  const info = (over: Partial<ColumnInfo>): ColumnInfo => ({ name: 'amount', type: 'numeric(12,2)', nullable: false, isKey: false, kind: 'number', ...over });
  const number = columnView(info({}), 4096);
  assert.equal(number.align, 'right');
  assert.equal(number.title, 'amount · numeric(12,2) · not null');
  assert.equal(columnView(info({ kind: 'text', type: 'text', nullable: true, isKey: true }), 4096).align, 'left');
  assert.equal(columnView(info({ isKey: true }), 4096).title, 'amount · numeric(12,2) · not null · key');
});

test('widths fit the header and the loaded rows within sane bounds', () => {
  const column = (name: string, kind: ColumnInfo['kind'] = 'text', isKey = false) => columnView({ name, type: 't', nullable: true, isKey, kind }, 100);
  const columns = [column('n', 'number', true), column('name'), column('notes'), column('f', 'number')];
  const data: (string | null)[][] = [['1', 'Ann', 'x'.repeat(500), null], ['22', 'Bartholomew', 'short', '1']];
  const measure = (text: string, bold: boolean) => text.length * 7 + (bold ? 2 : 0);
  const widths = autosizeWidths(columns, (r, c) => (r < data.length ? data[r][c] : undefined), 5, measure);
  assert.equal(widths[0], 64, 'a narrow number column still gets the minimum');
  assert.equal(widths[1], 11 * 7 + 20, 'fits its longest value');
  assert.equal(widths[2], MAX_WIDTH, 'a long value is capped');
  assert.equal(widths[3], 64);
  assert.ok(widths.every((w) => Number.isInteger(w)));
  // the header of a sorted column has an arrow after its name: a column with nothing else to show is as wide as its name and the arrow
  const sorted = autosizeWidths([column('description', 'text')], () => undefined, 0, measure)[0];
  assert.equal(sorted, 11 * 7 + 2 + 20 + 16, 'the name, the padding and the room of the arrow');
});

test('a hint widens a column to a value the loaded rows do not show yet', () => {
  const id = columnView({ name: 'i', type: 'bigint', nullable: false, isKey: true, kind: 'number' }, 100);
  const measure = (text: string) => text.length * 7;
  const sample = (r: number) => (r === 0 ? '1' : undefined);
  assert.equal(autosizeWidths([id], sample, 1, measure)[0], 64, 'the first rows alone would give the minimum');
  assert.equal(autosizeWidths([id], sample, 1, measure, () => '99999999')[0], 8 * 7 + 20, 'eight digits need more');
  assert.equal(autosizeWidths([id], sample, 1, measure, () => undefined)[0], 64, 'no hint changes nothing');
});

test('rows copy as tab-separated text, quoting what would break the columns', () => {
  assert.equal(toTsv([['1', 'a'], ['2', null]]), '1\ta\n2\t');
  assert.equal(toTsv([['has\ttab', 'two\nlines', 'say "hi"']]), '"has\ttab"\t"two\nlines"\t"say ""hi"""');
  assert.equal(toTsv([['1', 'a']], ['id', 'name']), 'id\tname\n1\ta');
  assert.equal(toTsv([]), '');
  assert.ok(MAX_COPY_ROWS >= 10_000);
});

test('"go to row" accepts numbers in the shapes people type them', () => {
  assert.equal(parseRowNumber('1', 1000), 0);
  assert.equal(parseRowNumber('500', 1000), 499);
  assert.equal(parseRowNumber(' 1,234 ', 10_000), 1233);
  assert.equal(parseRowNumber('5_000_000', 10_000_000), 4_999_999);
  assert.equal(parseRowNumber('1 234', 10_000), 1233);
  assert.equal(parseRowNumber('5.000.000', 10_000_000), 4_999_999, 'dots group thousands in Spanish');
  assert.equal(parseRowNumber('99999999', 1000), 999, 'clamped to the last row');
  for (const bad of ['', 'abc', '0', '-5', '1.5', '12a']) assert.equal(parseRowNumber(bad, 1000), undefined, bad);
  assert.equal(parseRowNumber('3', 0), 0, 'an empty table still has a first row to land on');
});
