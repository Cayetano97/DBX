// The MySQL and MariaDB engines against the real dev databases (see bench/README.md): windows, keys, counts, types, long values.
// Everything skips when the containers are not running. The edge-case tables are dev/sql/mysql-edge-cases.sql; bench_rows has 300,000
// rows (the PostgreSQL one 10,000,000).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { DbConnection, TableSession } from '../../src/worker/engine.ts';
import { compositeRow, extraTargets, gappyRow, textKeyRow, uniqueRow, untilPositioned } from './helpers.ts';

const available = (await extraTargets()).filter((t) => t.engine === 'mysql');
const CAP = 4096;

if (available.length === 0) test('MySQL engine tests', { skip: 'dev containers are not running' }, () => {});

for (const target of available) {
  describe(target.name, () => {
    let conn: DbConnection;
    const sessions: TableSession[] = [];
    const open = async (schema: string, table: string, cap = CAP) => {
      const session = await conn.openTable(schema, table, cap);
      sessions.push(session);
      return session;
    };
    const col = (session: TableSession, name: string) => {
      const index = session.columns.findIndex((c) => c.name === name);
      assert.ok(index >= 0, `no column ${name}`);
      return index;
    };

    before(async () => {
      conn = await target.open();
    });
    after(async () => {
      await Promise.all(sessions.map((s) => s.close()));
      await conn.close();
    });

    test('names the product and the version, and where unqualified names are looked for', async () => {
      const expected: Record<string, RegExp> = { mysql: /^8\.4\.\d+ \(MySQL\)$/, 'mysql 8.0': /^8\.0\.\d+ \(MySQL\)$/, mariadb: /^11\.4\.\d+-MariaDB$/, 'mariadb 10.11': /^10\.11\.\d+-MariaDB$/ };
      assert.match(conn.serverVersion, expected[target.name]);
      assert.deepEqual(await conn.context(), { database: 'dbx', searchPath: ['dbx'] });
    });

    test('a schema is a database: the user\'s own first, the system ones only when asked for', async () => {
      const names = (await conn.schemas(false)).map((s) => s.name);
      assert.ok(names.includes('dbx') && names.includes('edge'));
      assert.ok(!names.some((n) => ['information_schema', 'mysql', 'performance_schema', 'sys'].includes(n)));
      const all = (await conn.schemas(true)).map((s) => s.name);
      assert.ok(all.includes('information_schema') && all.includes('mysql'));
      assert.deepEqual(all.slice(0, names.length), names);
      assert.deepEqual((await conn.databases()).slice(0, names.length), names);
    });

    test('lists the edge-case database with tables, views and estimates (an estimate is only that)', async () => {
      const objects = await conn.objects(target.edge);
      const byName = Object.fromEntries(objects.map((o) => [o.name, o]));
      assert.equal(byName.composite_pk.kind, 'table');
      const rows = byName.composite_pk.estimatedRows!;
      assert.ok(rows > 100_000 && rows < 300_000, `${rows} rows for 200,000`);
      assert.equal(byName.v_composite.kind, 'view');
      assert.equal(byName.v_composite.estimatedRows, null);
      assert.equal(byName.empty_table.estimatedRows, 0);
      assert.deepEqual(await conn.objects('no_such_database'), []);
    });

    test('columns: types as a column definition writes them, keys, kinds', async () => {
      const columns = await conn.columns(target.edge, 'composite_pk');
      assert.deepEqual(columns.map((c) => [c.name, c.type, c.nullable, c.isKey, c.kind]), [
        ['tenant', target.name.startsWith('mysql') ? 'int' : 'int(11)', false, true, 'number'],
        ['region', 'varchar(2)', false, true, 'text'],
        ['seq', target.name.startsWith('mysql') ? 'int' : 'int(11)', false, true, 'number'],
        ['payload', 'varchar(50)', true, false, 'text'],
      ]);
      assert.deepEqual(await conn.columns(target.edge, 'no_such_table'), []);
    });

    test('a table that does not exist is an error, not an empty table', async () => {
      await assert.rejects(conn.openTable(target.edge, 'no_such_table', CAP), /no_such_table/);
      await assert.rejects(conn.openTable('no_such_database', 'composite_pk', CAP), /composite_pk|no_such_database/);
    });

    test('composite primary key: windows match the key order everywhere', async () => {
      const s = await open(target.edge, 'composite_pk');
      assert.equal(s.keyKind, 'primary');
      assert.deepEqual(s.keyColumns, ['tenant', 'region', 'seq']);
      assert.deepEqual(s.columns.map((c) => c.isKey), [true, true, true, false]);
      await untilPositioned(s);
      for (const start of [0, 1, 1999, 2000, 9999, 10_000, 10_001, 55_555, 123_457, 199_800]) {
        const w = await s.window(start, 200);
        assert.equal(w.strategy, 'checkpoint');
        assert.equal(w.rows.length, Math.min(200, 200_000 - start), `window @${start}`);
        w.rows.forEach((row, i) => assert.deepEqual(row, compositeRow(start + i), `row ${start + i}`));
      }
      assert.equal((await s.window(250_000, 50)).rows.length, 0, 'past the end');
    });

    test('before positioning is ready the same windows come from OFFSET and agree', async () => {
      const s = await open(target.edge, 'composite_pk');
      const w = await s.window(30_000, 20); // deeper than OFFSET_LIMIT is the only case that waits
      w.rows.forEach((row, i) => assert.deepEqual(row, compositeRow(30_000 + i)));
      const shallow = await s.window(20, 5);
      shallow.rows.forEach((row, i) => assert.deepEqual(row, compositeRow(20 + i)));
    });

    test('key values with gaps: position is a rank, not an id', async () => {
      const s = await open(target.edge, 'gappy');
      await untilPositioned(s);
      for (const start of [0, 9_999, 10_000, 77_777, 99_990]) {
        const w = await s.window(start, 30);
        w.rows.forEach((row, i) => assert.deepEqual(row, gappyRow(start + i)));
      }
    });

    test('text keys sort the same way in checkpoints and windows', async () => {
      const s = await open(target.edge, 'text_key');
      assert.equal(s.keyKind, 'primary');
      await untilPositioned(s);
      for (const start of [0, 9_999, 10_000, 19_950]) {
        const w = await s.window(start, 60);
        w.rows.forEach((row, i) => assert.deepEqual(row, textKeyRow(start + i)));
      }
    });

    test('a unique index stands in for a missing primary key', async () => {
      const s = await open(target.edge, 'unique_only');
      assert.equal(s.keyKind, 'unique');
      assert.deepEqual(s.keyColumns, ['code']);
      await untilPositioned(s);
      const w = await s.window(12_345, 40);
      w.rows.forEach((row, i) => assert.deepEqual(row, uniqueRow(12_345 + i)));
    });

    test('keys a double cannot tell apart, a decimal key and a datetime key are compared exactly', async () => {
      const big = await open(target.edge, 'big_key');
      assert.equal(big.keyKind, 'primary');
      await untilPositioned(big);
      for (const start of [0, 9_999, 10_000, 10_001, 24_990]) {
        const w = await big.window(start, 10);
        w.rows.forEach((row, i) => assert.deepEqual(row, [String(9007199254740000n + BigInt(start + i + 1)), `b${start + i + 1}`]), `big @${start}`);
      }
      const decimal = await open(target.edge, 'decimal_key');
      await untilPositioned(decimal);
      for (const start of [0, 10_000, 14_990]) {
        const w = await decimal.window(start, 10);
        w.rows.forEach((row, i) => assert.deepEqual(row, [((start + i + 1) / 8).toFixed(3), `d${start + i + 1}`]));
      }
      const time = await open(target.edge, 'time_key');
      await untilPositioned(time);
      const w = await time.window(10_000, 3);
      assert.deepEqual(w.rows.map((r) => r[1]), ['t10001', 't10002', 't10003']);
      assert.equal(w.rows[0][0], '2020-01-01 00:00:20.002');
    });

    test('no key: plain offset windows, no positioning, counts still work', async () => {
      const s = await open(target.edge, 'no_key');
      assert.equal(s.keyKind, 'none');
      assert.deepEqual(s.keyColumns, []);
      const first = await s.window(0, 100);
      assert.equal(first.strategy, 'offset');
      assert.equal(first.positioning, 'unavailable');
      assert.equal(new Set(first.rows.map((r) => r[0])).size, 100);
      assert.equal((await s.window(49_950, 100)).rows.length, 50);
      assert.deepEqual(await s.count(), { count: 50_000, exact: true });
      await assert.rejects(s.cell(['1'], 'b'), /no key/);
    });

    test('identifiers that need quoting', async () => {
      const s = await open(target.edge, 'My Table');
      assert.deepEqual(s.keyColumns, ['Weird Col']);
      assert.deepEqual(s.columns.map((c) => c.name), ['Weird Col', 'select', 'order', 'quote"d', 'back`tick']);
      await untilPositioned(s);
      const w = await s.window(0, 3);
      assert.deepEqual(w.rows.map((r) => r.slice(0, 4)), [['1', 'v1', '1', 'q1'], ['2', 'v2', '2', 'q2'], ['3', 'v3', '3', 'q3']]);
      assert.equal(w.rows[0][4], 'b1');
      assert.equal(await s.cell(['500'], 'quote"d'), 'q500');
      assert.equal(await s.cell(['500'], 'back`tick'), 'b500');
    });

    test('counts: exact, bounded and empty', async () => {
      const s = await open(target.edge, 'composite_pk');
      assert.deepEqual(await s.count(), { count: 200_000, exact: true });
      assert.deepEqual(await s.count(1000), { count: 1000, exact: false });
      assert.deepEqual(await s.count(500_000), { count: 200_000, exact: true });
      const empty = await open(target.edge, 'empty_table');
      assert.equal(empty.estimatedRows, 0);
      assert.deepEqual(await empty.count(), { count: 0, exact: true });
      assert.equal((await empty.window(0, 50)).rows.length, 0);
      assert.equal((await (await open(target.edge, 'one_row')).window(0, 50)).rows.length, 1);
    });

    test('a view has no key and no estimate but pages and counts', async () => {
      const s = await open(target.edge, 'v_composite');
      assert.equal(s.objectKind, 'view');
      assert.equal(s.keyKind, 'none');
      assert.equal(s.estimatedRows, null);
      assert.deepEqual(s.write.privileges, { insert: false, update: false, delete: false });
      assert.deepEqual(await s.count(100_000), { count: 1000, exact: true });
      assert.equal((await s.window(0, 25)).rows.length, 25);
      assert.deepEqual(s.columns.map((c) => c.name), ['tenant', 'region', 'seq']);
    });

    test('a very wide table keeps every column in order', async () => {
      const s = await open(target.edge, 'wide');
      assert.equal(s.columns.length, 100);
      await untilPositioned(s);
      const w = await s.window(0, 3);
      for (const [i, row] of w.rows.entries()) {
        const g = i + 1;
        assert.equal(row.length, 100);
        assert.equal(row[0], String(g));
        for (const c of [1, 17, 50, 99]) assert.equal(row[c], String((g * c) % 1000), `row ${g} col ${c}`);
      }
    });

    test('long values are cut one character past the cap, and the full value is one call away', async () => {
      const s = await open(target.edge, 'long_values');
      await untilPositioned(s);
      const w = await s.window(0, 3);
      const [short, huge, doc, bin] = ['short', 'huge', 'doc', 'bin'].map((name) => col(s, name));
      assert.equal(w.rows[0][short], 'short 1');
      assert.equal(w.rows[0][huge]!.length, CAP + 1);
      assert.ok(w.rows[0][huge]!.startsWith('xxxx'));
      assert.equal(w.rows[0][doc]!.length, CAP + 1);
      assert.ok(w.rows[0][bin]!.length > CAP && w.rows[0][bin]!.length <= CAP + 8, `binary shown as ${w.rows[0][bin]!.length} chars`);
      assert.ok(w.rows[0][bin]!.startsWith('0xABAB'));

      const full = await s.cell(['3'], 'huge');
      assert.equal(full!.length, 100_001);
      assert.ok(full!.endsWith('x3'));
      assert.equal(await s.cell(['3'], 'short'), 'short 3');
      assert.equal(await s.cell(['3'], 'bin'), `0x${'AB'.repeat(100_000)}`);
      assert.equal(JSON.parse((await s.cell(['3'], 'doc'))!).i, 3);
      await assert.rejects(s.cell(['3'], 'no_such_column'), /No column/);
      assert.equal(await s.cell(['999'], 'huge'), null, 'no such row');
    });

    test('a value of exactly the cap is shown whole, and one more is cut', async () => {
      const s = await open(target.edge, 'long_values', 100_001);
      const w = await s.window(0, 1);
      assert.equal(w.rows[0][col(s, 'huge')]!.length, 100_001, 'whole');
      const t = await open(target.edge, 'long_values', 100_000);
      assert.equal((await t.window(0, 1)).rows[0][col(t, 'huge')]!.length, 100_001, 'cut one past');
    });

    test('a tiny cap still leaves short bounded columns alone', async () => {
      const s = await open(target.edge, 'types_zoo', 5);
      const w = await s.window(0, 4);
      assert.equal(w.rows[0][col(s, 'c')], 'ab');
      assert.equal(w.rows[0][col(s, 'vc')], 'varcha');
      assert.equal(w.rows[0][col(s, 'bin')], '0xDEAD', 'a binary(4) does not fit in 5 characters: two bytes are read, and that is more than the cap');
    });

    test('type zoo: values arrive exactly as the server would print them', async () => {
      const s = await open(target.edge, 'types_zoo');
      const w = await s.window(0, 10);
      assert.equal(w.rows.length, 4);
      const value = (row: number, name: string) => w.rows[row][col(s, name)];
      assert.ok(w.rows[1].slice(1).every((v) => v === null), 'all NULL but the id');
      assert.deepEqual(['ti', 'tiu', 'si', 'mi', 'i', 'iu', 'bi', 'biu'].map((c) => value(0, c)), ['1', '2', '3', '4', '5', '6', '7', '8']);
      assert.deepEqual(['dec30', 'num', 'f', 'd', 'b', 'b12', 'bo'].map((c) => value(0, c)), ['9.5000000000', '10.25', '1.25', '2.5', '1', '0xAAA'.replace('0xAAA', '0x0AAA'), '1']);
      assert.deepEqual(['dt', 'tm', 'dts', 'ts', 'yr'].map((c) => value(0, c)), ['2024-02-29', '13:45:10.123456', '2024-02-29 13:45:10.123456', '2024-02-29 13:45:10.123', '2024']);
      assert.deepEqual(['c', 'vc', 'tx', 'ltx', 'bin', 'vbin', 'blb', 'en', 'st'].map((c) => value(0, c)), ['ab', 'varchar', 'plain text', 'long text', '0xDEADBEEF', '0xCAFE', '0x0102', 'ok', 'a,c']);
      assert.deepEqual(JSON.parse(value(0, 'js')!), { a: 1 });
      assert.equal(value(0, 'geo'), 'POINT(1 2)');
      assert.deepEqual(['ti', 'tiu', 'si', 'mi', 'i', 'iu', 'bi', 'biu', 'dec30', 'num', 'd', 'b', 'b12', 'bo'].map((c) => value(2, c)),
        ['-128', '255', '-32768', '8388607', '-2147483648', '4294967295', '-9223372036854775808', '18446744073709551615', '12345678901234567890.1234567890', '-99999999.99', '1.7976931348623157e308', '0', '0x0001', '0']);
      assert.deepEqual(['dt', 'tm', 'dts', 'ts', 'yr'].map((c) => value(2, c)), ['0001-01-01', '-838:59:59.000000', '1000-01-01 00:00:00.000000', '1970-01-01 00:00:01.000', '1901']);
      assert.deepEqual(['c', 'vc', 'tx', 'bin', 'vbin', 'blb', 'en', 'st'].map((c) => value(2, c)), ['', '', '', '0x00000000', '0x', '0x', 'sad', '']);
      assert.equal(value(3, 'tm'), '838:59:58.999999');
      assert.equal(value(3, 'yr'), '2155');
      assert.equal(value(3, 'st'), 'a,b,c');
      assert.equal(value(3, 'vc'), 'line1\nline2\ttabbed');
      assert.equal(value(3, 'tx'), 'üñíçødé 😀 "quoted" back\\slash \'single\'');
      assert.equal(value(3, 'bo'), '5', 'a tinyint(1) holds any number');
    });

    test('zero dates and dates with a zero month are shown as the server has them', async () => {
      const s = await open(target.edge, 'zero_dates');
      const rows = (await s.window(0, 5)).rows;
      assert.deepEqual(rows[0], ['1', '0000-00-00', '0000-00-00 00:00:00', '0000-00-00 00:00:00']);
      assert.deepEqual(rows[1], ['2', '2024-00-00', '2024-02-00 10:00:00', null]);
    });

    test('binary columns that hold text come as hex, the viewer reads them as text', async () => {
      const s = await open(target.edge, 'binary_text');
      const rows = (await s.window(0, 10)).rows;
      assert.ok(rows[0][2]!.startsWith('0xFFFE3C006F00'), 'UTF-16 with a byte order mark');
      assert.equal(rows[2][2], `0x${Buffer.from('<order id="7"><note>é ñ</note></order>').toString('hex').toUpperCase()}`);
      assert.equal(rows[4][2], '0xDEADBEEF');
    });

    test('type kinds drive alignment and formatting', async () => {
      const s = await open(target.edge, 'types_zoo');
      const kind = (name: string) => s.columns.find((c) => c.name === name)!.kind;
      assert.deepEqual(['bi', 'dec30', 'f', 'b', 'bo', 'b12', 'dts', 'tm', 'yr', 'bin', 'blb', 'en', 'tx', 'geo'].map(kind), ['number', 'number', 'number', 'boolean', 'boolean', 'binary', 'datetime', 'datetime', 'number', 'binary', 'binary', 'text', 'text', 'text']);
      assert.equal(kind('js'), target.name.startsWith('mysql') ? 'json' : 'text', 'MariaDB keeps JSON as longtext');
      const type = (name: string) => s.columns.find((c) => c.name === name)!.type;
      assert.deepEqual(['dec30', 'bo', 'b12'].map(type), ['decimal(30,10)', 'tinyint(1)', 'bit(12)']);
      assert.deepEqual(['tiu', 'biu'].map(type), target.name.startsWith('mysql') ? ['tinyint unsigned', 'bigint unsigned'] : ['tinyint(3) unsigned', 'bigint(20) unsigned']);
    });

    test('a deep jump right after opening waits for positioning instead of scanning', async () => {
      const s = await open(target.schema, 'bench_rows');
      assert.equal(s.keyKind, 'primary');
      const started = Date.now();
      const w = await s.window(250_000, 200);
      assert.equal(w.rows[0][0], '250001');
      assert.equal(w.rows.length, 200);
      assert.equal(w.strategy, 'checkpoint');
      assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
      const t = Date.now();
      assert.equal((await s.window(299_900, 200)).rows.length, 100);
      assert.ok(Date.now() - t < 500, `took ${Date.now() - t} ms`);
    });

    test('bench_rows: every column as written', async () => {
      const s = await open(target.schema, 'bench_rows');
      const [row] = (await s.window(0, 1)).rows;
      assert.equal(row[col(s, 'order_no')], 'ORD-0000000001');
      assert.match(row[col(s, 'amount')]!, /^\d+\.\d\d$/);
      assert.match(row[col(s, 'created_at')]!, /^20\d\d-\d\d-\d\d \d\d:\d\d:\d\d\.000000$/);
      assert.match(row[col(s, 'uid')]!, /^[0-9a-f-]{36}$/);
      assert.equal(JSON.parse(row[col(s, 'payload')]!).k, 1);
    });

    test('concurrent windows all come back right', async () => {
      const s = await open(target.schema, 'bench_rows');
      await untilPositioned(s);
      const starts = Array.from({ length: 24 }, (_, i) => i * 12_000 + 7);
      const results = await Promise.all(starts.map((start) => s.window(start, 50)));
      results.forEach((w, i) => {
        assert.equal(w.rows.length, 50);
        assert.equal(w.rows[0][0], String(starts[i] + 1));
        assert.equal(w.rows[49][0], String(starts[i] + 50));
      });
    });

    test('a closed session refuses further work', async () => {
      const s = await conn.openTable(target.edge, 'one_row', CAP);
      await s.close();
      await assert.rejects(s.window(0, 1));
    });
  });
}
