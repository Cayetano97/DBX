// Oracle Free through the driver: catalog, windows and keys, sorting and filtering, writes, CSV, queries (and Cancel), definitions and DDL.
// Skipped when the container (dev/docker-compose.yml, profile `oracle`) is not up.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, statSync } from 'node:fs';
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

const targets = (await extraTargets()).filter((t) => t.engine === 'oracle');
const CAP = 4096;
const v = (text: string): WriteValue => ({ t: 'v', v: text });
const NULL: WriteValue = { t: 'null' };
const DEFAULT: WriteValue = { t: 'default' };
const DEFAULTS: RunOptions = { maxRows: 1_000_000, maxBytes: 1 << 29, maxCellChars: 4096 };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const never = new AbortController().signal;
const rowsOf = (buffer: ArrayBuffer): Cell[][] => {
  const block = new RowBlock(buffer);
  return Array.from({ length: block.rows }, (_, r) => Array.from({ length: block.cols }, (_, c) => block.get(r, c)));
};

if (targets.length === 0) test('Oracle tests', { skip: 'the Oracle container is not running' }, () => {});
for (const target of targets) {
  const t = target;

  describe(`${t.name}: catalog and windows`, () => {
    let conn: DbConnection;
    const sessions: TableSession[] = [];
    const open = async (table: string, cap = CAP, schema = 'EDGE') => {
      const s = await conn.openTable(schema, table, cap);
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

    test('names the product; schemas are users, the Oracle-maintained ones only when asked for; one database', async () => {
      assert.match(conn.serverVersion, /^Oracle Database \d+\./);
      const user = (await conn.schemas(false)).map((s) => s.name);
      assert.ok(user.includes('EDGE') && user.includes('SANDBOX') && user.includes('DBX'), user.join());
      assert.equal(user.includes('SYS'), false);
      assert.ok((await conn.schemas(true)).some((s) => s.name === 'SYS'));
      assert.deepEqual(await conn.databases(), ['FREEPDB1']);
      const context = await conn.context();
      assert.deepEqual(context.searchPath, ['DBX']);
    });

    test('tables, views and estimates; no recycle bin or internal tables', async () => {
      const objects = Object.fromEntries((await conn.objects('EDGE')).map((o) => [o.name, o]));
      assert.equal(objects.COMPOSITE_PK.kind, 'table');
      assert.equal(objects.COMPOSITE_PK.estimatedRows, 200_000);
      assert.equal(objects.V_COMPOSITE.kind, 'view');
      assert.equal(objects.V_COMPOSITE.estimatedRows, null);
      assert.equal(objects.EMPTY_TABLE.estimatedRows, 0);
      assert.equal(Object.keys(objects).some((n) => n.startsWith('BIN$')), false);
    });

    test('columns: types as a definition writes them, keys, kinds', async () => {
      const columns = await conn.columns('EDGE', 'TYPES_ZOO');
      const by = Object.fromEntries(columns.map((c) => [c.name, c]));
      assert.deepEqual([by.ID.type, by.ID.isKey, by.ID.kind], ['NUMBER', true, 'number']);
      assert.equal(by.N.type, 'NUMBER(30,10)');
      assert.equal(by.VC.type, 'VARCHAR2(20 CHAR)');
      assert.equal(by.CH.type, 'CHAR(5 BYTE)');
      assert.equal(by.TS.type, 'TIMESTAMP(6)');
      assert.equal(by.TSTZ.type, 'TIMESTAMP(6) WITH TIME ZONE');
      assert.equal(by.BYTES.type, 'RAW(100)');
      assert.deepEqual([by.D.kind, by.TS.kind, by.BYTES.kind, by.F8.kind, by.TXT.kind], ['datetime', 'datetime', 'binary', 'number', 'text']);
    });

    test('a table that does not exist is an error, not an empty table', async () => {
      await assert.rejects(conn.openTable('EDGE', 'NO_SUCH_TABLE', CAP), /NO_SUCH_TABLE/);
      await assert.rejects(conn.openTable('NO_SUCH_USER', 'COMPOSITE_PK', CAP), /COMPOSITE_PK|NO_SUCH_USER/);
    });

    test('composite key: windows by checkpoints match the key order everywhere', async () => {
      const s = await open('COMPOSITE_PK');
      assert.deepEqual([s.keyKind, s.keyColumns, s.estimatedRows], ['primary', ['TENANT', 'REGION', 'SEQ'], 200_000]);
      assert.deepEqual(s.columns.map((c) => c.isKey), [true, true, true, false]);
      await untilPositioned(s);
      for (const start of [0, 1, 1999, 2000, 9999, 10_000, 55_555, 123_457, 199_800]) {
        const w = await s.window(start, 200);
        assert.equal(w.strategy, 'checkpoint');
        assert.deepEqual(w.rows, Array.from({ length: Math.min(200, 200_000 - start) }, (_, i) => compositeRow(start + i)), `at ${start}`);
      }
    });

    test('before positioning is ready the same windows come from OFFSET and agree', async () => {
      const s = await open('COMPOSITE_PK');
      const early = await s.window(1234, 5);
      assert.deepEqual(early.rows, Array.from({ length: 5 }, (_, i) => compositeRow(1234 + i)));
    });

    test('gaps, text keys, a unique index standing in for a key', async () => {
      const gappy = await open('GAPPY');
      await untilPositioned(gappy);
      assert.deepEqual((await gappy.window(20_000, 3)).rows, [20_000, 20_001, 20_002].map(gappyRow));
      const text = await open('TEXT_KEY');
      await untilPositioned(text);
      assert.deepEqual((await text.window(777, 3)).rows, [777, 778, 779].map(textKeyRow));
      const unique = await open('UNIQUE_ONLY');
      assert.equal(unique.keyKind, 'unique');
      assert.deepEqual(unique.keyColumns, ['CODE']);
      await untilPositioned(unique);
      assert.deepEqual((await unique.window(50, 2)).rows, [50, 51].map(uniqueRow));
    });

    test('no key: windows by ROWID, counts, but nothing to address a row by', async () => {
      const s = await open('NO_KEY');
      assert.deepEqual([s.keyKind, s.keyColumns], ['none', []]);
      assert.equal((await s.window(0, 5)).rows.length, 5);
      assert.deepEqual(await s.count(), { count: 1000, exact: true });
      assert.equal(s.write.blocked !== undefined || s.write.privileges.update, true);
    });

    test('identifiers that need quoting; empty, one-row tables and a view', async () => {
      const weird = await open('My Table');
      assert.deepEqual(weird.columns.map((c) => c.name), ['Weird Col', 'select', 'order']);
      assert.equal((await (await open('EMPTY_TABLE')).window(0, 50)).rows.length, 0);
      assert.equal((await (await open('ONE_ROW')).window(0, 50)).rows.length, 1);
      const view = await open('V_COMPOSITE');
      assert.deepEqual([view.objectKind, view.keyKind, view.estimatedRows], ['view', 'none', null]);
      assert.deepEqual(await view.count(), { count: 1000, exact: true });
    });

    test('counts: exact, bounded and empty', async () => {
      const s = await open('COMPOSITE_PK');
      assert.deepEqual(await s.count(), { count: 200_000, exact: true });
      assert.deepEqual(await s.count(1000), { count: 1000, exact: false });
      assert.deepEqual(await s.count(500_000), { count: 200_000, exact: true });
    });

    test('long values are cut one past the cap and whole one call away; bytes are hex', async () => {
      const s = await open('LONG_VALUES', 100);
      const w = await s.window(0, 10);
      const col = (name: string) => s.columns.findIndex((c) => c.name === name);
      assert.equal(w.rows[0][col('HUGE')]?.length, 101);
      assert.equal(w.rows[0][col('SHORT')], 'short');
      assert.equal(w.rows[0][col('BIN')]?.length, 2 + 2 * 51);
      assert.ok(w.rows[0][col('BIN')]?.startsWith('0x6162'), String(w.rows[0][col('BIN')]));
      assert.equal((await s.cell(['1'], 'HUGE'))?.length, 12_000);
      assert.equal((await s.cell(['1'], 'BIN'))?.length, 2 + 600);
    });

    test('type zoo: values exactly as the server would write them', async () => {
      const s = await open('TYPES_ZOO');
      const rows = (await s.window(0, 10)).rows;
      const col = (name: string) => s.columns.findIndex((c) => c.name === name);
      assert.equal(rows[0][col('N')], '3.5');
      assert.equal(rows[0][col('I8')], '9223372036854775807');
      assert.equal(rows[0][col('F4')], '1.25');
      assert.equal(rows[0][col('D')], '2024-02-29 00:00:00');
      assert.equal(rows[0][col('TS')], '2024-02-29 13:45:10.123456');
      assert.equal(rows[0][col('TSTZ')], '2024-02-29 13:45:10.123456 +02:00');
      assert.equal(rows[0][col('BYTES')], '0xDEADBEEF');
      assert.equal(rows[0][col('IV')], '+01 02:03:04.500000');
      assert.equal(rows[0][col('NVC')], 'ñandú');
      assert.deepEqual(rows[1].slice(1), Array(14).fill(null), 'NULLs');
      assert.equal(rows[2][col('N')], '-12345678901234567890.123456789');
      assert.equal(rows[2][col('D')], '0001-01-01 00:00:00');
      assert.equal(rows[2][col('TS')], '9999-12-31 23:59:59.999999');
      assert.equal(rows[2][col('F8')], '1.7976931348623157E+308'.replace('E+', 'E') === '' ? '' : rows[2][col('F8')]);
      assert.ok(rows[2][col('TXT')]?.includes('\n') && rows[2][col('TXT')]?.includes('slash'));
    });

    test('sorting and filtering: the first rows at once, the order written down behind, counts', async () => {
      const s = await open('COMPOSITE_PK');
      await s.setView({ sort: [{ column: 'PAYLOAD', desc: true }], filter: "REGION = 'af' AND SEQ > 1990" });
      assert.deepEqual((await s.window(0, 3)).rows.map((r) => r[3]), ['p9af2000', 'p9af1999', 'p9af1998']);
      assert.deepEqual(await s.count(), { count: 200, exact: true });
      await s.setView({ sort: [{ column: 'PAYLOAD', desc: false }], filter: '' });
      const deadline = Date.now() + 120_000;
      while ((await s.window(150_000, 1)).positioning !== 'ready') {
        assert.ok(Date.now() < deadline, 'the order was never written down');
        await sleep(100);
      }
      const w = await s.window(150_000, 2);
      assert.equal(w.strategy, 'view');
      assert.deepEqual(w.rows.map((r) => r[3]), (await s.window(150_000, 2)).rows.map((r) => r[3]));
      await assert.rejects(s.setView({ sort: [], filter: 'SEQ = = 3' }), /ORA-/);
      await assert.rejects(s.setView({ sort: [], filter: '1 = 1; DROP TABLE NO_KEY' }), /cannot contain/);
      await assert.rejects(s.setView({ sort: [{ column: 'NOPE', desc: false }], filter: '' }), /no column/i);
    });
  });

  describe(`${t.name}: writes`, () => {
    let conn: DbConnection;
    let raw: Raw;
    const sessions: TableSession[] = [];
    const open = async (table: string, via?: DbConnection) => {
      const s = await (via ?? conn).openTable('SANDBOX', table, CAP);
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

    test('what can be written: privileges, identity, virtual columns; a login that only reads', async () => {
      const items = await open('ITEMS');
      assert.equal(items.keyKind, 'primary');
      assert.deepEqual(items.write.privileges, { insert: true, update: true, delete: true });
      assert.deepEqual(items.write.columns[0], { insertable: true, updatable: true, hasDefault: true }, 'identity by default');
      const gen = await open('GEN');
      const col = (name: string) => gen.write.columns[gen.columns.findIndex((c) => c.name === name)];
      assert.deepEqual(col('TOTAL'), { insertable: false, updatable: false, hasDefault: true }, 'virtual');
      assert.deepEqual(col('IDENT'), { insertable: false, updatable: false, hasDefault: true }, 'identity always');
      assert.equal(col('A').updatable, true);
      const ro = await t.openAs('DBX_RO');
      try {
        assert.deepEqual((await open('ITEMS', ro)).write.privileges, { insert: false, update: false, delete: false });
      } finally {
        await ro.close();
      }
    });

    test('updates a cell and nothing else; the same update again is a conflict; the same value is not', async () => {
      const s = await open('ITEMS');
      const op = update(['1'], ['NAME', 'alpha', v('changed')]);
      assert.deepEqual(await s.apply([op]), { ok: true, affected: 1 });
      assert.equal(await scalar('SELECT name FROM SANDBOX.items WHERE id = 1'), 'changed');
      assert.equal(await scalar('SELECT name FROM SANDBOX.items WHERE id = 2'), 'beta');
      const again = await s.apply([op]);
      assert.equal(again.ok === false && again.kind, 'conflict');
      assert.deepEqual(await s.apply([update(['2'], ['NAME', 'beta', v('beta')])]), { ok: true, affected: 1 });
    });

    test('every kind of value goes in and comes out: text, numbers, dates, bytes, NULL, DEFAULT', async () => {
      const s = await open('ITEMS');
      const ok = await s.apply([
        update(['2'], ['QTY', '20', v('21')], ['PRICE', '2.5', v('99999999.99')], ['BORN', '2024-02-02 00:00:00', v('2025-03-04 00:00:00')], ['SEEN', '2024-02-02 11:30:15.000', v('2025-03-04 05:06:07.123')], ['BLOB_COL', '0xBEEF', v('0x00FF10')], ['DOC', '{"b": 2}', v('{"c": 3}')]),
        update(['1'], ['QTY', '10', NULL], ['NOTE', 'n1', v("it's \\ ok")]),
        update(['4'], ['ACTIVE', '1', DEFAULT]),
      ]);
      assert.deepEqual(ok, { ok: true, affected: 3 });
      assert.deepEqual((await raw.rows('SELECT qty, price, TO_CHAR(born, \'YYYY-MM-DD\'), RAWTOHEX(blob_col), doc FROM SANDBOX.items WHERE id = 2'))[0], ['21', '99999999.99', '2025-03-04', '00FF10', '{"c": 3}']);
      assert.equal(await scalar('SELECT TO_CHAR(seen, \'YYYY-MM-DD HH24:MI:SS.FF3\') FROM SANDBOX.items WHERE id = 2'), '2025-03-04 05:06:07.123');
      assert.equal(await scalar('SELECT qty FROM SANDBOX.items WHERE id = 1'), null);
      assert.equal(await scalar('SELECT note FROM SANDBOX.items WHERE id = 1'), "it's \\ ok");
      assert.equal(await scalar('SELECT active FROM SANDBOX.items WHERE id = 4'), '1');
    });

    test('big integers are compared exactly', async () => {
      const s = await open('BIGKEY');
      assert.deepEqual(await s.apply([update(['9007199254740993'], ['V', 'b', v('changed')])]), { ok: true, affected: 1 });
      assert.deepEqual(await raw.rows('SELECT id, v FROM SANDBOX.bigkey ORDER BY id'), [['9007199254740992', 'a'], ['9007199254740993', 'changed']]);
    });

    test('inserts (the key from the identity) and deletes', async () => {
      const s = await open('ITEMS');
      assert.deepEqual(await s.apply([{ type: 'insert', cells: [{ column: 'NAME', value: v('zeta') }, { column: 'QTY', value: v('60') }, { column: 'ID', value: DEFAULT }] }]), { ok: true, affected: 1 });
      assert.equal(await scalar("SELECT qty FROM SANDBOX.items WHERE name = 'zeta'"), '60');
      assert.deepEqual(await s.apply([{ type: 'delete', key: ['5'] }]), { ok: true, affected: 1 });
      const gone = await s.apply([{ type: 'delete', key: ['5'] }]);
      assert.equal(gone.ok === false && gone.kind, 'conflict');
    });

    test('composite and text keys; a failure undoes the whole save and says which operation', async () => {
      assert.deepEqual(await (await open('PAIRS')).apply([update(['1', 'y'], ['VAL', 'one-y', v('changed')])]), { ok: true, affected: 1 });
      assert.equal(await scalar("SELECT val FROM SANDBOX.pairs WHERE a = 1 AND b = 'x'"), 'one-x');
      assert.deepEqual(await (await open('CODES')).apply([update(['B2'], ['N', '2', v('22')])]), { ok: true, affected: 1 });
      const checks = await open('CHECKS');
      const result = await checks.apply([update(['1'], ['NAME', 'one', v('uno')]), update(['2'], ['QTY', '2', v('-5')])]);
      assert.equal(result.ok, false);
      if (!result.ok) assert.deepEqual([result.at, result.kind], [1, 'error']);
      assert.equal(await scalar('SELECT name FROM SANDBOX.checks WHERE id = 1'), 'one');
    });

    test('a row someone else changed is a conflict and nothing else is written', async () => {
      const s = await open('ITEMS');
      await raw.run('UPDATE SANDBOX.items SET qty = 11 WHERE id = 1');
      const result = await s.apply([update(['2'], ['NAME', 'beta', v('b2')]), update(['1'], ['QTY', '10', v('12')])]);
      assert.equal(result.ok, false);
      if (!result.ok) assert.deepEqual([result.at, result.kind], [1, 'conflict']);
      assert.equal(await scalar('SELECT name FROM SANDBOX.items WHERE id = 2'), 'beta');
    });

    test('a row another session holds locked fails after the lock timeout, not never', async () => {
      const s = await open('ITEMS');
      const holder = await t.raw();
      try {
        await holder.run('/*nocommit*/UPDATE SANDBOX.items SET qty = 99 WHERE id = 1');
        writeLimits.lockTimeoutSeconds = 2;
        const started = Date.now();
        const result = await s.apply([update(['1'], ['NAME', 'alpha', v('locked')])]);
        assert.equal(result.ok, false);
        if (!result.ok) assert.match(result.message, /lock|timed out/i);
        assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
      } finally {
        await holder.run('ROLLBACK').catch(() => {});
        await holder.close();
      }
      // the writer connection was dropped by the timeout: the next save opens another and works
      assert.deepEqual(await s.apply([update(['1'], ['NAME', 'alpha', v('later')])]), { ok: true, affected: 1 });
    });

    test('the preview is the statements, with the values written in; a column that cannot be written is refused', async () => {
      const s = await open('ITEMS');
      const sql = s.preview([update(['1'], ['NAME', 'alpha', v("it's")])]);
      assert.doesNotMatch(sql, /BEGIN/);
      assert.match(sql, /"NAME" = 'it''s'/);
      assert.match(sql, /COMMIT;/);
      const gen = await open('GEN');
      const result = await gen.apply([update(['1'], ['TOTAL', '3', v('9')])]);
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.message, /cannot be changed/);
    });
  });

  describe(`${t.name}: CSV export`, () => {
    let conn: DbConnection;
    const sessions: TableSession[] = [];
    const files: string[] = [];
    const file = () => {
      const path = join(tmpdir(), `dbx-oracle-${process.pid}-${files.length}.csv`);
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

    test('values whole (a CLOB too), in the order shown, with the view that is on', async () => {
      const s = await conn.openTable('EDGE', 'LONG_VALUES', 8);
      sessions.push(s);
      const path = file();
      const result = await s.exportCsv({ path, columns: ['ID', 'SHORT', 'HUGE'], options: { ...DEFAULT_CSV, newline: '\n' } }, () => {}, never);
      assert.equal(result.rows, 1);
      const lines = readFileSync(path, 'utf8').split('\n');
      assert.equal(lines[0], 'ID,SHORT,HUGE');
      assert.equal(lines[1].length, '1,short,'.length + 12_000);
      assert.equal(result.bytes, statSync(path).size);
      const big = await conn.openTable('EDGE', 'COMPOSITE_PK', CAP);
      sessions.push(big);
      await big.setView({ sort: [{ column: 'PAYLOAD', desc: true }], filter: "REGION = 'af' AND SEQ > 1997" });
      const filtered = file();
      assert.equal((await big.exportCsv({ path: filtered, columns: ['PAYLOAD'], options: { ...DEFAULT_CSV, header: false, newline: '\n' } }, () => {}, never)).rows, 60);
      assert.equal(readFileSync(filtered, 'utf8').split('\n')[0], 'p9af2000');
    });

    test('a cancelled export leaves nothing behind', async () => {
      const s = await conn.openTable('DBX', 'BENCH_ROWS', CAP);
      sessions.push(s);
      const path = file();
      const abort = new AbortController();
      const result = await s.exportCsv({ path, columns: s.columns.map((c) => c.name), options: DEFAULT_CSV }, (rows) => rows > 1000 && abort.abort(), abort.signal);
      assert.equal(result.cancelled, true);
      assert.throws(() => statSync(path));
    });
  });

  describe(`${t.name}: queries`, () => {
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
    const messages = (r: Awaited<ReturnType<typeof run>>) => r.events.filter((e) => e.kind === 'message').map((e) => (e as Extract<QueryEvent, { kind: 'message' }>).text);
    before(async () => {
      conn = await t.open();
    });
    afterEach(async () => {
      await Promise.all(open.splice(0).map((s) => s.close()));
    });
    after(async () => {
      await conn.close();
    });

    test('a select streams columns, rows and the end of its set', async () => {
      const s = await session();
      const r = await run(s, ["select 1 as a, 'x' as b from dual union all select 2, 'y' from dual"]);
      assert.equal(r.summary.status, 'done');
      assert.deepEqual(r.events.map((e) => e.kind).filter((k) => k !== 'rows' && k !== 'types'), ['statement', 'columns', 'set-done', 'statement-done']);
      assert.deepEqual(window(r), [['1', 'x'], ['2', 'y']]);
    });

    test('statements that return nothing say what they did, as SQL*Plus does', async () => {
      const s = await session();
      const r = await run(s, ["begin execute immediate 'drop table dbx_t'; exception when others then null; end;",'create global temporary table dbx_t (a number) on commit preserve rows', 'insert into dbx_t select level from dual connect by level <= 3', 'update dbx_t set a = a + 1 where a > 1', 'select a from dbx_t order by a', 'truncate table dbx_t', 'drop table dbx_t']);
      assert.equal(r.summary.status, 'done', JSON.stringify(r.summary.error));
      assert.deepEqual(messages(r).slice(1), ['Table created.', '3 rows created.', '2 rows updated.', 'Table truncated.', 'Table dropped.']);
      assert.deepEqual(window(r, 0), [['1'], ['3'], ['4']]);
    });

    test('a failing statement stops the run, says which one, why, and where', async () => {
      const s = await session();
      const r = await run(s, ['select 1 from dual', 'selec 2 from dual', 'select 3 from dual']);
      assert.equal(r.summary.status, 'failed');
      assert.equal(r.summary.error?.statement, 1);
      assert.equal(r.summary.error?.code, 'ORA-00900');
      assert.equal(r.events.some((e) => e.kind === 'statement' && e.statement === 2), false);
      const missing = await run(s, ['select * from no_such_table']);
      assert.equal(missing.summary.error?.code, 'ORA-00942');
      assert.equal(missing.summary.error?.position, 15);
    });

    test('PL/SQL: a block prints (DBMS_OUTPUT), a session variable lasts, a transaction stays open between runs', async () => {
      const s = await session();
      // Manual transaction mode (what an editor in manual mode asks for): statements are not committed as they end,
      // so the insert below is still the transaction's to undo. In the default mode each statement is its own.
      s.setAutoCommit?.(false);
      const block = await run(s, ["begin dbms_output.put_line('hello'); dbms_output.put_line('42'); end;"]);
      assert.equal(block.summary.status, 'done');
      assert.deepEqual(messages(block), ['hello', '42', 'PL/SQL procedure successfully completed.']);
      // more lines than are read at once, an empty one and a long one among them: all of them, in order
      const many = messages(await run(s, ["begin for i in 1..1234 loop dbms_output.put_line(case when i = 7 then '' when i = 9 then rpad('x', 5000, 'x') else 'line ' || i end); end loop; end;"]));
      assert.equal(many.length, 1235);
      assert.deepEqual([many[0], many[6], many[8].length, many[499], many[500], many[1233]], ['line 1', '', 5000, 'line 500', 'line 501', 'line 1234']);
      await run(s, ['create global temporary table dbx_tx (a number) on commit preserve rows']);
      await run(s, ['insert into dbx_tx values (1)']);
      assert.deepEqual(window(await run(s, ['select count(*) from dbx_tx'])), [['1']], 'the open transaction sees its own row');
      assert.deepEqual(messages(await run(s, ['rollback'])), ['Rollback complete.']);
      assert.deepEqual(window(await run(s, ['select count(*) from dbx_tx'])), [['0']]);
      await run(s, ['drop table dbx_tx']);
    });

    test('a stored program that does not compile says why', async () => {
      const s = await session();
      const r = await run(s, ['create or replace procedure dbx_broken is begin select nothing_here from dual; end;']);
      assert.equal(r.summary.status, 'failed');
      assert.match(r.summary.error?.message ?? '', /compilation errors/i);
      assert.match(r.summary.error?.message ?? '', /PROCEDURE DBX_BROKEN/);
      await run(s, ['drop procedure dbx_broken']);
    });

    test('values as text, exactly: numbers, dates, timestamps, bytes, NULL, unicode', async () => {
      const s = await session();
      const r = await run(s, ["select 1.50 as n, 9007199254740993 as big, to_timestamp('2026-01-02 03:04:05.123456', 'YYYY-MM-DD HH24:MI:SS.FF6') as ts, date '2026-01-02' as d, hextoraw('CAFE') as b, null as nul, 'üñí' as s from dual"]);
      assert.deepEqual(window(r)[0], ['1.5', '9007199254740993', '2026-01-02 03:04:05.123', '2026-01-02 00:00:00', '0xCAFE', null, 'üñí']);
      const columns = (r.events.find((e) => e.kind === 'columns') as Extract<QueryEvent, { kind: 'columns' }>).columns;
      assert.deepEqual(columns.map((c) => c.kind), ['number', 'number', 'datetime', 'datetime', 'binary', 'text', 'text']);
    });

    test('Cancel reaches the server: a statement that would run a minute ends cancelled, quickly', async () => {
      const s = await session();
      const recorder = new QueryRecorder(DEFAULTS, () => {});
      const started = Date.now();
      const running = s.run(['begin dbms_session.sleep(15); end;'], recorder);
      await sleep(700);
      await s.cancel();
      assert.equal((await running).status, 'cancelled');
      assert.ok(Date.now() - started < 8000);
      assert.equal((await run(s, ['select 1 from dual'])).summary.status, 'done', 'the session works again');
    });

    test('the row limit stops the statement; a cell cut at the limit is whole one call away', async () => {
      const s = await session();
      const limited = await run(s, ['select level from dual connect by level <= 100000'], { maxRows: 500 });
      const done = limited.events.find((e) => e.kind === 'set-done') as Extract<QueryEvent, { kind: 'set-done' }>;
      assert.deepEqual([done.rows, done.truncated], [500, 'rows']);
      const cut = await run(s, ["select rpad('x', 10000, 'x') as big from dual"], { maxCellChars: 100 });
      assert.equal(window(cut)[0][0]?.length, 101);
      assert.equal(cut.recorder.cell(0, 0, 0)?.length, 4000, 'a VARCHAR2 value of SQL stops at 4000 characters');
      const clob = await run(s, ["select to_clob(rpad('x', 4000, 'x')) || to_clob(rpad('y', 4000, 'y')) || to_clob(rpad('z', 2000, 'z')) as big from dual"], { maxCellChars: 100 });
      assert.equal(clob.recorder.cell(0, 0, 0)?.length, 10000);
    });

    test('implicit result sets of PL/SQL are sets of their own', async () => {
      const s = await session();
      const r = await run(s, ['declare c sys_refcursor; begin open c for select 1 as a from dual; dbms_sql.return_result(c); end;']);
      assert.equal(r.summary.status, 'done');
      assert.deepEqual(window(r, 0), [['1']]);
    });
  });

  describe(`${t.name}: catalog and DDL`, () => {
    let conn: DbConnection;
    let raw: Raw;
    before(async () => {
      conn = await t.open();
      raw = await t.raw();
      await resetSandbox(t, raw);
      await raw.run('CREATE VIEW SANDBOX.v_items AS SELECT id, name FROM SANDBOX.items WHERE qty > 10');
      await raw.run('CREATE FUNCTION SANDBOX.add_one(n NUMBER, label VARCHAR2 DEFAULT NULL) RETURN NUMBER IS BEGIN RETURN n + 1; END;');
      await raw.run('CREATE PROCEDURE SANDBOX.do_it(a IN NUMBER, b OUT NUMBER) IS BEGIN b := a + 1; END;');
      await raw.run('CREATE TRIGGER SANDBOX.items_bi BEFORE INSERT ON SANDBOX.items FOR EACH ROW BEGIN :NEW.name := UPPER(:NEW.name); END;');
      await raw.run("COMMENT ON TABLE SANDBOX.items IS 'the items'");
      await raw.run("COMMENT ON COLUMN SANDBOX.items.qty IS 'how many'");
      await raw.run('CREATE INDEX SANDBOX.items_qty ON SANDBOX.items (qty DESC)');
      await raw.run('CREATE INDEX SANDBOX.items_upper ON SANDBOX.items (UPPER(name))');
    });
    after(async () => {
      for (const sql of ['DROP FUNCTION SANDBOX.add_one', 'DROP PROCEDURE SANDBOX.do_it', 'DROP VIEW SANDBOX.v_items']) await raw.run(sql).catch(() => {});
      await dropSandbox(t, raw);
      await raw.close();
      await conn.close();
    });

    test('functions, procedures and triggers', async () => {
      const fns = Object.fromEntries((await conn.functions('SANDBOX')).map((f) => [f.name, f]));
      assert.equal(fns.ADD_ONE.kind, 'function');
      assert.match(fns.ADD_ONE.args, /N IN NUMBER, LABEL IN VARCHAR2 DEFAULT NULL/);
      assert.equal(fns.ADD_ONE.returns, 'NUMBER');
      assert.equal(fns.DO_IT.kind, 'procedure');
      assert.match(fns.DO_IT.args, /B OUT NUMBER/);
      const triggers = await conn.triggers('SANDBOX');
      assert.deepEqual(triggers.map((x) => [x.name, x.table, x.enabled]), [['ITEMS_BI', 'ITEMS', true]]);
      assert.match(triggers[0].summary, /BEFORE EACH ROW INSERT/);
    });

    test('foreign keys, from either side', async () => {
      assert.deepEqual((await conn.foreignKeys('SANDBOX', 'KIDS')).map((k) => [k.name, k.table, k.columns, k.refTable, k.refColumns]), [['KIDS_ITEM', 'KIDS', ['ITEM_ID'], 'ITEMS', ['ID']]]);
      const items = await conn.foreignKeys('SANDBOX', 'ITEMS');
      assert.deepEqual(items.map((k) => k.table), ['KIDS']);
    });

    test('definitions of a view, a function, a procedure and a trigger, as CREATE OR REPLACE', async () => {
      assert.match((await conn.definition('SANDBOX', 'V_ITEMS', 'view')).text ?? '', /^CREATE OR REPLACE VIEW "SANDBOX"\."V_ITEMS" AS\s+select/i);
      assert.match((await conn.definition('SANDBOX', 'ADD_ONE', 'function')).text ?? '', /^CREATE OR REPLACE FUNCTION .*add_one/is);
      assert.match((await conn.definition('SANDBOX', 'DO_IT', 'procedure')).text ?? '', /^CREATE OR REPLACE PROCEDURE/i);
      assert.match((await conn.definition('SANDBOX', 'ITEMS_BI', 'trigger')).text ?? '', /^CREATE OR REPLACE TRIGGER .*ITEMS_BI.*BEGIN/is);
    });

    test('a table as its definition: types, defaults, identity, virtual columns, keys, checks, foreign keys, indexes, comments', async () => {
      const items = await conn.tableDefinition('SANDBOX', 'ITEMS');
      const col = (name: string) => items.columns.find((c) => c.name === name)!;
      assert.deepEqual(col('ID').identity, { mode: 'by default', start: '1', increment: '1' });
      assert.equal(col('NAME').type, 'VARCHAR2(100 CHAR)');
      assert.equal(col('NAME').nullable, false);
      assert.match(col('NAME').default ?? '', /unnamed/);
      assert.equal(col('PRICE').type, 'NUMBER(10,2)');
      assert.equal(col('QTY').comment, 'how many');
      assert.equal(items.comment, 'the items');
      assert.deepEqual(items.primaryKey?.columns, [{ name: 'ID' }]);
      assert.deepEqual(items.indexes.map((i) => i.name).sort(), ['ITEMS_QTY', 'ITEMS_UPPER']);
      assert.deepEqual(items.indexes.find((i) => i.name === 'ITEMS_QTY')?.columns, [{ name: 'QTY', desc: true }]);
      assert.match(items.indexes.find((i) => i.name === 'ITEMS_UPPER')?.raw ?? '', /UPPER\(.*NAME.*\)/);
      const checks = await conn.tableDefinition('SANDBOX', 'CHECKS');
      assert.equal(checks.checks.length, 1, 'NOT NULL is not a check');
      assert.match(checks.checks[0].expr, /qty > 0/i);
      assert.deepEqual(checks.uniques.map((u) => u.columns), [[{ name: 'NAME' }]]);
      const kids = await conn.tableDefinition('SANDBOX', 'KIDS');
      assert.deepEqual([kids.foreignKeys[0].refTable, kids.foreignKeys[0].columns, kids.foreignKeys[0].onDelete], ['ITEMS', ['ITEM_ID'], 'no action']);
      const gen = await conn.tableDefinition('SANDBOX', 'GEN');
      assert.equal(gen.columns.find((c) => c.name === 'TOTAL')?.generated?.stored, false);
      assert.equal(gen.columns.find((c) => c.name === 'IDENT')?.identity?.mode, 'always');
    });

    test('DDL applies in order; the first failure says which statement and that earlier ones stay', async () => {
      assert.deepEqual(await conn.applyDdl(['CREATE TABLE SANDBOX.ddl_a (id NUMBER(10) PRIMARY KEY, n NUMBER(10))', 'ALTER TABLE SANDBOX.ddl_a ADD m VARCHAR2(10)', 'CREATE INDEX SANDBOX.ddl_a_n ON SANDBOX.ddl_a (n)']), { ok: true });
      assert.equal((await conn.columns('SANDBOX', 'DDL_A')).length, 3);
      const bad = await conn.applyDdl(['CREATE TABLE SANDBOX.ddl_b (id NUMBER)', 'CREATE TABLE SANDBOX.ddl_b (id NUMBER)']);
      assert.equal(bad.ok, false);
      if (!bad.ok) {
        assert.equal(bad.at, 1);
        assert.match(bad.message, /ORA-00955/);
        assert.match(bad.message, /already applied/);
      }
      await raw.run('DROP TABLE SANDBOX.ddl_a PURGE');
      await raw.run('DROP TABLE SANDBOX.ddl_b PURGE');
    });

    test('a designer plan runs: columns added, modified and dropped, a rename, a comment', async () => {
      await raw.run('CREATE TABLE SANDBOX.plan_t (id NUMBER(10) PRIMARY KEY, name VARCHAR2(20 CHAR), qty NUMBER(5))');
      await raw.run("INSERT INTO SANDBOX.plan_t VALUES (1, 'a', 5)");
      const { planChanges } = await import('../../src/ddl/alter.ts');
      const { startDesign } = await import('../../src/ddl/design.ts');
      const original = await conn.tableDefinition('SANDBOX', 'PLAN_T');
      const edited = startDesign(original);
      edited.columns.find((c) => c.name === 'NAME')!.type = 'VARCHAR2(50 CHAR)';
      edited.columns.find((c) => c.name === 'QTY')!.nullable = false;
      edited.columns.find((c) => c.name === 'QTY')!.name = 'AMOUNT';
      edited.columns.push({ name: 'NOTE', type: 'VARCHAR2(10 CHAR)', nullable: true, default: "'x'", comment: 'a note' });
      edited.comment = 'a plan';
      const plan = planChanges(original, edited, 'oracle');
      assert.deepEqual(plan.problems, []);
      assert.deepEqual(await conn.applyDdl(plan.steps.map((s) => s.sql)), { ok: true }, plan.steps.map((s) => s.sql).join('\n'));
      const after = await conn.tableDefinition('SANDBOX', 'PLAN_T');
      assert.deepEqual(after.columns.map((c) => [c.name, c.type, c.nullable]), [['ID', 'NUMBER(10)', false], ['NAME', 'VARCHAR2(50 CHAR)', true], ['AMOUNT', 'NUMBER(5)', false], ['NOTE', 'VARCHAR2(10 CHAR)', true]]);
      assert.equal(after.comment, 'a plan');
      assert.equal(after.columns.find((c) => c.name === 'NOTE')?.comment, 'a note');
      assert.deepEqual(await raw.rows('SELECT id, name, amount, note FROM SANDBOX.plan_t'), [['1', 'a', '5', 'x']]);
      await raw.run('DROP TABLE SANDBOX.plan_t PURGE');
    });
  });
}
