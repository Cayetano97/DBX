// SQLite through the driver: catalog, windows and keys, sorting and filtering, writes, CSV, queries (and Cancel), definitions and DDL.
// There is no server to be down: the database is a file made from dev/sql/sqlite-*.sql (test/db/targets/sqlite.ts).
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { RowBlock, type Cell } from '../../src/shared/codec.ts';
import { DEFAULT_CSV } from '../../src/worker/csv.ts';
import { writeLimits, type DbConnection, type QuerySession, type TableSession } from '../../src/worker/engine.ts';
import type { QueryEvent, WriteOp, WriteValue } from '../../src/worker/protocol.ts';
import { QueryRecorder, type RunOptions } from '../../src/worker/results.ts';
import { compositeRow, extraTargets, gappyRow, textKeyRow, uniqueRow, untilPositioned, type Raw } from './helpers.ts';
import { dropSandbox, resetSandbox } from './sandbox.ts';

const target = (await extraTargets()).find((t) => t.engine === 'sqlite');
const CAP = 4096;
const v = (text: string): WriteValue => ({ t: 'v', v: text });
const NULL: WriteValue = { t: 'null' };
const DEFAULTS: RunOptions = { maxRows: 1_000_000, maxBytes: 1 << 29, maxCellChars: 4096 };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const never = new AbortController().signal;
const rowsOf = (buffer: ArrayBuffer): Cell[][] => {
  const block = new RowBlock(buffer);
  return Array.from({ length: block.rows }, (_, r) => Array.from({ length: block.cols }, (_, c) => block.get(r, c)));
};

if (!target) test('SQLite tests', { skip: 'no SQLite target' }, () => {});
else {
  const t = target;
  describe('sqlite: catalog and windows', () => {
    let conn: DbConnection;
    const sessions: TableSession[] = [];
    const open = async (table: string, cap = CAP) => {
      const s = await conn.openTable('main', table, cap);
      sessions.push(s);
      return s;
    };
    before(async () => {
      conn = await t.open();
    });
    after(async () => {
      await Promise.all(sessions.map((s) => s.close()));
      await conn.close();
    });

    test('names the product, one schema (main), no other databases', async () => {
      assert.match(conn.serverVersion, /^3\.\d+/);
      assert.deepEqual((await conn.schemas(false)).map((s) => s.name), ['main']);
      assert.deepEqual(await conn.databases(), ['dbx.db']);
      const context = await conn.context();
      assert.deepEqual(context.searchPath, ['main']);
    });

    test('tables and views, no internal tables; an estimate only when the table was analyzed', async () => {
      const objects = Object.fromEntries((await conn.objects('main')).map((o) => [o.name, o]));
      assert.equal(objects.composite_pk.kind, 'table');
      assert.equal(objects.composite_pk.estimatedRows, 200_000);
      assert.equal(objects.v_composite.kind, 'view');
      assert.equal(objects.v_composite.estimatedRows, null);
      assert.equal(Object.keys(objects).some((n) => n.startsWith('sqlite_')), false);
    });

    test('a table that does not exist is an error', async () => {
      await assert.rejects(conn.openTable('main', 'no_such_table', CAP), /no_such_table/);
    });

    test('composite key: windows by checkpoints match the key order everywhere', async () => {
      const s = await open('composite_pk');
      assert.deepEqual([s.keyKind, s.keyColumns], ['primary', ['tenant', 'region', 'seq']]);
      await untilPositioned(s);
      for (const start of [0, 1, 1999, 2000, 9999, 10_000, 55_555, 123_457, 199_800]) {
        const w = await s.window(start, 200);
        assert.equal(w.strategy, 'checkpoint');
        assert.deepEqual(w.rows.map((r) => r.slice(0, 3)), Array.from({ length: Math.min(200, 200_000 - start) }, (_, i) => compositeRow(start + i).slice(0, 3)), `at ${start}`);
      }
    });

    test('gaps, text keys, a unique index standing in for a key', async () => {
      const gappy = await open('gappy');
      await untilPositioned(gappy);
      assert.deepEqual((await gappy.window(20_000, 3)).rows, [20_000, 20_001, 20_002].map(gappyRow));
      const text = await open('text_key');
      await untilPositioned(text);
      assert.deepEqual((await text.window(777, 3)).rows, [777, 778, 779].map(textKeyRow));
      const unique = await open('unique_only');
      assert.equal(unique.keyKind, 'unique');
      await untilPositioned(unique);
      assert.deepEqual((await unique.window(50, 2)).rows, [50, 51].map(uniqueRow));
    });

    test('no key: windows by rowid, counts, but nothing to address a row by; WITHOUT ROWID has its key', async () => {
      const s = await open('no_key');
      assert.equal(s.keyKind, 'none');
      const w = await s.window(0, 5);
      assert.equal(w.rows.length, 5);
      assert.equal((await s.count()).exact, true);
      const keyed = await open('without_rowid');
      assert.deepEqual([keyed.keyKind, keyed.keyColumns], ['primary', ['a', 'b']]);
    });

    test('identifiers that need quoting; empty, one-row tables and a view', async () => {
      const weird = await open('My Table');
      assert.deepEqual(weird.columns.map((c) => c.name), ['Weird Col', 'select', 'order', 'quote"d']);
      assert.equal((await (await open('empty_table')).window(0, 50)).rows.length, 0);
      assert.equal((await (await open('one_row')).window(0, 50)).rows.length, 1);
      const view = await open('v_composite');
      assert.deepEqual([view.objectKind, view.keyKind, view.estimatedRows], ['view', 'none', null]);
      assert.equal((await view.count()).exact, true);
    });

    test('counts: exact, bounded, empty', async () => {
      const s = await open('composite_pk');
      assert.deepEqual(await s.count(), { count: 200_000, exact: true });
      assert.deepEqual(await s.count(1000), { count: 1000, exact: false });
      assert.deepEqual(await s.count(500_000), { count: 200_000, exact: true });
    });

    test('long values are cut one past the cap and whole one call away; binary is hex', async () => {
      const s = await open('long_values', 100);
      const w = await s.window(0, 10);
      const huge = s.columns.findIndex((c) => c.name === 'huge');
      assert.equal(w.rows[0][huge]?.length, 101);
      const bin = s.columns.findIndex((c) => c.name === 'bin');
      assert.ok(w.rows[0][bin]?.startsWith('0x'), String(w.rows[0][bin]));
      const full = await s.cell(['1'], 'huge');
      assert.ok((full?.length ?? 0) > 1000);
    });

    test('type zoo: declared types, kinds, and values exactly as stored', async () => {
      const s = await open('types_zoo');
      const kinds = Object.fromEntries(s.columns.map((c) => [c.name, c.kind]));
      assert.deepEqual([kinds.i8, kinds.b, kinds.d, kinds.j, kinds.u, kinds.bytes, kinds.txt], ['number', 'boolean', 'datetime', 'json', 'uuid', 'binary', 'text']);
      const rows = (await s.window(0, 10)).rows;
      const col = (name: string) => s.columns.findIndex((c) => c.name === name);
      assert.equal(rows[0][col('bytes')], '0xDEADBEEF');
      assert.equal(rows[0][col('ts')], '2024-02-29 13:45:10.123456');
      assert.equal(rows[2][col('i8')], '9223372036854775807', 'a 64-bit integer is exact');
      assert.equal(rows[1][col('i8')], null);
      assert.equal(rows[3][col('txt')]?.includes('\n'), true);
    });

    test('sorting and filtering: the first rows at once, the order written down behind, counts', async () => {
      const s = await open('composite_pk');
      await s.setView({ sort: [{ column: 'payload', desc: true }], filter: "region = 'af' AND seq > 1990" });
      const first = await s.window(0, 3);
      assert.deepEqual(first.rows.map((r) => r[3]), ['p9af2000', 'p9af1999', 'p9af1998'].map((x) => x));
      assert.deepEqual(await s.count(), { count: 200, exact: true });
      await s.setView({ sort: [{ column: 'payload', desc: false }], filter: '' });
      const deadline = Date.now() + 60_000;
      while ((await s.window(150_000, 1)).positioning !== 'ready') {
        assert.ok(Date.now() < deadline, 'the order was never written down');
        await sleep(50);
      }
      assert.equal((await s.window(150_000, 1)).strategy, 'view');
      await assert.rejects(s.setView({ sort: [], filter: 'seq = = 3' }), /syntax|error/i);
      await assert.rejects(s.setView({ sort: [], filter: '1 = 1; DROP TABLE no_key' }), /cannot contain/);
    });
  });

  describe('sqlite: writes', () => {
    let conn: DbConnection;
    let raw: Raw;
    const sessions: TableSession[] = [];
    const open = async (table: string, via?: DbConnection) => {
      const s = await (via ?? conn).openTable('main', table, CAP);
      sessions.push(s);
      return s;
    };
    const scalar = async (sql: string) => (await raw.rows(sql))[0]?.[0];
    const update = (key: string[], ...cells: [string, string | null, WriteValue][]): WriteOp => ({ type: 'update', key, cells: cells.map(([column, original, value]) => ({ column, original, value })) });
    before(async () => {
      conn = await t.open();
      raw = await t.raw();
    });
    beforeEach(async () => {
      await resetSandbox(t, raw);
    });
    afterEach(async () => {
      writeLimits.lockTimeoutSeconds = 10;
      await Promise.all(sessions.splice(0).map((s) => s.close()));
    });
    after(async () => {
      await dropSandbox(t, raw);
      await raw.close();
      await conn.close();
    });

    test('what can be written: privileges, defaults, generated columns; read-only opening', async () => {
      const items = await open('items');
      assert.deepEqual(items.write.privileges, { insert: true, update: true, delete: true });
      assert.equal(items.write.columns[0].hasDefault, true, 'a rowid alias counts by itself');
      const gen = await open('gen');
      assert.equal(gen.write.columns[gen.columns.findIndex((c) => c.name === 'total')].updatable, false);
      assert.equal(gen.write.columns[gen.columns.findIndex((c) => c.name === 'virt')].updatable, false);
      const ro = await t.openAs('dbx_ro');
      try {
        assert.deepEqual((await open('items', ro)).write.privileges, { insert: false, update: false, delete: false });
      } finally {
        await ro.close();
      }
    });

    test('update, conflict, same value, every kind of value, insert, delete', async () => {
      const s = await open('items');
      const op = update(['1'], ['name', 'alpha', v('changed')]);
      assert.deepEqual(await s.apply([op]), { ok: true, affected: 1 });
      assert.equal(await scalar('SELECT name FROM items WHERE id = 1'), 'changed');
      const again = await s.apply([op]);
      assert.equal(again.ok === false && again.kind, 'conflict');
      assert.deepEqual(await s.apply([update(['2'], ['name', 'beta', v('beta')])]), { ok: true, affected: 1 });
      const ok = await s.apply([update(['2'], ['qty', '20', v('21')], ['price', '2.5', v('3.75')], ['born', '2024-02-02', v('2025-03-04')], ['blob', '0xBEEF', v('0x00FF10')], ['doc', '{"b": 2}', v('{"c": 3}')], ['note', 'n2', v("it's \\ ok")]), update(['1'], ['qty', '10', NULL])]);
      assert.deepEqual(ok, { ok: true, affected: 2 });
      assert.deepEqual((await raw.rows('SELECT qty, price, born, hex(blob), note FROM items WHERE id = 2'))[0], ['21', '3.75', '2025-03-04', '00FF10', "it's \\ ok"]);
      assert.equal(await scalar('SELECT qty FROM items WHERE id = 1'), null);
      assert.deepEqual(await s.apply([{ type: 'insert', cells: [{ column: 'name', value: v('zeta') }, { column: 'id', value: { t: 'default' } }] }]), { ok: true, affected: 1 });
      assert.deepEqual(await s.apply([{ type: 'delete', key: ['5'] }]), { ok: true, affected: 1 });
      const gone = await s.apply([{ type: 'delete', key: ['5'] }]);
      assert.equal(gone.ok === false && gone.kind, 'conflict');
    });

    test('composite and text keys; a failure undoes the whole save and says which operation', async () => {
      assert.deepEqual(await (await open('pairs')).apply([update(['1', 'y'], ['val', 'one-y', v('changed')])]), { ok: true, affected: 1 });
      assert.equal(await scalar("SELECT val FROM pairs WHERE a = 1 AND b = 'x'"), 'one-x');
      const checks = await open('checks');
      const result = await checks.apply([update(['1'], ['name', 'one', v('uno')]), update(['2'], ['qty', '2', v('-5')])]);
      assert.equal(result.ok, false);
      if (!result.ok) assert.deepEqual([result.at, result.kind], [1, 'error']);
      assert.equal(await scalar('SELECT name FROM checks WHERE id = 1'), 'one');
    });

    test('a row someone else holds locked fails after the timeout, not never', async () => {
      const s = await open('items');
      const holder = await t.raw();
      try {
        await holder.run('BEGIN IMMEDIATE');
        writeLimits.lockTimeoutSeconds = 1;
        const started = Date.now();
        const result = await s.apply([update(['1'], ['name', 'alpha', v('locked')])]);
        assert.equal(result.ok, false);
        assert.ok(Date.now() - started < 6000, `took ${Date.now() - started} ms`);
      } finally {
        await holder.run('ROLLBACK').catch(() => {});
        await holder.close();
      }
    });

    test('the preview, and a table with no key cannot be written', async () => {
      const s = await open('items');
      const sql = s.preview([update(['1'], ['name', 'alpha', v("it's")])]);
      assert.match(sql, /BEGIN;/);
      assert.match(sql, /"name" = 'it''s'/);
      assert.match(sql, /COMMIT;/);
      const nokey = await conn.openTable('main', 'no_key', CAP);
      sessions.push(nokey);
      assert.equal(nokey.keyKind, 'none');
    });
  });

  describe('sqlite: CSV export', () => {
    let conn: DbConnection;
    const sessions: TableSession[] = [];
    const files: string[] = [];
    const file = () => {
      const path = join(tmpdir(), `dbx-sqlite-${process.pid}-${files.length}.csv`);
      files.push(path);
      return path;
    };
    before(async () => {
      conn = await t.open();
    });
    after(async () => {
      await Promise.all(sessions.map((s) => s.close().catch(() => {})));
      for (const f of files) rmSync(f, { force: true });
      await conn.close();
    });
    test('values whole, in the order shown, with the view that is on; a cancelled export leaves nothing', async () => {
      const s = await conn.openTable('main', 'types_zoo', 8);
      sessions.push(s);
      const path = file();
      const result = await s.exportCsv({ path, columns: ['id', 'bytes', 'ts'], options: { ...DEFAULT_CSV, newline: '\n' } }, () => {}, never);
      assert.equal(result.rows, 4);
      assert.equal(readFileSync(path, 'utf8').split('\n')[1], '1,0xDEADBEEF,2024-02-29 13:45:10.123456');
      const big = await conn.openTable('main', 'composite_pk', CAP);
      sessions.push(big);
      await big.setView({ sort: [], filter: "region = 'af'" });
      const filtered = file();
      assert.equal((await big.exportCsv({ path: filtered, columns: ['tenant', 'seq'], options: DEFAULT_CSV }, () => {}, never)).rows, 40_000);
      const abort = new AbortController();
      const cancelled = await big.exportCsv({ path: file(), columns: ['tenant'], options: DEFAULT_CSV }, (rows) => rows > 1000 && abort.abort(), abort.signal);
      assert.equal(cancelled.cancelled, true);
    });
  });

  describe('sqlite: queries', () => {
    let conn: DbConnection;
    const open: QuerySession[] = [];
    const session = async () => {
      const s = await conn.openQuery();
      open.push(s);
      return s;
    };
    const run = async (s: QuerySession, units: string[], options: Partial<RunOptions> = {}) => {
      const events: QueryEvent[] = [];
      const recorder = new QueryRecorder({ ...DEFAULTS, ...options }, (e) => events.push(e));
      return { summary: await s.run(units, recorder), events, recorder };
    };
    const window = (r: Awaited<ReturnType<typeof run>>, set = 0) => rowsOf(r.recorder.window(set, 0, 256));
    before(async () => {
      conn = await t.open();
    });
    afterEach(async () => {
      await Promise.all(open.splice(0).map((s) => s.close()));
    });
    after(async () => {
      await conn.close();
    });

    test('streams columns, rows and the end of the set; statements that return nothing say what they did', async () => {
      const s = await session();
      const r = await run(s, ["select 1 as a, 'x' as b union all select 2, 'y'", 'create temp table dbx_t (a integer)', 'insert into dbx_t values (1), (2), (3)', 'update dbx_t set a = a + 1 where a > 1', 'select a from dbx_t order by a']);
      assert.equal(r.summary.status, 'done');
      assert.deepEqual(window(r, 0), [['1', 'x'], ['2', 'y']]);
      assert.deepEqual(window(r, 1), [['1'], ['3'], ['4']]);
      const done = r.events.filter((e) => e.kind === 'statement-done') as Extract<QueryEvent, { kind: 'statement-done' }>[];
      assert.deepEqual(done.slice(2, 4).map((d) => d.affected), [3, 2]);
    });

    test('a failing statement stops the run and says which one and why', async () => {
      const s = await session();
      const r = await run(s, ['select 1', 'selec 2', 'select 3']);
      assert.equal(r.summary.status, 'failed');
      assert.equal(r.summary.error?.statement, 1);
      assert.match(r.summary.error?.message ?? '', /syntax error/);
    });

    test('a transaction and temporary tables last between runs, in this session only', async () => {
      const s = await session();
      await run(s, ['create temp table dbx_tx (a integer)', 'begin', 'insert into dbx_tx values (1)']);
      assert.deepEqual(window(await run(s, ['select count(*) from dbx_tx'])), [['1']]);
      await run(s, ['rollback']);
      assert.deepEqual(window(await run(s, ['select count(*) from dbx_tx'])), [['0']]);
      assert.equal((await run(await session(), ['select * from dbx_tx'])).summary.status, 'failed');
    });

    test('values as text, exactly: integers, reals, blobs, NULL, unicode; kinds from declared types', async () => {
      const s = await session();
      const r = await run(s, ["select 9007199254740993 as big, 2.5 as r, x'CAFE' as b, null as nul, 'üñí' as s, id, bytes from types_zoo where id = 1"]);
      assert.deepEqual(window(r)[0].slice(0, 5), ['9007199254740993', '2.5', '0xCAFE', null, 'üñí']);
      const columns = (r.events.find((e) => e.kind === 'columns') as Extract<QueryEvent, { kind: 'columns' }>).columns;
      assert.equal(columns[6].kind, 'binary');
    });

    test('Cancel reaches the statement, even one that is stuck in a single step', async () => {
      const s = await session();
      const recorder = new QueryRecorder(DEFAULTS, () => {});
      const started = Date.now();
      const running = s.run(['with recursive c(x) as (select 1 union all select x + 1 from c where x < 30000000) select count(*) from c'], recorder);
      await sleep(500);
      await s.cancel();
      assert.equal((await running).status, 'cancelled');
      assert.ok(Date.now() - started < 8000);
      assert.equal((await run(s, ['select 1'])).summary.status, 'done', 'the session works again');
    });

    test('a long query does not hold up another connection', async () => {
      const slow = await session();
      const recorder = new QueryRecorder(DEFAULTS, () => {});
      const running = slow.run(['with recursive c(x) as (select 1 union all select x + 1 from c where x < 30000000) select count(*) from c'], recorder);
      await sleep(200);
      const started = Date.now();
      assert.equal((await run(await session(), ['select 1'])).summary.status, 'done');
      assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
      await slow.cancel();
      await running;
    });

    test('the row limit and the cell limit', async () => {
      const s = await session();
      const limited = await run(s, ['with recursive n(i) as (select 1 union all select i + 1 from n where i < 100000) select i from n'], { maxRows: 500 });
      const done = limited.events.find((e) => e.kind === 'set-done') as Extract<QueryEvent, { kind: 'set-done' }>;
      assert.deepEqual([done.rows, done.truncated], [500, 'rows']);
      const cut = await run(s, ["select printf('%.*c', 10000, 'x') as big"], { maxCellChars: 100 });
      assert.equal(window(cut)[0][0]?.length, 101);
      assert.equal(cut.recorder.cell(0, 0, 0)?.length, 10000);
    });
  });

  describe('sqlite: catalog and DDL', () => {
    let conn: DbConnection;
    let raw: Raw;
    before(async () => {
      conn = await t.open();
      raw = await t.raw();
      await resetSandbox(t, raw);
      await raw.run('CREATE VIEW v_items AS SELECT id, name FROM items WHERE qty > 10');
      await raw.run('CREATE TRIGGER items_bi BEFORE INSERT ON items BEGIN UPDATE gen SET a = a; SELECT 1; END');
    });
    after(async () => {
      await raw.run('DROP VIEW IF EXISTS v_items');
      await raw.run('DROP TRIGGER IF EXISTS items_bi');
      await dropSandbox(t, raw);
      await raw.close();
      await conn.close();
    });

    test('no routines; triggers by table; foreign keys from either side; definitions', async () => {
      assert.deepEqual(await conn.functions('main'), []);
      const triggers = await conn.triggers('main');
      assert.deepEqual(triggers.map((x) => [x.name, x.table]), [['items_bi', 'items']]);
      assert.match(triggers[0].summary, /BEFORE INSERT/i);
      assert.deepEqual((await conn.foreignKeys('main', 'kids')).map((k) => [k.table, k.columns, k.refTable, k.refColumns]), [['kids', ['item_id'], 'items', ['id']]]);
      assert.equal((await conn.foreignKeys('main', 'items')).length, 1);
      assert.match((await conn.definition('main', 'v_items', 'view')).text ?? '', /CREATE VIEW v_items/);
      assert.match((await conn.definition('main', 'items_bi', 'trigger')).text ?? '', /CREATE TRIGGER items_bi/);
    });

    test('a table as its definition: types, defaults, keys, checks, foreign keys, generated columns, an auto-counting key', async () => {
      const items = await conn.tableDefinition('main', 'items');
      const col = (name: string) => items.columns.find((c) => c.name === name)!;
      assert.equal(col('name').type, 'TEXT');
      assert.equal(col('name').nullable, false);
      assert.match(col('name').default ?? '', /unnamed/);
      assert.equal(col('price').type, 'DECIMAL(10,2)');
      assert.deepEqual(items.primaryKey?.columns, [{ name: 'id' }]);
      const checks = await conn.tableDefinition('main', 'checks');
      assert.equal(checks.checks.length, 1);
      assert.match(checks.checks[0].expr, /qty > 0/);
      const kids = await conn.tableDefinition('main', 'kids');
      assert.deepEqual([kids.foreignKeys[0].refTable, kids.foreignKeys[0].columns], ['items', ['item_id']]);
      const gen = await conn.tableDefinition('main', 'gen');
      assert.equal(gen.columns.find((c) => c.name === 'total')?.generated?.stored, true);
      assert.equal(gen.columns.find((c) => c.name === 'virt')?.generated?.stored, false);
    });

    test('DDL applies in one transaction: the first failure undoes everything', async () => {
      assert.deepEqual(await conn.applyDdl(['CREATE TABLE ddl_a (id INTEGER PRIMARY KEY, n INTEGER)', 'ALTER TABLE ddl_a ADD COLUMN m TEXT', 'CREATE INDEX ddl_a_n ON ddl_a (n)']), { ok: true });
      assert.equal((await conn.columns('main', 'ddl_a')).length, 3);
      const bad = await conn.applyDdl(['CREATE TABLE ddl_b (id INTEGER)', 'CREATE TABLE ddl_b (id INTEGER)']);
      assert.equal(bad.ok, false);
      if (!bad.ok) assert.equal(bad.at, 1);
      assert.equal((await raw.rows("SELECT COUNT(*) FROM sqlite_schema WHERE name = 'ddl_b'"))[0][0], '0', 'the first statement was undone too');
      await raw.run('DROP TABLE ddl_a');
    });

    test('a rebuild plan of the designer runs: the table is made again with its rows and its indexes', async () => {
      await raw.run('CREATE TABLE rb (id INTEGER PRIMARY KEY, name TEXT, qty INTEGER)');
      await raw.run("INSERT INTO rb (name, qty) VALUES ('a', 1), ('b', 2)");
      await raw.run('CREATE INDEX rb_qty ON rb (qty)');
      const { planChanges } = await import('../../src/ddl/alter.ts');
      const { startDesign } = await import('../../src/ddl/design.ts');
      const original = await conn.tableDefinition('main', 'rb');
      const edited = startDesign(original);
      edited.columns.find((c) => c.name === 'qty')!.type = 'TEXT';
      edited.columns.find((c) => c.name === 'name')!.nullable = false;
      const plan = planChanges(original, edited, 'sqlite');
      assert.deepEqual(plan.problems, []);
      assert.deepEqual(await conn.applyDdl(plan.steps.map((s) => s.sql)), { ok: true });
      assert.deepEqual(await raw.rows('SELECT id, name, qty FROM rb ORDER BY id'), [['1', 'a', '1'], ['2', 'b', '2']]);
      const after = await conn.tableDefinition('main', 'rb');
      assert.deepEqual([after.columns.find((c) => c.name === 'qty')?.type, after.indexes.map((i) => i.name)], ['TEXT', ['rb_qty']]);
      await raw.run('DROP TABLE rb');
    });
  });
}
