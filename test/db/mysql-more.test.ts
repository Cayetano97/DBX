// MySQL and MariaDB: writes, CSV export, ad-hoc queries, catalog and DDL against the dev containers (skipped when they are down).
import assert from 'node:assert/strict';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { RowBlock, type Cell } from '../../src/shared/codec.ts';
import { DEFAULT_CSV } from '../../src/worker/csv.ts';
import { writeLimits, type DbConnection, type QuerySession, type TableSession } from '../../src/worker/engine.ts';
import type { QueryEvent, RunSummary, WriteOp, WriteValue } from '../../src/worker/protocol.ts';
import { QueryRecorder, type RunOptions } from '../../src/worker/results.ts';
import { extraTargets, type Raw } from './helpers.ts';
import { dropSandbox, resetSandbox } from './sandbox.ts';

const available = (await extraTargets()).filter((t) => t.engine === 'mysql');
const CAP = 4096;
const v = (text: string): WriteValue => ({ t: 'v', v: text });
const NULL: WriteValue = { t: 'null' };
const DEFAULT: WriteValue = { t: 'default' };
const DEFAULTS: RunOptions = { maxRows: 1_000_000, maxBytes: 1 << 29, maxCellChars: 4096 };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const never = new AbortController().signal;

if (available.length === 0) test('MySQL write, export and query tests', { skip: 'dev containers are not running' }, () => {});

const rowsOf = (buffer: ArrayBuffer): Cell[][] => {
  const block = new RowBlock(buffer);
  return Array.from({ length: block.rows }, (_, r) => Array.from({ length: block.cols }, (_, c) => block.get(r, c)));
};

for (const target of available) {
  describe(`${target.name}: writes`, () => {
    let conn: DbConnection;
    let raw: Raw;
    const sessions: TableSession[] = [];
    const open = async (table: string, via?: DbConnection) => {
      const session = await (via ?? conn).openTable('sandbox', table, CAP);
      sessions.push(session);
      return session;
    };
    const scalar = async (sql: string) => (await raw.rows(sql))[0]?.[0];
    const update = (key: string[], ...cells: [column: string, original: string | null, value: WriteValue][]): WriteOp => ({ type: 'update', key, cells: cells.map(([column, original, value]) => ({ column, original, value })) });

    before(async () => {
      conn = await target.open();
      raw = await target.raw();
    });
    beforeEach(async () => {
      await resetSandbox(target, raw);
    });
    afterEach(async () => {
      writeLimits.lockTimeoutSeconds = 10;
      await Promise.all(sessions.splice(0).map((s) => s.close()));
    });
    after(async () => {
      await dropSandbox(target, raw);
      await raw.close();
      await conn.close();
    });

    test('what the table lets be written: keys, identity, generated columns, privileges', async () => {
      const items = await open('items');
      assert.equal(items.keyKind, 'primary');
      assert.deepEqual(items.write.privileges, { insert: true, update: true, delete: true });
      const id = items.write.columns[items.columns.findIndex((c) => c.name === 'id')];
      assert.deepEqual(id, { insertable: true, updatable: true, hasDefault: true }, 'AUTO_INCREMENT can be left out');
      const gen = await open('gen');
      const col = (name: string) => gen.write.columns[gen.columns.findIndex((c) => c.name === name)];
      assert.deepEqual(col('total'), { insertable: false, updatable: false, hasDefault: true }, 'stored generated');
      assert.deepEqual(col('virt'), { insertable: false, updatable: false, hasDefault: true }, 'virtual generated');
      assert.equal(col('a').updatable, true);
      const nokey = await open('nokey');
      assert.equal(nokey.keyKind, 'none');
      const ro = await target.openAs('dbx_ro');
      try {
        const readOnly = await open('items', ro);
        assert.deepEqual(readOnly.write.privileges, { insert: false, update: false, delete: false });
      } finally {
        await ro.close();
      }
    });

    test('updates a cell and nothing else; the same update again is a conflict', async () => {
      const s = await open('items');
      const op = update(['1'], ['name', 'alpha', v('changed')]);
      assert.deepEqual(await s.apply([op]), { ok: true, affected: 1 });
      assert.equal(await scalar(`SELECT name FROM sandbox.items WHERE id = 1`), 'changed');
      assert.equal(await scalar(`SELECT name FROM sandbox.items WHERE id = 2`), 'beta');
      const again = await s.apply([op]);
      assert.equal(again.ok, false);
      if (!again.ok) assert.deepEqual([again.at, again.kind], [0, 'conflict']);
    });

    test('setting a cell to the value it already has is not a conflict', async () => {
      const s = await open('items');
      assert.deepEqual(await s.apply([update(['1'], ['name', 'alpha', v('alpha')])]), { ok: true, affected: 1 });
    });

    test('every kind of value goes in and comes out: text, numbers, dates, binary, JSON, NULL, DEFAULT', async () => {
      const s = await open('items');
      const ok = await s.apply([
        update(['2'], ['qty', '20', v('21')], ['price', '2.50', v('99999999.99')], ['born', '2024-02-02', v('2025-03-04')], ['seen', '2024-02-02 11:30:15.000', v('2025-03-04 05:06:07.123')], ['doc', '{"b": 2}', v('{"c": 3}')], ['blob_col', '0xBEEF', v('0x00FF10')], ['active', '0', v('1')]),
        update(['1'], ['qty', '10', NULL], ['note', 'n1', v("it's \\ ok")]),
        update(['4'], ['active', '1', DEFAULT]),
      ]);
      assert.deepEqual(ok, { ok: true, affected: 3 });
      assert.deepEqual((await raw.rows('SELECT qty, price, born, seen, doc, HEX(blob_col), active FROM sandbox.items WHERE id = 2'))[0].slice(0, 3), ['21', '99999999.99', '2025-03-04']);
      assert.equal(await scalar('SELECT HEX(blob_col) FROM sandbox.items WHERE id = 2'), '00FF10');
      assert.equal(await scalar('SELECT qty FROM sandbox.items WHERE id = 1'), null);
      assert.equal(await scalar('SELECT note FROM sandbox.items WHERE id = 1'), "it's \\ ok");
      assert.equal(await scalar('SELECT active FROM sandbox.items WHERE id = 4'), '1');
    });

    test('big integers are compared as integers, not as doubles', async () => {
      const s = await open('bigkey');
      const ok = await s.apply([update(['9007199254740993'], ['v', 'b', v('changed')])]);
      assert.deepEqual(ok, { ok: true, affected: 1 });
      assert.deepEqual(await raw.rows('SELECT id, v FROM sandbox.bigkey ORDER BY id'), [['9007199254740992', 'a'], ['9007199254740993', 'changed']]);
    });

    test('inserts, with the key taken from AUTO_INCREMENT, and deletes', async () => {
      const s = await open('items');
      assert.deepEqual(await s.apply([{ type: 'insert', cells: [{ column: 'name', value: v('zeta') }, { column: 'qty', value: v('60') }, { column: 'id', value: DEFAULT }] }]), { ok: true, affected: 1 });
      assert.equal(await scalar("SELECT qty FROM sandbox.items WHERE name = 'zeta'"), '60');
      assert.deepEqual(await s.apply([{ type: 'delete', key: ['5'] }]), { ok: true, affected: 1 });
      assert.equal(await scalar('SELECT COUNT(*) FROM sandbox.items WHERE id = 5'), '0');
      const gone = await s.apply([{ type: 'delete', key: ['5'] }]);
      assert.equal(gone.ok, false);
      if (!gone.ok) assert.equal(gone.kind, 'conflict');
    });

    test('composite and text keys find their row', async () => {
      const pairs = await open('pairs');
      assert.deepEqual(await pairs.apply([update(['1', 'y'], ['val', 'one-y', v('changed')])]), { ok: true, affected: 1 });
      assert.equal(await scalar("SELECT val FROM sandbox.pairs WHERE a = 1 AND b = 'y'"), 'changed');
      assert.equal(await scalar("SELECT val FROM sandbox.pairs WHERE a = 1 AND b = 'x'"), 'one-x');
      const codes = await open('codes');
      assert.deepEqual(await codes.apply([update(['B2'], ['n', '2', v('22')])]), { ok: true, affected: 1 });
    });

    test('a failure undoes the whole save, and says which operation failed', async () => {
      const s = await open('checks');
      const result = await s.apply([update(['1'], ['name', 'one', v('uno')]), update(['2'], ['qty', '2', v('-5')])]);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.at, 1);
        assert.equal(result.kind, 'error');
      }
      assert.equal(await scalar('SELECT name FROM sandbox.checks WHERE id = 1'), 'one', 'rolled back');
      const dup = await s.apply([update(['1'], ['name', 'one', v('two')])]);
      assert.equal(dup.ok, false);
    });

    test('a row someone else changed is a conflict and nothing else is written', async () => {
      const s = await open('items');
      await raw.run('UPDATE sandbox.items SET qty = 11 WHERE id = 1');
      const result = await s.apply([update(['2'], ['name', 'beta', v('b2')]), update(['1'], ['qty', '10', v('12')])]);
      assert.equal(result.ok, false);
      if (!result.ok) assert.deepEqual([result.at, result.kind], [1, 'conflict']);
      assert.equal(await scalar('SELECT name FROM sandbox.items WHERE id = 2'), 'beta');
    });

    test('a row another session holds locked fails after the lock timeout, not never', async () => {
      const s = await open('items');
      const holder = await target.raw();
      try {
        await holder.run('START TRANSACTION');
        await holder.run('UPDATE sandbox.items SET qty = 99 WHERE id = 1');
        writeLimits.lockTimeoutSeconds = 1;
        const started = Date.now();
        const result = await s.apply([update(['1'], ['name', 'alpha', v('locked')])]);
        assert.equal(result.ok, false);
        assert.ok(Date.now() - started < 6000, `took ${Date.now() - started} ms`);
      } finally {
        await holder.run('ROLLBACK').catch(() => {});
        await holder.close();
      }
      assert.equal(await scalar('SELECT name FROM sandbox.items WHERE id = 1'), 'alpha');
    });

    test('the preview is the statements in the transaction, with the values written in', async () => {
      const s = await open('items');
      const sql = s.preview([update(['1'], ['name', 'alpha', v("it's")])]);
      assert.match(sql, /START TRANSACTION;/);
      assert.match(sql, /`name` = 'it''s'/);
      assert.match(sql, /COMMIT;/);
      assert.equal(await scalar('SELECT COUNT(*) FROM sandbox.items'), '5', 'nothing ran');
    });

    test('a column that cannot be written is refused before anything is sent', async () => {
      const s = await open('gen');
      const result = await s.apply([update(['1'], ['total', '3', v('9')])]);
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.message, /cannot be changed/);
    });
  });

  describe(`${target.name}: CSV export`, () => {
    let conn: DbConnection;
    let raw: Raw;
    const sessions: TableSession[] = [];
    const files: string[] = [];
    const file = () => {
      const path = join(tmpdir(), `dbx-mysql-${process.pid}-${files.length}.csv`);
      files.push(path);
      return path;
    };
    before(async () => {
      conn = await target.open();
      raw = await target.raw();
      await resetSandbox(target, raw);
    });
    after(async () => {
      await Promise.all(sessions.map((s) => s.close().catch(() => {})));
      for (const f of files) rmSync(f, { force: true });
      await dropSandbox(target, raw);
      await raw.close();
      await conn.close();
    });

    test('every column as the server writes it, values whole, in the order of the key', async () => {
      const s = await conn.openTable('sandbox', 'items', 8);
      sessions.push(s);
      const path = file();
      const result = await s.exportCsv({ path, columns: s.columns.map((c) => c.name), options: DEFAULT_CSV }, () => {}, never);
      const lines = readFileSync(path, 'utf8').split('\r\n');
      assert.equal(lines[0], s.columns.map((c) => c.name).join(','));
      assert.equal(result.rows, 5);
      assert.ok(lines[1].startsWith('1,alpha,10,1.50,'), lines[1]);
      assert.ok(lines[1].includes('0xCAFE'), lines[1]);
      assert.ok(lines[1].includes('9007199254740993'), 'a big integer is exact');
      assert.ok(lines[3].startsWith('3,gamma,,'), lines[3]);
      assert.equal(result.bytes, statSync(path).size);
    });

    test('the view that is on: sorted, filtered, some columns', async () => {
      const s = await conn.openTable('sandbox', 'items', CAP);
      sessions.push(s);
      await s.setView({ sort: [{ column: 'name', desc: true }], filter: 'qty >= 20' });
      const path = file();
      const result = await s.exportCsv({ path, columns: ['name', 'id'], options: { ...DEFAULT_CSV, newline: '\n' } }, () => {}, never);
      assert.equal(readFileSync(path, 'utf8'), 'name,id\nepsilon,5\ndelta,4\nbeta,2\n');
      assert.equal(result.rows, 3);
    });

    test('a cancelled export leaves nothing behind', async () => {
      const s = await conn.openTable('dbx', 'bench_rows', CAP);
      sessions.push(s);
      const path = file();
      const abort = new AbortController();
      const pending = s.exportCsv({ path, columns: s.columns.map((c) => c.name), options: DEFAULT_CSV }, (rows) => rows > 1000 && abort.abort(), abort.signal);
      const result = await pending;
      assert.equal(result.cancelled, true);
      assert.throws(() => statSync(path));
    });
  });

  describe(`${target.name}: queries`, () => {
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
      const summary: RunSummary = await s.run(units, recorder);
      return { summary, events, recorder };
    };
    const window = (r: Awaited<ReturnType<typeof run>>, set = 0) => rowsOf(r.recorder.window(set, 0, 256));
    const messages = (r: Awaited<ReturnType<typeof run>>) => r.events.filter((e) => e.kind === 'message').map((e) => (e as Extract<QueryEvent, { kind: 'message' }>).text);

    before(async () => {
      conn = await target.open();
    });
    afterEach(async () => {
      await Promise.all(open.splice(0).map((s) => s.close()));
    });
    after(async () => {
      await conn.close();
    });

    test('a select streams columns, rows and the end of its set', async () => {
      const s = await session();
      const r = await run(s, ["select 1 as a, 'x' as b union all select 2, 'y'"]);
      assert.equal(r.summary.status, 'done');
      assert.deepEqual(r.events.map((e) => e.kind).filter((k) => k !== 'rows'), ['statement', 'columns', 'set-done', 'statement-done']);
      assert.deepEqual(window(r), [['1', 'x'], ['2', 'y']]);
    });

    test('several statements, one set each; a statement with no rows says what it did', async () => {
      const s = await session();
      const r = await run(s, ['select 1 as a', 'select 2 as b, 3 as c', 'create temporary table dbx_t (a int)', 'insert into dbx_t values (1), (2), (3)', 'update dbx_t set a = a + 1 where a > 1', 'select a from dbx_t order by a']);
      assert.equal(r.summary.status, 'done');
      assert.deepEqual(window(r, 0), [['1']]);
      assert.deepEqual(window(r, 1), [['2', '3']]);
      assert.deepEqual(window(r, 2), [['1'], ['3'], ['4']]);
      const done = r.events.filter((e) => e.kind === 'statement-done') as Extract<QueryEvent, { kind: 'statement-done' }>[];
      assert.deepEqual(done.slice(3, 5).map((d) => d.affected), [3, 2]);
      assert.ok(messages(r).some((m) => /Rows matched: 2/.test(m)), messages(r).join('|'));
    });

    test('a failing statement stops the run, says which one, why, and where', async () => {
      const s = await session();
      const r = await run(s, ['select 1', 'selec 2', 'select 3']);
      assert.equal(r.summary.status, 'failed');
      assert.equal(r.summary.error?.statement, 1);
      assert.match(r.summary.error?.message ?? '', /syntax/i);
      assert.equal(r.summary.error?.code, 'ER_PARSE_ERROR');
      assert.equal(r.events.some((e) => e.kind === 'statement' && e.statement === 2), false);
    });

    test('a stored procedure that returns several sets, and the variables that last between runs', async () => {
      const s = await session();
      await run(s, ['drop procedure if exists dbx_sets', 'create procedure dbx_sets() begin select 1 as a; select 2 as b; end']);
      const r = await run(s, ['call dbx_sets()']);
      assert.equal(r.summary.status, 'done');
      assert.deepEqual([window(r, 0), window(r, 1)], [[['1']], [['2']]]);
      await run(s, ['drop procedure dbx_sets']);
      await run(s, ['set @dbx_x = 5', 'create temporary table dbx_keep as select 7 as v']);
      const again = await run(s, ['select @dbx_x as x, (select v from dbx_keep) as v']);
      assert.deepEqual(window(again), [['5', '7']]);
      const other = await session();
      assert.equal((await run(other, ['select @dbx_x as x'])).recorder.cell(0, 0, 0), null, 'another session has its own variables');
    });

    test('a transaction stays open between runs', async () => {
      const s = await session();
      await run(s, ['create temporary table dbx_tx (a int) engine=InnoDB', 'start transaction', 'insert into dbx_tx values (1)']);
      assert.deepEqual(window(await run(s, ['select count(*) from dbx_tx'])), [['1']]);
      await run(s, ['rollback']);
      assert.deepEqual(window(await run(s, ['select count(*) from dbx_tx'])), [['0']]);
    });

    test('values arrive as text, exactly: decimals, big integers, dates, binary, JSON, NULL, unicode', async () => {
      const s = await session();
      const r = await run(s, ["select cast(1.50 as decimal(10,2)) as n, 9007199254740993 as big, cast('2026-01-02 03:04:05.123456' as datetime(6)) as d, x'CAFE' as b, json_object('a', 1) as j, null as nul, 'üñí' as s, cast(1 as unsigned) as u"]);
      assert.deepEqual(window(r)[0], ['1.50', '9007199254740993', '2026-01-02 03:04:05.123456', '0xCAFE', '{"a": 1}', null, 'üñí', '1']);
      const columns = (r.events.find((e) => e.kind === 'columns') as Extract<QueryEvent, { kind: 'columns' }>).columns;
      assert.deepEqual(columns.slice(0, 3).map((c) => c.kind), ['number', 'number', 'datetime']);
      assert.equal(columns[3].kind, 'binary');
    });

    test('Cancel reaches the server: a statement that would run a minute ends cancelled, quickly', async () => {
      const s = await session();
      const recorder = new QueryRecorder(DEFAULTS, () => {});
      const started = Date.now();
      const running = s.run(['select sleep(60)'], recorder);
      await sleep(500);
      await s.cancel();
      const summary = await running;
      assert.equal(summary.status, 'cancelled');
      assert.ok(Date.now() - started < 8000);
      assert.equal((await run(s, ['select 1'])).summary.status, 'done', 'the session works again');
    });

    test('the row limit stops the statement', async () => {
      const s = await session();
      const r = await run(s, ['select a.ordinal_position as i from information_schema.columns a cross join information_schema.columns b limit 100000'], { maxRows: 500 });
      const done = r.events.find((e) => e.kind === 'set-done') as Extract<QueryEvent, { kind: 'set-done' }>;
      assert.deepEqual([done.rows, done.truncated], [500, 'rows']);
    });

    test('a cell cut at the limit is whole one call away', async () => {
      const s = await session();
      const r = await run(s, ["select repeat('x', 10000) as big"], { maxCellChars: 100 });
      assert.equal(window(r)[0][0]?.length, 101);
      assert.equal(r.recorder.cell(0, 0, 0)?.length, 10000);
    });
  });

  describe(`${target.name}: catalog and DDL`, () => {
    let conn: DbConnection;
    let raw: Raw;
    before(async () => {
      conn = await target.open();
      raw = await target.raw();
      await resetSandbox(target, raw);
      await raw.run('CREATE VIEW sandbox.v_items AS SELECT id, name FROM sandbox.items WHERE qty > 10');
      await raw.run('CREATE FUNCTION sandbox.add_one(n int, label varchar(10)) RETURNS int DETERMINISTIC RETURN n + 1');
      await raw.run('CREATE PROCEDURE sandbox.do_it(IN a int, OUT b int) SET b = a + 1');
      await raw.run('CREATE TRIGGER sandbox.items_bi BEFORE INSERT ON sandbox.items FOR EACH ROW SET NEW.name = UPPER(NEW.name)');
    });
    after(async () => {
      await dropSandbox(target, raw);
      await raw.close();
      await conn.close();
    });

    test('functions, procedures and triggers', async () => {
      const fns = await conn.functions('sandbox');
      const byName = Object.fromEntries(fns.map((f) => [f.name, f]));
      assert.equal(byName.add_one.kind, 'function');
      assert.match(byName.add_one.args, /n int/);
      assert.match(byName.add_one.returns, /int/);
      assert.equal(byName.do_it.kind, 'procedure');
      assert.match(byName.do_it.args, /OUT b/i);
      const triggers = await conn.triggers('sandbox');
      assert.deepEqual(triggers.map((t) => [t.name, t.table]), [['items_bi', 'items']]);
      assert.match(triggers[0].summary, /BEFORE INSERT/i);
    });

    test('foreign keys, from either side', async () => {
      const kids = await conn.foreignKeys('sandbox', 'kids');
      assert.deepEqual(kids.map((k) => [k.name, k.table, k.columns, k.refTable, k.refColumns]), [['kids_item', 'kids', ['item_id'], 'items', ['id']]]);
      const items = await conn.foreignKeys('sandbox', 'items');
      assert.equal(items.length, 1);
      assert.equal(items[0].table, 'kids');
    });

    test('definitions of a view, a routine and a trigger', async () => {
      assert.match((await conn.definition('sandbox', 'v_items', 'view')).text ?? '', /select/i);
      assert.match((await conn.definition('sandbox', 'add_one', 'function')).text ?? '', /CREATE .*FUNCTION/i);
      assert.match((await conn.definition('sandbox', 'do_it', 'procedure')).text ?? '', /CREATE .*PROCEDURE/i);
      assert.match((await conn.definition('sandbox', 'items_bi', 'trigger')).text ?? '', /CREATE .*TRIGGER/i);
    });

    test('a table as its definition: types, defaults, auto-increment, keys, checks, foreign keys', async () => {
      const items = await conn.tableDefinition('sandbox', 'items');
      const col = (name: string) => items.columns.find((c) => c.name === name)!;
      assert.equal(col('id').identity?.mode, 'by default');
      assert.equal(col('name').type, 'varchar(100)');
      assert.equal(col('name').nullable, false);
      assert.match(col('name').default ?? '', /unnamed/);
      assert.equal(col('price').type, 'decimal(10,2)');
      assert.deepEqual(items.primaryKey?.columns, [{ name: 'id' }]);
      const checks = await conn.tableDefinition('sandbox', 'checks');
      assert.equal(checks.checks.length, 1);
      assert.match(checks.checks[0].expr, /qty/);
      assert.deepEqual(checks.uniques.map((u) => u.columns), [[{ name: 'name' }]]);
      const kids = await conn.tableDefinition('sandbox', 'kids');
      assert.deepEqual([kids.foreignKeys[0].refTable, kids.foreignKeys[0].columns], ['items', ['item_id']]);
      const gen = await conn.tableDefinition('sandbox', 'gen');
      assert.equal(gen.columns.find((c) => c.name === 'total')?.generated?.stored, true);
      assert.equal(gen.columns.find((c) => c.name === 'virt')?.generated?.stored, false);
    });

    test('DDL applies in order; the first failure says which statement and that earlier ones stay', async () => {
      const ok = await conn.applyDdl(['CREATE TABLE sandbox.ddl_a (id int PRIMARY KEY, n int)', 'ALTER TABLE sandbox.ddl_a ADD COLUMN m varchar(10)', 'CREATE INDEX ddl_a_n ON sandbox.ddl_a (n)']);
      assert.deepEqual(ok, { ok: true });
      assert.equal((await conn.columns('sandbox', 'ddl_a')).length, 3);
      const bad = await conn.applyDdl(['CREATE TABLE sandbox.ddl_b (id int)', 'CREATE TABLE sandbox.ddl_b (id int)']);
      assert.equal(bad.ok, false);
      if (!bad.ok) {
        assert.equal(bad.at, 1);
        assert.match(bad.message, /already exists/);
        assert.match(bad.message, /already applied/i);
      }
    });
  });
}
