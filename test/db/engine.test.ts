// The data engines against the real dev databases (see bench/README.md); everything skips when they are not running.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { DbConnection, TableSession } from '../../src/worker/engine.ts';
import { compositeRow, gappyRow, targets, textKeyRow, uniqueRow, untilPositioned, type Target } from './helpers.ts';

const available = await targets();
const CAP = 4096;

if (available.length === 0) test('database engine tests', { skip: 'dev containers are not running' }, () => {});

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

    test('lists the edge-case schema with tables, views and estimates', async () => {
      const schemas = (await conn.schemas(false)).map((s) => s.name);
      assert.ok(schemas.includes(target.edge) && schemas.includes(target.schema));
      const objects = await conn.objects(target.edge);
      const byName = Object.fromEntries(objects.map((o) => [o.name, o]));
      assert.equal(byName.composite_pk.kind, 'table');
      assert.equal(byName.composite_pk.estimatedRows, 200_000);
      assert.equal(byName.v_composite.kind, 'view');
      assert.equal(byName.v_composite.estimatedRows, null);
      assert.equal(byName.empty_table.estimatedRows, 0);
    });

    test('a table that does not exist is an error, not an empty table', async () => {
      await assert.rejects(conn.openTable(target.edge, 'no_such_table', CAP), /no_such_table/);
      await assert.rejects(conn.openTable('no_such_schema', 'composite_pk', CAP), /composite_pk|no_such_schema/);
    });

    test('composite primary key: windows match the key order everywhere', async () => {
      const s = await open(target.edge, 'composite_pk');
      assert.equal(s.keyKind, 'primary');
      assert.deepEqual(s.keyColumns, ['tenant', 'region', 'seq']);
      assert.deepEqual(s.columns.map((c) => c.isKey), [true, true, true, false]);
      assert.equal(s.estimatedRows, 200_000);
      await untilPositioned(s);
      for (const start of [0, 1, 1999, 2000, 9999, 10_000, 10_001, 55_555, 123_457, 199_800]) {
        const w = await s.window(start, 200);
        assert.equal(w.strategy, 'checkpoint');
        assert.equal(w.rows.length, Math.min(200, 200_000 - start), `window @${start}`);
        w.rows.forEach((row, i) => assert.deepEqual(row, compositeRow(start + i), `row ${start + i}`));
      }
      const past = await s.window(250_000, 50);
      assert.equal(past.rows.length, 0, 'past the end');
    });

    test('before positioning is ready the same windows come from OFFSET and agree', async () => {
      const s = await open(target.edge, 'composite_pk');
      const w = await s.window(30_000, 20); // shallower than OFFSET_LIMIT: answered at once, whatever the state
      w.rows.forEach((row, i) => assert.deepEqual(row, compositeRow(30_000 + i)));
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
      assert.deepEqual(s.columns.map((c) => c.name).slice(0, 4), ['Weird Col', 'select', 'order', 'quote"d']);
      await untilPositioned(s);
      const w = await s.window(0, 3);
      assert.deepEqual(w.rows.map((r) => r.slice(0, 4)), [['1', 'v1', '1', 'q1'], ['2', 'v2', '2', 'q2'], ['3', 'v3', '3', 'q3']]);
      assert.equal((await s.cell(['500'], 'quote"d')), 'q500');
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
      assert.deepEqual(await s.count(100_000), { count: 1000, exact: true });
      const w = await s.window(0, 25);
      assert.equal(w.rows.length, 25);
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
      const [short, huge, doc] = ['short', 'huge', 'doc'].map((name) => col(s, name));
      assert.equal(w.rows[0][short], 'short 1');
      assert.equal(w.rows[0][huge]!.length, CAP + 1);
      assert.ok(w.rows[0][huge]!.startsWith('xxxx'));
      assert.equal(w.rows[0][doc]!.length, CAP + 1);
      const bin = w.rows[0][col(s, 'bin')]!;
      assert.ok(bin.length > CAP && bin.length <= CAP + 8, `binary shown as ${bin.length} chars`);
      assert.ok(bin.startsWith(target.name === 'postgres' ? '\\xabab' : '0xABAB'));

      const full = await s.cell(['3'], 'huge');
      assert.equal(full!.length, 100_001);
      assert.ok(full!.endsWith('x3'));
      assert.equal(await s.cell(['3'], 'short'), 'short 3');
      const fullBin = await s.cell(['3'], 'bin');
      assert.equal(fullBin, target.name === 'postgres' ? `\\x${'ab'.repeat(50_000)}` : `0x${'AB'.repeat(100_000)}`);
      await assert.rejects(s.cell(['3'], 'no_such_column'), /No column/);
      assert.equal(await s.cell(['999'], 'huge'), null, 'no such row');
    });

    test('a tiny cap still leaves short bounded columns alone', async () => {
      const s = await open(target.edge, 'types_zoo', 5);
      const w = await s.window(0, 4);
      const text = target.name === 'postgres' ? 'txt' : 'nvc';
      assert.equal(w.rows[0][col(s, text)], 'plain ');
      assert.equal(w.rows[0][col(s, target.name === 'postgres' ? 'ch' : 'c')], 'ab   ');
      assert.equal(w.rows[0][col(s, 'vc')], 'varcha');
    });

    test('type zoo: values arrive exactly as the server would print them', async () => {
      const s = await open(target.edge, 'types_zoo');
      const w = await s.window(0, 10);
      assert.equal(w.rows.length, 4);
      const value = (row: number, name: string) => w.rows[row][col(s, name)];
      const nulls = w.rows[1];
      assert.ok(nulls.slice(1).every((v, i) => v === null || s.columns[i + 1].name === 'rv'), 'all NULL but the id (and the rowversion)');

      if (target.name === 'postgres') {
        assert.deepEqual(['i2', 'i8', 'n', 'f4', 'f8'].map((c) => value(0, c)), ['1', '2', '3.5000000000', '1.25', '2.5']);
        assert.match(value(0, 'm')!, /12\.34$/);
        assert.deepEqual(['b', 'd', 't', 'ts', 'tstz', 'iv'].map((c) => value(0, c)), ['t', '2024-02-29', '13:45:10.123456', '2024-02-29 13:45:10.123456', '2024-02-29 11:45:10.123456+00', '1 day 02:03:04']);
        assert.deepEqual(['u', 'j', 'jb', 'bytes', 'ip', 'arr', 'mood', 'txt', 'vc', 'ch', 'x'].map((c) => value(0, c)),
          ['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{"a": 1}', '{"b": [1, 2, 3]}', '\\xdeadbeef', '192.168.0.1/24', '{1,2,3}', 'ok', 'plain text', 'varchar', 'ab   ', '<root><x>1</x></root>']);
        assert.deepEqual(['i2', 'i8', 'n', 'f8', 'd', 'ts', 'tstz', 'iv', 'bytes', 'arr', 'txt', 'j', 'jb', 'x'].map((c) => value(2, c)),
          ['-32768', '9223372036854775807', '12345678901234567890.1234567890', '1.7976931348623157e+308', '0001-01-01', 'infinity', '-infinity', '-178000000 years', '\\x', '{}', '', 'null', '[]', '<a/>']);
        assert.equal(value(3, 'txt'), 'line1\nline2\ttabbed "quoted" back\\slash \'single\'');
        assert.equal(value(3, 'vc'), 'üñíçødé 😀');
      } else {
        assert.deepEqual(['ti', 'si', 'i', 'bi', 'dec38', 'num', 'mny', 'smny', 'f'].map((c) => value(0, c)), ['1', '2', '3', '4', '5.5000000000', '6.25', '7.5000', '8.5000', '1.25']);
        assert.deepEqual(['b', 'd', 't', 'dt', 'dt2', 'sdt', 'dto'].map((c) => value(0, c)),
          ['true', '2024-02-29', '13:45:10.1234567', '2024-02-29 13:45:10.123', '2024-02-29 13:45:10.1234567', '2024-02-29 13:45:00.000', '2024-02-29 13:45:10.1234567 +02:00']);
        assert.deepEqual(['u', 'bin', 'vbin', 'c', 'vc', 'nc', 'nvc', 'x'].map((c) => value(0, c)),
          ['A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11', '0xDEADBEEF', '0xCAFE', 'ab   ', 'varchar', 'nchar', 'plain text', '<root><x>1</x></root>']);
        assert.deepEqual(['ti', 'si', 'i', 'bi', 'dec38', 'num', 'mny', 'smny', 'b', 'd', 't', 'dt', 'dt2', 'sdt', 'dto'].map((c) => value(2, c)),
          ['255', '-32768', '-2147483648', '9223372036854775807', '123456789012345678.1234567890', '-99999999.99', '922337203685477.5807', '-214748.3648', 'false', '0001-01-01', '00:00:00.0000000', '1753-01-01 00:00:00.000', '0001-01-01 00:00:00.0000000', '1900-01-01 00:00:00.000', '9999-12-31 23:59:59.9999999 +14:00']);
        assert.deepEqual(['u', 'bin', 'vbin', 'vc', 'nvc', 'x'].map((c) => value(2, c)), ['FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF', '0x00000000', '0x', '', '', '<a/>']);
        assert.equal(value(3, 'vc'), 'line1\nline2\ttab');
        assert.equal(value(3, 'nvc'), 'üñíçødé 😀 "quoted" back\\slash \'single\'');
      }
      assert.deepEqual(s.columns.filter((c) => c.name === (target.name === 'postgres' ? 'b' : 'b')).map((c) => c.kind), ['boolean']);
    });

    test('type kinds drive alignment and formatting', async () => {
      const s = await open(target.edge, 'types_zoo');
      const kind = (name: string) => s.columns.find((c) => c.name === name)!.kind;
      if (target.name === 'postgres') {
        assert.deepEqual(['i8', 'n', 'm', 'b', 'ts', 'u', 'j', 'jb', 'bytes', 'arr', 'mood', 'txt'].map(kind), ['number', 'number', 'number', 'boolean', 'datetime', 'uuid', 'json', 'json', 'binary', 'text', 'text', 'text']);
      } else {
        assert.deepEqual(['bi', 'dec38', 'mny', 'b', 'dt2', 'u', 'bin', 'x', 'nvc'].map(kind), ['number', 'number', 'number', 'boolean', 'datetime', 'uuid', 'binary', 'text', 'text']);
      }
    });

    test('a deep jump right after opening waits for positioning instead of scanning', async () => {
      const s = await open(target.schema, 'bench_rows');
      assert.equal(s.keyKind, 'primary');
      const started = Date.now();
      const w = await s.window(9_000_000, 200);
      assert.equal(w.rows[0][0], '9000001');
      assert.equal(w.rows.length, 200);
      assert.equal(w.strategy, 'checkpoint');
      assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
      // And once positioned, any position is quick.
      const t = Date.now();
      assert.equal((await s.window(9_999_900, 200)).rows.length, 100);
      assert.ok(Date.now() - t < 500);
    });

    test('concurrent windows all come back right', async () => {
      const s = await open(target.schema, 'bench_rows');
      await untilPositioned(s);
      const starts = Array.from({ length: 24 }, (_, i) => i * 400_000 + 7);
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
