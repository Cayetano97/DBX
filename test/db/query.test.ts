// Ad-hoc SQL against the real dev databases (see bench/README.md): result sets as they stream, several statements,
// messages, errors, cancelling, the row limit, session state that lasts between runs, and what the values look like.
// Everything skips when the containers are not running.
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { RowBlock, type Cell } from '../../src/shared/codec.ts';
import type { DbConnection, QuerySession } from '../../src/worker/engine.ts';
import type { QueryEvent, RunSummary } from '../../src/worker/protocol.ts';
import { QueryRecorder, type RunOptions } from '../../src/worker/results.ts';
import { targets } from './helpers.ts';

const available = await targets();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const DEFAULTS: RunOptions = { maxRows: 1_000_000, maxBytes: 1 << 29, maxCellChars: 4096 };

if (available.length === 0) test('database query tests', { skip: 'dev containers are not running' }, () => {});

interface Run {
  summary: RunSummary;
  events: QueryEvent[];
  recorder: QueryRecorder;
}

const rowsOf = (buffer: ArrayBuffer): Cell[][] => {
  const block = new RowBlock(buffer);
  return Array.from({ length: block.rows }, (_, r) => Array.from({ length: block.cols }, (_, c) => block.get(r, c)));
};

for (const target of available) {
  const pg = target.name === 'postgres';
  /** The statement for this engine. */
  const sql = (forms: { pg: string; mssql: string }): string => (pg ? forms.pg : forms.mssql);

  describe(`${target.name} queries`, () => {
    let conn: DbConnection;
    const open: QuerySession[] = [];
    const session = async (): Promise<QuerySession> => {
      const opened = await conn.openQuery();
      open.push(opened);
      return opened;
    };
    const run = async (s: QuerySession, units: string[], options: Partial<RunOptions> = {}): Promise<Run> => {
      const events: QueryEvent[] = [];
      const recorder = new QueryRecorder({ ...DEFAULTS, ...options }, (e) => events.push(e));
      const summary = await s.run(units, recorder);
      return { summary, events, recorder };
    };
    const kinds = (r: Run) => r.events.map((e) => e.kind);
    const window = (r: Run, set = 0, start = 0, count = 256) => rowsOf(r.recorder.window(set, start, count));
    const columnsOf = (r: Run, set = 0) => (r.events.find((e) => e.kind === 'columns' && e.set === set) as Extract<QueryEvent, { kind: 'columns' }>).columns;
    const messages = (r: Run) => r.events.filter((e) => e.kind === 'message').map((e) => (e as Extract<QueryEvent, { kind: 'message' }>).text);

    before(async () => {
      conn = await target.open();
    });
    afterEach(async () => {
      await Promise.all(open.splice(0).map((s) => s.close()));
    });
    after(async () => {
      await conn.close();
    });

    test('a select streams its columns, rows and the end of the set, in that order', async () => {
      const s = await session();
      const r = await run(s, [sql({ pg: "select g as n, 'row ' || g as label from generate_series(1, 3) g", mssql: "select n, 'row ' + cast(n as varchar(10)) as label from (values (1), (2), (3)) as t(n)" })]);
      assert.equal(r.summary.status, 'done');
      assert.deepEqual(kinds(r), ['statement', 'columns', 'rows', 'rows', 'set-done', 'statement-done'], 'the first row is announced, then the final count');
      assert.deepEqual(columnsOf(r).map((c) => c.name), ['n', 'label']);
      assert.deepEqual(window(r), [['1', 'row 1'], ['2', 'row 2'], ['3', 'row 3']]);
      assert.deepEqual(r.events.find((e) => e.kind === 'set-done'), { kind: 'set-done', set: 0, rows: 3, truncated: undefined });
    });

    test('a select that finds nothing still has its columns', async () => {
      const s = await session();
      const r = await run(s, [sql({ pg: 'select 1 as a, 2 as b where false', mssql: 'select 1 as a, 2 as b where 1 = 0' })]);
      assert.equal(r.summary.status, 'done');
      assert.deepEqual(columnsOf(r).map((c) => c.name), ['a', 'b']);
      assert.equal(r.recorder.rowsOf(0), 0);
      assert.deepEqual(window(r), []);
    });

    test('statements run in order and each result set is its own', async () => {
      const s = await session();
      const units = pg ? ['select 1 as a', 'select 2 as b, 3 as c'] : ['select 1 as a; select 2 as b, 3 as c'];
      const r = await run(s, units);
      assert.equal(r.summary.status, 'done');
      assert.equal(r.recorder.setCount, 2);
      assert.deepEqual(window(r, 0), [['1']]);
      assert.deepEqual(window(r, 1), [['2', '3']]);
      assert.deepEqual(columnsOf(r, 1).map((c) => c.name), ['b', 'c']);
    });

    test('a statement that changes rows says how many', async () => {
      // (A temporary table: the other test files own the sandbox schema, and these run side by side.)
      const s = await session();
      const t = pg ? 'dbx_dml' : '#dbx_dml';
      await run(s, [`create ${pg ? 'temp ' : ''}table ${t} (a int, b int)`, `insert into ${t} values (1, 0), (2, 0), (3, 0)`]);
      const r = await run(s, [`update ${t} set b = 1 where a <= 2`]);
      assert.equal(r.summary.status, 'done');
      assert.equal(r.recorder.setCount, 0);
      assert.deepEqual(messages(r), [pg ? 'UPDATE 2' : '(2 rows affected)']);
      assert.deepEqual(window(await run(s, [`select count(*) as n from ${t} where b = 1`])), [['2']]);
    });

    test('statements without rows still end', async () => {
      const s = await session();
      const r = await run(s, [sql({ pg: 'create temp table dbx_t (a int)', mssql: 'create table #dbx_t (a int)' }), sql({ pg: 'insert into dbx_t values (1), (2), (3)', mssql: 'insert into #dbx_t values (1), (2), (3)' })]);
      assert.equal(r.summary.status, 'done');
      assert.equal(r.events.filter((e) => e.kind === 'statement-done').length, 2);
      assert.deepEqual(messages(r), pg ? ['CREATE TABLE', 'INSERT 0 3'] : ['(3 rows affected)']);
    });

    test('a failing statement stops the script and says where', async () => {
      const s = await session();
      const r = await run(s, ['select 1', pg ? 'selec 2' : 'select * from from', 'select 3']);
      assert.equal(r.summary.status, 'failed');
      assert.equal(r.summary.error?.statement, 1);
      assert.match(r.summary.error!.message, /syntax/i);
      assert.equal(r.recorder.setCount, 1, 'the statement after the failure did not run');
      assert.ok(messages(r).some((m) => /syntax/i.test(m)));
      if (pg) {
        assert.equal(r.summary.error!.code, '42601');
        assert.equal(r.summary.error!.position, 1);
      } else {
        assert.match(r.summary.error!.code!, /^(102|156)$/, 'incorrect syntax');
        assert.equal(r.summary.error!.line, 1);
      }
    });

    test('an error in the middle of a result is reported; the session lives on', async () => {
      const s = await session();
      const r = await run(s, [sql({ pg: 'select 1 / (5 - g) from generate_series(1, 10) g', mssql: 'select 1 / (5 - n) from (values (1), (2), (3), (4), (5), (6)) as t(n)' })]);
      assert.equal(r.summary.status, 'failed');
      assert.match(r.summary.error!.message, /divide by zero|division by zero/i);
      const after = await run(s, ['select 42 as answer']);
      assert.equal(after.summary.status, 'done');
      assert.deepEqual(window(after), [['42']]);
    });

    test('a server message reaches the run: NOTICE in PostgreSQL, PRINT in SQL Server', async () => {
      const s = await session();
      const r = await run(s, [sql({ pg: "do $$ begin raise notice 'hello %', 42; end $$", mssql: "print 'hello 42'" })]);
      assert.equal(r.summary.status, 'done');
      assert.ok(messages(r).some((m) => m.includes('hello 42')), JSON.stringify(messages(r)));
    });

    test('what a session sets lasts between runs: a temporary table, a setting and a transaction', async () => {
      const s = await session();
      await run(s, [sql({ pg: 'create temp table dbx_keep as select 7 as v', mssql: 'select 7 as v into #dbx_keep' })]);
      const kept = await run(s, [sql({ pg: 'select v from dbx_keep', mssql: 'select v from #dbx_keep' })]);
      assert.deepEqual(window(kept), [['7']]);
      await run(s, [sql({ pg: 'begin', mssql: 'begin transaction' }), sql({ pg: 'update dbx_keep set v = 8', mssql: 'update #dbx_keep set v = 8' })].slice(0, pg ? 2 : 2));
      const inside = await run(s, [sql({ pg: 'select txid_current_if_assigned() is not null as is_open', mssql: 'select cast(case when @@trancount > 0 then 1 else 0 end as bit) as is_open' })]);
      assert.deepEqual(window(inside), [[pg ? 't' : 'true']], 'the transaction is still open');
      await run(s, [sql({ pg: 'rollback', mssql: 'rollback transaction' })]);
      const back = await run(s, [sql({ pg: 'select v from dbx_keep', mssql: 'select v from #dbx_keep' })]);
      assert.deepEqual(window(back), [['7']], 'rolled back');
      const other = await session();
      const alone = await run(other, [sql({ pg: 'select to_regclass(\'dbx_keep\') is null as gone', mssql: "select case when object_id('tempdb..#dbx_keep') is null then 1 else 0 end as gone" })]);
      assert.deepEqual(window(alone), [[pg ? 't' : '1']], 'another session does not see it');
    });

    test('variables belong to their batch in SQL Server and to nothing in PostgreSQL', async () => {
      const s = await session();
      const r = await run(s, [sql({ pg: "select set_config('dbx.x', '5', false) as x", mssql: 'declare @x int = 5; select @x as x; select @x + 1 as y' })]);
      assert.equal(r.summary.status, 'done');
      assert.deepEqual(window(r, 0), [['5']]);
      if (!pg) assert.deepEqual(window(r, 1), [['6']]);
      if (pg) {
        const again = await run(s, ["select current_setting('dbx.x') as x"]);
        assert.deepEqual(window(again), [['5']], 'a setting lasts for the session');
      }
    });

    test('values show the way the server writes them', async () => {
      const s = await session();
      const r = await run(s, [
        sql({
          pg: `select 1::int as i, 2::bigint as b, 1.50::numeric(10,2) as n, true as t, false as f, null::text as nul, 'üñí'::text as s,
                 '2024-02-29'::date as d, '2024-02-29 13:45:09.5'::timestamp as ts, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid as u,
                 '\\xdeadbeef'::bytea as bin, '{"a": 1}'::jsonb as j, array[1,2,3] as arr, 1.5::float8 as fl`,
          mssql: `select cast(1 as int) as i, cast(2 as bigint) as b, cast(1.5 as decimal(10,2)) as n, cast(1 as bit) as t, cast(0 as bit) as f,
                 cast(null as nvarchar(10)) as nul, N'üñí' as s, cast('2024-02-29' as date) as d, cast('2024-02-29 13:45:09.123' as datetime2(3)) as ts,
                 cast('A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11' as uniqueidentifier) as u, 0xDEADBEEF as bin, cast(1.5 as float) as fl,
                 cast('13:45:09.12' as time(2)) as tm, cast(3.14 as real) as rl, cast(1.5 as money) as m, cast('2024-02-29 13:45:09' as datetime) as dt`,
        }),
      ]);
      assert.equal(r.summary.status, 'done', JSON.stringify(r.summary));
      const [row] = window(r);
      const by = Object.fromEntries(columnsOf(r).map((c, i) => [c.name, row[i]]));
      assert.equal(by.i, '1');
      assert.equal(by.b, '2');
      assert.equal(by.n, '1.50');
      assert.equal(by.nul, null);
      assert.equal(by.s, 'üñí');
      assert.equal(by.d, '2024-02-29');
      assert.equal(by.fl, '1.5');
      if (pg) {
        assert.equal(by.t, 't');
        assert.equal(by.f, 'f');
        assert.equal(by.ts, '2024-02-29 13:45:09.5');
        assert.equal(by.u, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11');
        assert.equal(by.bin, '\\xdeadbeef');
        assert.equal(by.j, '{"a": 1}');
        assert.equal(by.arr, '{1,2,3}');
      } else {
        assert.equal(by.t, 'true');
        assert.equal(by.f, 'false');
        assert.equal(by.ts, '2024-02-29 13:45:09.123');
        assert.equal(by.dt, '2024-02-29 13:45:09.000');
        assert.equal(by.tm, '13:45:09.12');
        assert.equal(by.u, 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11');
        assert.equal(by.bin, '0xDEADBEEF');
        assert.equal(by.rl, '3.14');
        assert.equal(by.m, '1.50');
      }
      const types = Object.fromEntries(columnsOf(r).map((c) => [c.name, [c.type, c.kind]]));
      assert.deepEqual(types.i, [pg ? 'integer' : 'int', 'number']);
      assert.deepEqual(types.n, ['' + (pg ? 'numeric(10,2)' : 'decimal(10,2)'), 'number']);
      assert.deepEqual(types.t[1], 'boolean');
      assert.deepEqual(types.d[1], 'datetime');
      assert.deepEqual(types.u[1], 'uuid');
      assert.deepEqual(types.bin[1], 'binary');
    });

    test('PostgreSQL looks up the names of types it does not know and says so afterwards', { skip: !pg && 'PostgreSQL only' }, async () => {
      const s = await session();
      const r = await run(s, ["select array[1,2] as a, 'ok'::text as t"]);
      await sleep(300);
      const update = r.events.find((e) => e.kind === 'types') as Extract<QueryEvent, { kind: 'types' }> | undefined;
      assert.ok(update, 'a types event');
      assert.deepEqual(update.columns.map((c) => c.type), ['integer[]', 'text']);
    });

    test('long values are cut in the window and whole in the cell', async () => {
      const s = await session();
      const r = await run(s, [sql({ pg: "select repeat('x', 10000) as big, 1 as one", mssql: "select replicate(cast('x' as varchar(max)), 10000) as big, 1 as one" })], { maxCellChars: 100 });
      assert.equal(r.summary.status, 'done');
      assert.equal(window(r)[0][0]!.length, 101);
      assert.equal(r.recorder.cell(0, 0, 0)!.length, 10_000);
      assert.equal(window(r)[0][1], '1');
    });

    test('the row limit stops the query early and the session is usable straight after', async () => {
      const s = await session();
      const started = performance.now();
      const r = await run(
        s,
        [sql({ pg: 'select g from generate_series(1, 100000000) g', mssql: 'select top (100000000) a.object_id as g from sys.all_objects a cross join sys.all_objects b cross join sys.all_objects c' })],
        { maxRows: 2000 },
      );
      assert.equal(r.summary.status, 'done', JSON.stringify(r.summary));
      assert.ok(performance.now() - started < 15_000, 'it did not read the whole result');
      assert.equal(r.recorder.rowsOf(0), 2000);
      assert.deepEqual(r.events.find((e) => e.kind === 'set-done'), { kind: 'set-done', set: 0, rows: 2000, truncated: 'rows' });
      assert.equal(window(r, 0, 1999, 1).length, 1);
      const next = await run(s, ['select 1 as ok']);
      assert.equal(next.summary.status, 'done');
      assert.deepEqual(window(next), [['1']]);
    });

    test('cancel stops a long query in a moment and leaves the session usable', async () => {
      const s = await session();
      const recorder = new QueryRecorder(DEFAULTS, () => {});
      const started = performance.now();
      const running = s.run([sql({ pg: 'select pg_sleep(60)', mssql: "waitfor delay '00:01:00'" })], recorder);
      await sleep(600);
      await s.cancel();
      const summary = await running;
      assert.equal(summary.status, 'cancelled');
      assert.ok(performance.now() - started < 8000, `took ${(performance.now() - started).toFixed(0)} ms`);
      const next = await run(s, ['select 1 as ok']);
      assert.equal(next.summary.status, 'done');
    });

    test('cancel between statements skips the rest', async () => {
      const s = await session();
      const recorder = new QueryRecorder(DEFAULTS, () => {});
      const units = sql({ pg: 'select pg_sleep(60)', mssql: "waitfor delay '00:01:00'" });
      const running = s.run([units, 'select 2'], recorder);
      await sleep(500);
      await s.cancel();
      const summary = await running;
      assert.equal(summary.status, 'cancelled');
      assert.equal(recorder.setCount, 0, 'the second statement never ran');
    });

    test('cancelling when nothing runs does nothing', async () => {
      const s = await session();
      await s.cancel();
      const r = await run(s, ['select 1 as ok']);
      assert.equal(r.summary.status, 'done', 'a stale cancel does not hit the next run');
    });

    test('two runs at once in one session are refused', async () => {
      const s = await session();
      const first = s.run([sql({ pg: 'select pg_sleep(2)', mssql: "waitfor delay '00:00:02'" })], new QueryRecorder(DEFAULTS, () => {}));
      await sleep(200);
      await assert.rejects(() => s.run(['select 1'], new QueryRecorder(DEFAULTS, () => {})), /already running/);
      assert.equal((await first).status, 'done');
    });

    test('a big result is read in full and any window of it can be had', async () => {
      const s = await session();
      const started = performance.now();
      const r = await run(s, [sql({ pg: "select g as id, 'name ' || g as name, (g % 7)::text as m from generate_series(1, 200000) g", mssql: "select n as id, 'name ' + cast(n as varchar(10)) as name, cast(n % 7 as varchar(3)) as m from (select top (200000) row_number() over (order by (select null)) as n from sys.all_objects a cross join sys.all_objects b) t" })]);
      const ms = performance.now() - started;
      assert.equal(r.summary.status, 'done');
      assert.equal(r.recorder.rowsOf(0), 200_000);
      assert.deepEqual(window(r, 0, 0, 3), [['1', 'name 1', '1'], ['2', 'name 2', '2'], ['3', 'name 3', '3']]);
      assert.deepEqual(window(r, 0, 100_000, 2), [['100001', 'name 100001', '6'], ['100002', 'name 100002', '0']]);
      assert.deepEqual(window(r, 0, 199_999, 256), [['200000', 'name 200000', '3']]);
      assert.equal(new RowBlock(r.recorder.window(0, 256, 256)).rows, 256);
      console.log(`      ${target.name}: 200,000 rows in ${ms.toFixed(0)} ms`);
    });

    test('progress is reported while rows arrive, never more often than it should', async () => {
      const s = await session();
      const r = await run(s, [sql({ pg: 'select g from generate_series(1, 300000) g', mssql: 'select top (300000) a.object_id as g from sys.all_objects a cross join sys.all_objects b' })]);
      const counts = r.events.filter((e) => e.kind === 'rows').map((e) => (e as Extract<QueryEvent, { kind: 'rows' }>).rows);
      assert.equal(counts[0], 1, 'the first row is announced at once');
      assert.equal(counts.at(-1), r.recorder.rowsOf(0));
      assert.ok(counts.every((n, i) => i === 0 || n > counts[i - 1]), 'only growing counts');
      assert.ok(counts.length < 400, `${counts.length} progress events`);
    });

    test('COPY to or from the client is refused, not left hanging', { skip: !pg && 'PostgreSQL only' }, async () => {
      const s = await session();
      const r = await run(s, ['-- load\ncopy (select 1) to stdout']);
      assert.equal(r.summary.status, 'failed');
      assert.match(r.summary.error!.message, /not supported/);
      const next = await run(s, ['select 1']);
      assert.equal(next.summary.status, 'done');
    });

    test('an empty script has nothing to run', async () => {
      const s = await session();
      const r = await run(s, []);
      assert.equal(r.summary.status, 'done');
      assert.equal(r.events.length, 0);
    });

    test('closing a session ends its connection', async () => {
      const s = await conn.openQuery();
      await run(s, ['select 1']);
      await s.close();
      const after = await run(s, ['select 1']);
      assert.equal(after.summary.status, 'failed', 'a closed session cannot run anything');
    });

    beforeEach(() => {});
  });
}
