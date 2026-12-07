// A table sorted and filtered, on MySQL and MariaDB, against the real dev databases (see bench/README.md); everything skips when they are
// not running. Every window is compared with the same order asked of the server another way, over a plain connection.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Cell } from '../../src/shared/codec.ts';
import type { DbConnection, TableSession } from '../../src/worker/engine.ts';
import type { ViewSpec } from '../../src/worker/protocol.ts';
import { HEAD_ROWS } from '../../src/worker/view.ts';
import { extraTargets, type Raw } from './helpers.ts';

const available = (await extraTargets()).filter((t) => t.engine === 'mysql');
const DB = 'viewt';
const CAP = 4096;

if (available.length === 0) test('MySQL view tests', { skip: 'dev containers are not running' }, () => {});

for (const target of available) {
  describe(`${target.name}: sorted and filtered views`, () => {
    let conn: DbConnection;
    let raw: Raw;
    const sessions: TableSession[] = [];
    const table = (name: string) => `${DB}.${name}`;
    const open = async (name: string): Promise<TableSession> => {
      const session = await conn.openTable(DB, name, CAP);
      sessions.push(session);
      return session;
    };
    const ids = async (sql: string): Promise<string[]> => (await raw.rows(sql)).map((r) => r[0] as string);
    const idsOf = (rows: Cell[][], column = 0): (string | null)[] => rows.map((r) => r[column]);
    const untilReady = async (session: TableSession): Promise<void> => {
      const deadline = Date.now() + 60_000;
      while ((await session.window(0, 1)).positioning !== 'ready') {
        if (Date.now() > deadline) throw new Error('the order was never written down');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    /** Every window of the view (start, 256 rows each) against the ids the server gives for the same order. */
    const checkWindows = async (session: TableSession, expected: string[], starts: number[], label: string): Promise<void> => {
      for (const start of starts) {
        const w = await session.window(start, 256);
        assert.deepEqual(idsOf(w.rows), expected.slice(start, start + 256), `${label} @${start} (${w.strategy})`);
      }
    };

    before(async () => {
      conn = await target.open();
      raw = await target.raw();
      await raw.run(`DROP DATABASE IF EXISTS ${DB}`);
      await raw.run(`CREATE DATABASE ${DB} CHARACTER SET utf8mb4`);
      await raw.run(`CREATE TABLE ${table('items')} (id int NOT NULL PRIMARY KEY, name varchar(40) NULL, grp int NOT NULL, score decimal(8,2) NULL, note text NULL, geo point NULL)`);
      await raw.run(
        `INSERT INTO ${table('items')} (id, name, grp, score, note) SELECT id, CASE WHEN id % 7 = 0 THEN NULL WHEN id % 5 = 0 THEN '' ELSE CONCAT('name ', (id * 7919) % 1000) END, id % 6, (id * 31 % 977) / 10.0, REPEAT('x', id % 9) FROM dbx.bench_rows WHERE id <= 3000`,
      );
      await raw.run(`CREATE TABLE ${table('big')} (id int NOT NULL PRIMARY KEY, v int NOT NULL, label varchar(30) NOT NULL)`);
      await raw.run(`INSERT INTO ${table('big')} SELECT id, (id * 7919) % 100003, CONCAT('row ', id) FROM dbx.bench_rows WHERE id <= 120000`);
      await raw.run(`CREATE TABLE ${table('nokey')} (a int NOT NULL, b varchar(20) NULL)`);
      await raw.run(`INSERT INTO ${table('nokey')} SELECT id, CONCAT('b', id % 10) FROM dbx.bench_rows WHERE id <= 3000`);
      await raw.run(`CREATE VIEW ${table('v_items')} AS SELECT id, name, grp FROM ${table('items')}`);
    });
    after(async () => {
      await Promise.all(sessions.map((s) => s.close().catch(() => {})));
      await conn.close();
      await raw.run(`DROP DATABASE IF EXISTS ${DB}`).catch(() => {});
      await raw.close();
    });

    test('sorted by a column: every window is the order the server gives', async () => {
      const s = await open('items');
      const expected = await ids(`SELECT id FROM ${table('items')} ORDER BY \`name\` ASC, id`);
      assert.equal(expected.length, 3000);
      assert.equal(await s.setView({ sort: [{ column: 'name', desc: false }], filter: '' }), 'building', 'more rows than are kept: the order is written down behind');
      const top = await s.window(0, 256);
      assert.equal(top.strategy, 'head');
      assert.deepEqual(idsOf(top.rows), expected.slice(0, 256));
      await checkWindows(s, expected, [0, 100, 255, 256, 1000, HEAD_ROWS - 256, HEAD_ROWS - 1, HEAD_ROWS, 2500, 2800, 2999], 'before');
      await untilReady(s);
      await checkWindows(s, expected, [0, 1, 255, 256, 999, HEAD_ROWS, HEAD_ROWS + 1, 2500, 2744, 2999], 'after');
      assert.equal((await s.window(HEAD_ROWS + 10, 50)).strategy, 'view');
      assert.equal((await s.window(3000, 50)).rows.length, 0, 'past the end');
      assert.equal((await s.window(2990, 50)).rows.length, 10, 'the last window is short');
    });

    test('descending, several columns, and NULLs where the server puts them', async () => {
      const s = await open('items');
      const spec: ViewSpec = { sort: [{ column: 'grp', desc: true }, { column: 'name', desc: false }, { column: 'score', desc: true }], filter: '' };
      const expected = await ids(`SELECT id FROM ${table('items')} ORDER BY grp DESC, \`name\` ASC, score DESC, id`);
      await s.setView(spec);
      await untilReady(s);
      await checkWindows(s, expected, [0, 300, 2048, 2500, 2900], 'three columns');
      const desc = await ids(`SELECT id FROM ${table('items')} ORDER BY id DESC`);
      await s.setView({ sort: [{ column: 'id', desc: true }], filter: '' });
      await untilReady(s);
      await checkWindows(s, desc, [0, 2047, 2048, 2999], 'id descending');
    });

    test('sorted by text, case and accents are the server\'s business (the column\'s collation), in the checkpoints too', async () => {
      const s = await open('items');
      const expected = await ids(`SELECT id FROM ${table('items')} ORDER BY note DESC, \`name\`, id`);
      await s.setView({ sort: [{ column: 'note', desc: true }, { column: 'name', desc: false }], filter: '' });
      await untilReady(s);
      await checkWindows(s, expected, [0, 500, 2500], 'by text');
    });

    test('a filter: the rows that meet it, in the table\'s order, and how many', async () => {
      const s = await open('items');
      const condition = 'grp = 3 AND score > 40';
      const expected = await ids(`SELECT id FROM ${table('items')} WHERE (${condition}) ORDER BY id`);
      assert.ok(expected.length > 100 && expected.length < 2048, `${expected.length} rows: a view that is kept whole`);
      assert.equal(await s.setView({ sort: [], filter: condition }), 'ready');
      await checkWindows(s, expected, [0, 100], 'filtered');
      assert.deepEqual(await s.count(), { count: expected.length, exact: true });
      assert.deepEqual(await s.count(10), { count: expected.length, exact: true });
      assert.equal((await s.window(0, 256)).strategy, 'head');
    });

    test('a filter that keeps more than is kept: counted, and every window right', async () => {
      const s = await open('items');
      const condition = 'grp < 5';
      const expected = await ids(`SELECT id FROM ${table('items')} WHERE (${condition}) ORDER BY \`name\` DESC, id`);
      assert.ok(expected.length > HEAD_ROWS);
      await s.setView({ sort: [{ column: 'name', desc: true }], filter: condition });
      assert.deepEqual(await s.count(), { count: expected.length, exact: true });
      await untilReady(s);
      await checkWindows(s, expected, [0, 500, HEAD_ROWS, 2300, expected.length - 100], 'filtered and sorted');
      assert.deepEqual(await s.count(), { count: expected.length, exact: true }, 'the same once the order is written down');
    });

    test('a filter that keeps nothing is a complete, empty view', async () => {
      const s = await open('items');
      assert.equal(await s.setView({ sort: [], filter: 'id < 0' }), 'ready');
      assert.equal((await s.window(0, 256)).rows.length, 0);
      assert.deepEqual(await s.count(), { count: 0, exact: true });
    });

    test('a condition may use anything SQL does, and may end in a comment', async () => {
      const s = await open('items');
      const expected = await ids(`SELECT id FROM ${table('items')} WHERE (\`name\` LIKE 'name 1%' AND note IS NOT NULL) ORDER BY id`);
      await s.setView({ sort: [], filter: "`name` LIKE 'name 1%'\n  AND note IS NOT NULL -- ignore the rest of this line )" });
      await checkWindows(s, expected, [0], 'with a comment');
      await s.setView({ sort: [], filter: "`name` LIKE 'name 1%' AND note IS NOT NULL # and this one )" });
      await checkWindows(s, expected, [0], 'with a # comment');
      assert.deepEqual(await s.count(), { count: expected.length, exact: true });
    });

    test('a backslash in a condition is an escape, as it is in MySQL', async () => {
      const s = await open('items');
      const expected = await ids(`SELECT id FROM ${table('items')} WHERE \`name\` = 'name 5\\\\' ORDER BY id`);
      await s.setView({ sort: [], filter: "`name` = 'name 5\\\\'" });
      assert.deepEqual(idsOf((await s.window(0, 10)).rows), expected);
    });

    test('what the server does not accept is said, and the view that was on stays', async () => {
      const s = await open('items');
      await s.setView({ sort: [], filter: 'grp = 1' });
      const before = (await s.window(0, 20)).rows;
      await assert.rejects(() => s.setView({ sort: [], filter: 'no_such_column = 1' }), /no_such_column/);
      await assert.rejects(() => s.setView({ sort: [], filter: 'no_such_function(1) = 1' }), /no_such_function/);
      await assert.rejects(() => s.setView({ sort: [], filter: 'grp = ' }), /syntax/i);
      await assert.rejects(() => s.setView({ sort: [{ column: 'geo', desc: false }], filter: '' }), /cannot be sorted/);
      await assert.rejects(() => s.setView({ sort: [{ column: 'nope', desc: false }], filter: '' }), /no column "nope"/);
      assert.deepEqual((await s.window(0, 20)).rows, before, 'still the view that was on');
      await s.setView({ sort: [], filter: '' });
      assert.deepEqual(idsOf((await s.window(0, 5)).rows), ['1', '2', '3', '4', '5']);
    });

    test('a filter cannot be made into something else', async () => {
      const s = await open('items');
      const before = (await raw.rows(`SELECT COUNT(*) FROM ${table('items')}`))[0][0];
      for (const bad of [`1); DELETE FROM ${DB}.items; --`, `grp = 1; DELETE FROM ${DB}.items`, ');', '(1=1']) {
        await assert.rejects(() => s.setView({ sort: [], filter: bad }), /";"|"\("|\)/, bad);
      }
      assert.equal((await raw.rows(`SELECT COUNT(*) FROM ${table('items')}`))[0][0], before, 'nothing was deleted');
      const quoted = await ids(`SELECT id FROM ${table('items')} WHERE \`name\` = 'a;b' ORDER BY id`);
      await s.setView({ sort: [], filter: "`name` = 'a;b'" });
      assert.deepEqual(idsOf((await s.window(0, 10)).rows), quoted);
    });

    test('a table with no key is sorted too, by skipping rows', async () => {
      const s = await open('nokey');
      assert.equal(s.keyKind, 'none');
      const expected = await ids(`SELECT a FROM ${table('nokey')} ORDER BY a DESC`);
      assert.equal(await s.setView({ sort: [{ column: 'a', desc: true }], filter: '' }), 'unavailable');
      await checkWindows(s, expected, [0, 256, 2000, 2800], 'keyless');
      const half = await ids(`SELECT a FROM ${table('nokey')} WHERE a % 2 = 0 ORDER BY a`);
      await s.setView({ sort: [{ column: 'a', desc: false }], filter: 'a % 2 = 0' });
      await checkWindows(s, half, [0, 700, 1000, 1400], 'keyless and filtered');
      assert.deepEqual(await s.count(), { count: half.length, exact: true });
    });

    test('a view of the database is sorted and filtered as a table is', async () => {
      const s = await open('v_items');
      assert.equal(s.objectKind, 'view');
      const expected = await ids(`SELECT id FROM ${table('v_items')} WHERE grp = 2 ORDER BY \`name\`, id`);
      await s.setView({ sort: [{ column: 'name', desc: false }, { column: 'id', desc: false }], filter: 'grp = 2' });
      await checkWindows(s, expected, [0, 200], 'a view');
    });

    test('far down a big table the order that was written down answers', async () => {
      const s = await open('big');
      const expected = await ids(`SELECT id FROM ${table('big')} ORDER BY v DESC, id`);
      assert.equal(expected.length, 120_000);
      await s.setView({ sort: [{ column: 'v', desc: true }], filter: '' });
      // past what OFFSET is trusted with: the answer waits for the order, then comes from it
      const deep = await s.window(100_000, 256);
      assert.deepEqual(idsOf(deep.rows), expected.slice(100_000, 100_256));
      assert.equal(deep.strategy, 'view');
      assert.equal(deep.positioning, 'ready');
      await checkWindows(s, expected, [0, 3000, 49_999, 50_000, 77_777, 119_900], 'big');
      assert.deepEqual(await s.count(), { count: 120_000, exact: true });
    });

    test('a filter on a big table: counted without the order, then from it', async () => {
      const s = await open('big');
      const expected = await ids(`SELECT id FROM ${table('big')} WHERE v % 3 = 0 ORDER BY id`);
      await s.setView({ sort: [], filter: 'v % 3 = 0' });
      assert.deepEqual(await s.count(), { count: expected.length, exact: true });
      assert.deepEqual(await s.count(1000), { count: 1000, exact: false });
      await untilReady(s);
      assert.deepEqual(await s.count(), { count: expected.length, exact: true });
      await checkWindows(s, expected, [0, 30_000, 40_000, expected.length - 10], 'big, filtered');
    });

    test('another view while the order is being written down: the last one asked for is the one that is there', async () => {
      const s = await open('big');
      const first = await ids(`SELECT id FROM ${table('big')} ORDER BY label, id`);
      const second = await ids(`SELECT id FROM ${table('big')} ORDER BY v, id`);
      await s.setView({ sort: [{ column: 'label', desc: false }], filter: '' });
      await s.setView({ sort: [{ column: 'v', desc: false }], filter: '' });
      await untilReady(s);
      await checkWindows(s, second, [0, 60_000, 119_000], 'the second');
      await s.setView({ sort: [{ column: 'label', desc: false }], filter: '' });
      await untilReady(s);
      await checkWindows(s, first, [0, 60_000, 119_000], 'the first again');
    });

    test('back to the table as it is: windows come from the key\'s checkpoints again', async () => {
      const s = await open('big');
      await s.setView({ sort: [{ column: 'v', desc: true }], filter: 'v > 10' });
      await s.setView({ sort: [], filter: '' });
      const deadline = Date.now() + 60_000;
      while ((await s.window(0, 1)).strategy !== 'checkpoint') {
        if (Date.now() > deadline) throw new Error('the checkpoints never came back');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.deepEqual(idsOf((await s.window(60_000, 3)).rows), ['60001', '60002', '60003']);
      assert.deepEqual(await s.count(), { count: 120_000, exact: true });
    });

    test('rows are edited and read by their keys whatever the view', async () => {
      const s = await open('items');
      await s.setView({ sort: [{ column: 'grp', desc: true }], filter: 'id <= 100' });
      const row = (await s.window(0, 1)).rows[0];
      const id = row[0] as string;
      assert.equal(await s.cell([id], 'note'), row[4]);
      const result = await s.apply([{ type: 'update', key: [id], cells: [{ column: 'grp', original: row[2], value: { t: 'v', v: '99' } }] }]);
      assert.equal(result.ok, true);
      await s.setView({ sort: [{ column: 'grp', desc: true }], filter: 'id <= 100' });
      assert.equal((await s.window(0, 1)).rows[0][0], id, 'the row it was is now at the top, with its new value');
      assert.equal((await s.window(0, 1)).rows[0][2], '99');
    });

    test('closing the session while an order is being written stops it', async () => {
      const s = await conn.openTable(DB, 'big', CAP);
      // a filter that is slow for one row in a hundred: the first rows come in a second, the whole order would take a minute
      await s.setView({ sort: [{ column: 'label', desc: false }], filter: '(id % 100 <> 0 OR SLEEP(0.05) = 0)' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.deepEqual(await raw.rows("SELECT COUNT(*) FROM information_schema.processlist WHERE info LIKE 'CREATE TEMPORARY TABLE dbx_view%'"), [['1']], 'the order is being written');
      const started = Date.now();
      await s.close();
      assert.ok(Date.now() - started < 10_000, 'closing did not wait for the build to finish');
      assert.deepEqual(await raw.rows("SELECT COUNT(*) FROM information_schema.processlist WHERE info LIKE 'CREATE TEMPORARY TABLE dbx_view%'"), [['0']], 'and the server is not still building it');
    });
  });
}
