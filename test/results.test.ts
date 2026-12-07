import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RowBlock, type Cell } from '../src/shared/codec.ts';
import type { ColumnInfo, QueryEvent } from '../src/worker/protocol.ts';
import { CHUNK_ROWS, PROGRESS_MS, QueryRecorder, ResultSpool } from '../src/worker/results.ts';
import { WINDOW_ROWS } from '../src/webview/table/store.ts';

const unlimited = { maxRows: 10_000_000, maxBytes: 1 << 30 };
const rowOf = (i: number): Cell[] => [String(i), `name ${i}`, i % 7 === 0 ? null : `v${i}`];
const decode = (buffer: ArrayBuffer): Cell[][] => {
  const block = new RowBlock(buffer);
  return Array.from({ length: block.rows }, (_, r) => Array.from({ length: block.cols }, (_, c) => block.get(r, c)));
};
const fill = (spool: ResultSpool, n: number, make = rowOf) => {
  for (let i = 0; i < n; i++) assert.ok(spool.push(make(i)));
};

test('a chunk is a viewer window', () => {
  assert.equal(CHUNK_ROWS, WINDOW_ROWS);
});

test('windows come back as stored, whether they are inside a sealed chunk, across chunks or in the unsealed tail', () => {
  const spool = new ResultSpool(3, unlimited);
  fill(spool, 600); // two sealed chunks and 88 rows in the tail
  assert.equal(spool.rows, 600);
  assert.deepEqual(decode(spool.window(0, 256, 4096)), Array.from({ length: 256 }, (_, i) => rowOf(i)));
  assert.deepEqual(decode(spool.window(256, 256, 4096)), Array.from({ length: 256 }, (_, i) => rowOf(256 + i)));
  assert.deepEqual(decode(spool.window(512, 256, 4096)), Array.from({ length: 88 }, (_, i) => rowOf(512 + i)), 'the tail is short');
  assert.deepEqual(decode(spool.window(200, 100, 4096)), Array.from({ length: 100 }, (_, i) => rowOf(200 + i)), 'across a chunk boundary');
  assert.deepEqual(decode(spool.window(590, 256, 4096)), Array.from({ length: 10 }, (_, i) => rowOf(590 + i)), 'cut at the end');
  assert.equal(new RowBlock(spool.window(600, 256, 4096)).rows, 0);
  assert.equal(new RowBlock(spool.window(5000, 256, 4096)).rows, 0);
});

test('the same window can be asked for twice: serving it does not use up the stored chunk', () => {
  const spool = new ResultSpool(3, unlimited);
  fill(spool, 300);
  const first = spool.window(0, 256, 4096);
  const second = spool.window(0, 256, 4096);
  assert.notEqual(first, second);
  assert.deepEqual(decode(first), decode(second));
  assert.equal(first.byteLength > 0, true);
});

test('nulls and empty strings stay different, and unicode survives', () => {
  const spool = new ResultSpool(3, unlimited);
  spool.push([null, '', 'üñíçødé 😀']);
  spool.push(['', null, 'line1\nline2\t"quoted"']);
  assert.deepEqual(decode(spool.window(0, 256, 4096)), [[null, '', 'üñíçødé 😀'], ['', null, 'line1\nline2\t"quoted"']]);
});

test('long values are cut in windows (one character past the cap) but whole in cell()', () => {
  const spool = new ResultSpool(2, unlimited);
  const long = 'x'.repeat(10_000);
  for (let i = 0; i < 300; i++) spool.push([String(i), i === 5 || i === 270 ? long : 'short']);
  for (const start of [0, 256]) {
    const rows = decode(spool.window(start, 256, 100));
    const longs = rows.filter((r) => (r[1] ?? '').length > 5);
    assert.ok(longs.length > 0);
    assert.ok(longs.every((r) => r[1]!.length === 101), 'cap + 1');
  }
  assert.equal(spool.cell(5, 1), long);
  assert.equal(spool.cell(270, 1), long, 'also from the tail');
  assert.equal(spool.cell(6, 1), 'short');
  assert.equal(decode(spool.window(0, 256, 20_000))[5][1], long, 'a larger cap lets it through');
});

test('cells are found in chunks and in the tail, and a cell that is not there is an error', () => {
  const spool = new ResultSpool(3, unlimited);
  fill(spool, 300);
  assert.equal(spool.cell(0, 1), 'name 0');
  assert.equal(spool.cell(255, 0), '255');
  assert.equal(spool.cell(299, 2), 'v299');
  assert.equal(spool.cell(7, 2), null);
  assert.throws(() => spool.cell(300, 0), /No cell/);
  assert.throws(() => spool.cell(0, 3), /No cell/);
});

test('the row limit stops the spool: the last row kept is the one before it', () => {
  const spool = new ResultSpool(3, { maxRows: 500, maxBytes: 1 << 30 });
  let kept = 0;
  for (let i = 0; i < 2000; i++) if (spool.push(rowOf(i))) kept++;
  assert.equal(kept, 500);
  assert.equal(spool.rows, 500);
  assert.equal(spool.truncated, 'rows');
  assert.equal(spool.cell(499, 0), '499');
});

test('the byte limit stops the spool too', () => {
  const spool = new ResultSpool(1, { maxRows: 10_000_000, maxBytes: 200_000 });
  let kept = 0;
  while (spool.push(['y'.repeat(1000)])) kept++;
  assert.equal(spool.truncated, 'bytes');
  assert.ok(kept > 100 && kept < 400, String(kept));
  assert.ok(spool.bytes < 200_000 + 256 * 1100);
});

test('a value past the hard cap is cut when it is stored', () => {
  const spool = new ResultSpool(1, unlimited);
  spool.push(['z'.repeat(16_000_100)]);
  assert.equal(spool.cell(0, 0)!.length, 16_000_000);
});

// ---- the recorder ----

const columns = (...names: string[]): ColumnInfo[] => names.map((name) => ({ name, type: 'text', nullable: true, isKey: false, kind: 'text' }));

function recorder(maxRows = 1_000_000) {
  const events: QueryEvent[] = [];
  let time = 1000;
  const r = new QueryRecorder({ maxRows, maxBytes: 1 << 30, maxCellChars: 4096 }, (e) => events.push(e), () => time);
  return { r, events, advance: (ms: number) => void (time += ms) };
}

test('a statement with a result set is reported as it goes', () => {
  const { r, events, advance } = recorder();
  r.beginStatement(0, 'select 1');
  const set = r.beginSet(columns('a', 'b'));
  assert.equal(r.openSet(), set);
  r.addRow(set, ['1', '2']);
  advance(30);
  r.endStatement({ command: 'SELECT' });
  assert.equal(r.openSet(), undefined);
  assert.deepEqual(events.map((e) => e.kind), ['statement', 'columns', 'rows', 'set-done', 'statement-done']);
  const done = events.at(-1) as Extract<QueryEvent, { kind: 'statement-done' }>;
  assert.equal(done.ms, 30);
  assert.equal(done.command, 'SELECT');
  assert.deepEqual(events[3], { kind: 'set-done', set, rows: 1, truncated: undefined });
});

test('row counts are reported at the first row and then at most every PROGRESS_MS', () => {
  const { r, events, advance } = recorder();
  r.beginStatement(0, 'select');
  const set = r.beginSet(columns('a'));
  const counts = () => events.filter((e) => e.kind === 'rows').map((e) => (e as { rows: number }).rows);
  for (let i = 0; i < 1000; i++) r.addRow(set, [String(i)]);
  assert.deepEqual(counts(), [1], 'no time passed: only the first row was announced');
  advance(PROGRESS_MS + 1);
  for (let i = 0; i < 64; i++) r.addRow(set, [String(i)]);
  assert.equal(counts().length, 2);
  assert.equal(counts()[1], 1024, 'time is looked at every 64 rows');
  r.endSet(set);
  assert.equal(counts().at(-1), 1064, 'the final count is always reported');
  assert.equal(events.at(-1)?.kind, 'set-done');
});

test('a full set refuses rows and says so when it ends', () => {
  const { r, events } = recorder(100);
  r.beginStatement(0, 'select');
  const set = r.beginSet(columns('a'));
  let accepted = 0;
  for (let i = 0; i < 500; i++) if (r.addRow(set, [String(i)])) accepted++;
  assert.equal(accepted, 100);
  r.endStatement();
  assert.deepEqual(events.find((e) => e.kind === 'set-done'), { kind: 'set-done', set, rows: 100, truncated: 'rows' });
});

test('statements without rows have no sets, and messages carry the statement they came from', () => {
  const { r, events } = recorder();
  r.beginStatement(0, 'update t set a = 1');
  r.message('NOTICE: hello');
  r.endStatement({ affected: 5, command: 'UPDATE' });
  r.beginStatement(1, 'select 1');
  const first = r.beginSet(columns('a'));
  r.endSet(first);
  r.beginStatement(2, 'select 2');
  const second = r.beginSet(columns('b'));
  assert.equal(second, 1);
  assert.equal(r.setCount, 2);
  assert.deepEqual(events[1], { kind: 'message', statement: 0, text: 'NOTICE: hello', severity: 'info' });
  assert.deepEqual(events[2], { kind: 'statement-done', statement: 0, ms: 0, affected: 5, command: 'UPDATE' });
});

test('windows and cells of a set come from its spool; types can be improved after the fact', () => {
  const { r, events } = recorder();
  r.beginStatement(0, 'select');
  const set = r.beginSet(columns('a', 'b'));
  for (let i = 0; i < 300; i++) r.addRow(set, [String(i), 'v'.repeat(i)]);
  r.endStatement();
  assert.equal(r.rowsOf(set), 300);
  assert.equal(new RowBlock(r.window(set, 256, 256)).rows, 44);
  assert.equal(r.cell(set, 299, 1)!.length, 299);
  r.setTypes(set, columns('a', 'b').map((c) => ({ ...c, type: 'integer' })));
  assert.equal(events.at(-1)?.kind, 'types');
  assert.throws(() => r.window(5, 0, 256), /No result set/);
  r.release();
  assert.equal(r.setCount, 0);
});
