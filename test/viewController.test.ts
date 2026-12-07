import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Cell } from '../src/shared/codec.ts';
import { OFFSET_LIMIT, type WindowResult } from '../src/worker/engine.ts';
import type { ColumnInfo, Positioning, ViewSpec } from '../src/worker/protocol.ts';
import { HEAD_ROWS, ViewController, type DefaultReading, type ViewEngine, type ViewSql } from '../src/worker/view.ts';

const columns: ColumnInfo[] = [
  { name: 'id', type: 'integer', nullable: false, isKey: true, kind: 'number' },
  { name: 'name', type: 'text', nullable: true, isKey: false, kind: 'text' },
  { name: 'doc', type: 'json', nullable: true, isKey: false, kind: 'json' },
];

const sorted: ViewSpec = { sort: [{ column: 'name', desc: false }], filter: '' };
const filtered: ViewSpec = { sort: [], filter: 'id > 5' };

// Rows say where they came from, so that a test can tell how a window was found.
const rowsFrom = (tag: string, start: number, count: number, total = Infinity): Cell[][] => Array.from({ length: Math.max(0, Math.min(count, total - start)) }, (_, i) => [`${tag}:${start + i}`]);

function fake(options: { total?: number } = {}) {
  const total = options.total ?? 100_000;
  const calls: string[] = [];
  let finishBuild: (rows: number) => void = () => {};
  let failBuild: (err: Error) => void = () => {};
  const engine: ViewEngine = {
    async head(sql: ViewSql, limit) {
      calls.push(`head ${sql.where.replace(/\s+/g, ' ')}|${sql.orderBy}`);
      if (sql.spec.filter === 'boom') throw new Error('column "boom" does not exist');
      return rowsFrom('h', 0, limit, total);
    },
    async offsetWindow(_sql, start, count) {
      calls.push(`offset ${start}`);
      return rowsFrom('o', start, count, total);
    },
    materialize(sql) {
      calls.push(`materialize ${sql.orderBy}`);
      return new Promise<number>((resolve, reject) => {
        finishBuild = resolve;
        failBuild = reject;
      });
    },
    async materializedWindow(start, count) {
      calls.push(`view ${start}`);
      return rowsFrom('v', start, count, total);
    },
    async countRows(_sql, limit) {
      calls.push(`countRows ${limit ?? 'all'}`);
      return limit !== undefined && total > limit ? { count: limit, exact: false } : { count: total, exact: true };
    },
    async cancelBuild() {
      calls.push('cancelBuild');
      failBuild(new Error('cancelled'));
    },
    async close() {
      calls.push('close');
    },
  };
  const base: DefaultReading = {
    async window(start, count): Promise<WindowResult> {
      calls.push(`base window ${start}`);
      return { rows: rowsFrom('b', start, count, total), strategy: 'checkpoint', positioning: 'ready', queryMs: 1 };
    },
    async count(limit) {
      calls.push(`base count ${limit ?? 'all'}`);
      return { count: total, exact: limit === undefined };
    },
    positioning: (): Positioning => 'ready',
  };
  const view = new ViewController(base, engine, { dialect: 'pg', columns, tieBreakers: ['id'], canMaterialize: true, qualifier: '"s"."t"' });
  return { view, calls, finish: (rows = total) => finishBuild(rows), fail: () => failBuild(new Error('the server said no')) };
}

test('a view with few rows is read once and kept whole', async () => {
  const t = fake({ total: 300 });
  assert.equal(await t.view.setView(sorted), 'ready');
  assert.equal(t.calls.includes('materialize "s"."t"."name" ASC, "s"."t"."id"'), false, 'nothing is written down for rows that are all in hand');
  const w = await t.view.window(0, 256);
  assert.equal(w.strategy, 'head');
  assert.equal(w.rows.length, 256);
  assert.deepEqual(w.rows[0], ['h:0']);
  const tail = await t.view.window(256, 256);
  assert.equal(tail.rows.length, 44, 'the last window is short: that is where the view ends');
  assert.deepEqual(await t.view.count(), { count: 300, exact: true });
  assert.equal(t.calls.some((c) => c.startsWith('countRows') || c.startsWith('base count')), false, 'the count came from the rows themselves');
  assert.equal(t.view.positioning(), 'ready');
});

test('the order it was asked for is the SQL, ending with the key', async () => {
  const t = fake({ total: 10 });
  await t.view.setView({ sort: [{ column: 'name', desc: true }], filter: 'id > 5 -- big ones' });
  assert.equal(t.calls[0], 'head WHERE ( id > 5 -- big ones )|"s"."t"."name" DESC, "s"."t"."id"');
});

test('a big view: the top at once, then OFFSET, then the order that was written down', async () => {
  const t = fake({ total: 1_000_000 });
  assert.equal(await t.view.setView(sorted), 'building');
  assert.ok(t.calls.includes('materialize "s"."t"."name" ASC, "s"."t"."id"'));
  const top = await t.view.window(0, 256);
  assert.equal(top.strategy, 'head');
  assert.equal(top.positioning, 'building');
  const middle = await t.view.window(HEAD_ROWS, 256);
  assert.equal(middle.strategy, 'offset');
  assert.deepEqual(middle.rows[0], [`o:${HEAD_ROWS}`]);
  // far down it waits for the order rather than skipping that many rows
  let answered = false;
  const deep = t.view.window(OFFSET_LIMIT + 1000, 256).then((w) => ((answered = true), w));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(answered, false);
  t.finish(1_000_000);
  const reply = await deep;
  assert.equal(reply.strategy, 'view');
  assert.deepEqual(reply.rows[0], [`v:${OFFSET_LIMIT + 1000}`]);
  assert.equal(reply.positioning, 'ready');
  // once it is written down every window past the top is found in it
  assert.equal((await t.view.window(HEAD_ROWS, 256)).strategy, 'view');
  assert.equal((await t.view.window(0, 256)).strategy, 'head');
  assert.equal(t.calls.filter((c) => c.startsWith('offset')).length, 1);
});

test('when the order cannot be written down, deep windows are read with OFFSET all the same', async () => {
  const t = fake({ total: 1_000_000 });
  await t.view.setView(sorted);
  const deep = t.view.window(OFFSET_LIMIT + 5, 256);
  t.fail();
  const w = await deep;
  assert.equal(w.strategy, 'offset');
  assert.equal(w.positioning, 'unavailable');
});

test('a table with nothing to write the order by is only ever read with OFFSET', async () => {
  const base: DefaultReading = { window: async () => ({ rows: [], strategy: 'offset', positioning: 'unavailable', queryMs: 0 }), count: async () => ({ count: 0, exact: true }), positioning: () => 'unavailable' };
  const calls: string[] = [];
  const engine: ViewEngine = {
    head: async (_sql, limit) => rowsFrom('h', 0, limit),
    offsetWindow: async (_sql, start, count) => (calls.push(`offset ${start}`), rowsFrom('o', start, count)),
    materialize: async () => (calls.push('materialize'), 0),
    materializedWindow: async () => [],
    countRows: async () => ({ count: 0, exact: true }),
    cancelBuild: async () => {},
    close: async () => {},
  };
  const view = new ViewController(base, engine, { dialect: 'pg', columns, tieBreakers: [], canMaterialize: false, qualifier: '"s"."t"' });
  assert.equal(await view.setView(sorted), 'unavailable');
  assert.equal((await view.window(OFFSET_LIMIT * 2, 256)).strategy, 'offset');
  assert.deepEqual(calls, [`offset ${OFFSET_LIMIT * 2}`]);
});

test('asking for another view stops writing down the one before and ignores how it ends', async () => {
  const t = fake({ total: 1_000_000 });
  await t.view.setView(sorted);
  const first = t.calls.filter((c) => c.startsWith('materialize')).length;
  assert.equal(first, 1);
  assert.equal(await t.view.setView({ sort: [{ column: 'id', desc: true }], filter: '' }), 'building');
  assert.ok(t.calls.includes('cancelBuild'));
  assert.equal(t.calls.filter((c) => c.startsWith('materialize')).length, 2);
  t.finish(1_000_000); // (the one that is current finishes)
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(t.view.positioning(), 'ready');
});

test('a view the server does not accept leaves the one that was on', async () => {
  const t = fake({ total: 300 });
  await t.view.setView(sorted);
  await assert.rejects(() => t.view.setView({ sort: [], filter: 'boom' }), /column "boom" does not exist/);
  assert.deepEqual(t.view.spec, sorted);
  assert.equal((await t.view.window(0, 10)).strategy, 'head');
});

test('a sort or a filter that cannot be right is refused before the server is asked', async () => {
  const t = fake();
  await assert.rejects(() => t.view.setView({ sort: [{ column: 'doc', desc: false }], filter: '' }), /"doc" is json, which cannot be sorted/);
  await assert.rejects(() => t.view.setView({ sort: [{ column: 'nope', desc: false }], filter: '' }), /no column "nope"/);
  await assert.rejects(() => t.view.setView({ sort: [], filter: '1); DROP TABLE t; --' }), /no "\(" before it/);
  await assert.rejects(() => t.view.setView({ sort: [], filter: 'a = 1; select 1' }), /";"/);
  assert.deepEqual(t.calls, [], 'nothing reached the server');
});

test('going back to the table as it is', async () => {
  const t = fake({ total: 1_000_000 });
  await t.view.setView(sorted);
  assert.equal(await t.view.setView({ sort: [], filter: '' }), 'ready');
  assert.ok(t.calls.includes('cancelBuild'));
  assert.equal(t.view.spec, undefined);
  assert.equal((await t.view.window(5, 10)).strategy, 'checkpoint');
  assert.deepEqual(await t.view.count(100), { count: 1_000_000, exact: false });
  assert.ok(t.calls.includes('base count 100'));
});

test('how many rows a view has', async () => {
  const t = fake({ total: 1_000_000 });
  // a sort keeps every row: the table's own count
  await t.view.setView(sorted);
  assert.deepEqual(await t.view.count(), { count: 1_000_000, exact: true });
  assert.ok(t.calls.includes('base count all'));
  // a filter has to be counted, until the order that was written down says
  await t.view.setView(filtered);
  await t.view.count(5000);
  assert.ok(t.calls.includes('countRows 5000'));
  t.finish(123_456);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(await t.view.count(), { count: 123_456, exact: true });
  assert.deepEqual(await t.view.count(200_000), { count: 123_456, exact: true });
  assert.deepEqual(await t.view.count(1000), { count: 1000, exact: false });
});

test('a window is never bigger than the limit', async () => {
  const t = fake({ total: 300 });
  await t.view.setView(sorted);
  assert.equal((await t.view.window(0, 1_000_000)).rows.length, 300);
  const big = fake({ total: 10_000_000 });
  await big.view.setView(sorted);
  assert.equal((await big.view.window(HEAD_ROWS, 1_000_000)).rows.length, 2000);
});

test('closing the view closes the connection of its own', async () => {
  const t = fake();
  await t.view.setView(sorted);
  await t.view.close();
  assert.ok(t.calls.includes('close'));
  assert.equal(t.view.spec, undefined);
});

test('closing the view while its order is being written down stops that first', async () => {
  const cancels = (calls: string[]): number => calls.filter((c) => c === 'cancelBuild').length;
  const t = fake();
  await t.view.setView(sorted);
  assert.equal(t.view.positioning(), 'building');
  const before = cancels(t.calls); // (setting a view stops the build of the one before)
  await t.view.close();
  assert.equal(cancels(t.calls), before + 1, 'the build is cancelled');
  assert.ok(t.calls.lastIndexOf('cancelBuild') < t.calls.indexOf('close'), 'and then the connection closes');
  const done = fake({ total: 300 });
  await done.view.setView(sorted);
  const had = cancels(done.calls);
  await done.view.close();
  assert.equal(cancels(done.calls), had, 'a view that is complete has nothing to cancel');
});
