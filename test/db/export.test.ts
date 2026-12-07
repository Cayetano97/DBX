// A table written to a CSV file, against the real dev databases (see bench/README.md); everything skips when they are not running.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { DEFAULT_CSV } from '../../src/worker/csv.ts';
import type { DbConnection, TableSession } from '../../src/worker/engine.ts';
import type { CsvOptions } from '../../src/worker/protocol.ts';
import { targets, type Raw } from './helpers.ts';
import { createSchema, dropSchema } from './schemas.ts';

const available = await targets();
const SCHEMA = 'exportt';
const CAP = 4096;

if (available.length === 0) test('database export tests', { skip: 'dev containers are not running' }, () => {});

const folder = mkdtempSync(join(tmpdir(), 'dbx-export-'));
let counter = 0;
const target = (): string => join(folder, `out-${++counter}.csv`);
const opts = (over: Partial<CsvOptions> = {}): CsvOptions => ({ ...DEFAULT_CSV, ...over });
const never = new AbortController().signal;
const ALL = ['id', 'name', 'note', 'flag', 'price', 'born', 'seen', 'bin'];

for (const t of available) {
  describe(`${t.name}: export to CSV`, () => {
    const pg = t.name === 'postgres';
    let conn: DbConnection;
    let raw: Raw;
    const sessions: TableSession[] = [];
    const q = (name: string) => (pg ? `"${name}"` : `[${name}]`);
    const open = async (schema: string, name: string): Promise<TableSession> => {
      const session = await conn.openTable(schema, name, CAP);
      sessions.push(session);
      return session;
    };
    const read = (path: string): string => readFileSync(path, 'utf8');

    before(async () => {
      conn = await t.open();
      raw = await t.raw();
      await createSchema(t.name, SCHEMA, raw);
      if (pg) {
        await raw.run(`CREATE TABLE ${SCHEMA}.t (id integer PRIMARY KEY, name text, note text, flag boolean, price numeric(10,2), born date, seen timestamp, bin bytea, grp integer)`);
        await raw.run(String.raw`INSERT INTO ${SCHEMA}.t VALUES
          (1, 'plain', 'a note', true, 12.50, '2026-01-02', '2026-01-02 03:04:05', '\xdeadbeef', 1),
          (2, 'with,comma', 'say "hi"', false, 0, '2025-12-31', '2025-12-31 23:59:59', '\x', 1),
          (3, '', NULL, NULL, NULL, NULL, NULL, NULL, 2),
          (4, NULL, E'two\nlines', true, -3.10, '2026-02-03', '2026-02-03 00:00:00', '\x00ff', 2),
          (5, 'ñandú ✓', E'tab\there', false, 1000000.00, '2026-03-04', '2026-03-04 12:30:00', '\xcafe', 3)`);
        await raw.run(`CREATE TABLE ${SCHEMA}.big AS SELECT g AS id, 'row ' || g AS name, g % 7 AS grp FROM generate_series(1, 120000) g; ALTER TABLE ${SCHEMA}.big ADD PRIMARY KEY (id)`);
      } else {
        await raw.run(`CREATE TABLE ${SCHEMA}.t (id int NOT NULL PRIMARY KEY, name nvarchar(40) NULL, note nvarchar(max) NULL, flag bit NULL, price decimal(10,2) NULL, born date NULL, seen datetime2(0) NULL, bin varbinary(10) NULL, grp int NOT NULL)`);
        await raw.run(`INSERT INTO ${SCHEMA}.t VALUES
          (1, N'plain', N'a note', 1, 12.50, '2026-01-02', '2026-01-02 03:04:05', 0xDEADBEEF, 1),
          (2, N'with,comma', N'say "hi"', 0, 0, '2025-12-31', '2025-12-31 23:59:59', 0x, 1),
          (3, N'', NULL, NULL, NULL, NULL, NULL, NULL, 2),
          (4, NULL, N'two' + CHAR(10) + N'lines', 1, -3.10, '2026-02-03', '2026-02-03 00:00:00', 0x00FF, 2),
          (5, N'ñandú ✓', N'tab' + CHAR(9) + N'here', 0, 1000000.00, '2026-03-04', '2026-03-04 12:30:00', 0xCAFE, 3)`);
        await raw.run(`CREATE TABLE ${SCHEMA}.big (id int NOT NULL PRIMARY KEY, name varchar(20) NOT NULL, grp int NOT NULL)`);
        await raw.run(`INSERT INTO ${SCHEMA}.big SELECT n, 'row ' + CAST(n AS varchar(10)), n % 7 FROM (SELECT TOP 120000 ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects a CROSS JOIN sys.all_objects b) x`);
      }
    });
    after(async () => {
      await Promise.all(sessions.map((s) => s.close().catch(() => {})));
      await conn.close();
      await dropSchema(t.name, SCHEMA, raw).catch(() => {});
      await raw.close();
    });

    test('every column, every type, as the server writes them, in the order of the key', async () => {
      const s = await open(SCHEMA, 't');
      const path = target();
      const progress: [number, number][] = [];
      const result = await s.exportCsv({ path, columns: ALL, options: opts() }, (rows, bytes) => progress.push([rows, bytes]), never);
      const bin = pg ? ['\\xdeadbeef', '\\x', '', '\\x00ff', '\\xcafe'] : ['0xDEADBEEF', '0x', '', '0x00FF', '0xCAFE'];
      const seen = pg ? ['2026-01-02 03:04:05', '2025-12-31 23:59:59', '', '2026-02-03 00:00:00', '2026-03-04 12:30:00'] : ['2026-01-02 03:04:05', '2025-12-31 23:59:59', '', '2026-02-03 00:00:00', '2026-03-04 12:30:00'];
      const lines = [
        'id,name,note,flag,price,born,seen,bin',
        `1,plain,a note,true,12.50,2026-01-02,${seen[0]},${bin[0]}`,
        `2,"with,comma","say ""hi""",false,0.00,2025-12-31,${seen[1]},${bin[1]}`,
        '3,"",,,,,,',
        `4,,"two\nlines",true,-3.10,2026-02-03,${seen[3]},${bin[3]}`,
        `5,ñandú ✓,tab\there,false,1000000.00,2026-03-04,${seen[4]},${bin[4]}`,
      ];
      assert.equal(read(path), `${lines.join('\r\n')}\r\n`);
      assert.deepEqual({ rows: result.rows, cancelled: result.cancelled, bytes: result.bytes }, { rows: 5, cancelled: false, bytes: statSync(path).size });
      assert.deepEqual(progress.at(-1), [5, result.bytes]);
    });

    test('the view that is on: sorted, filtered, some columns, in the order they are shown', async () => {
      const s = await open(SCHEMA, 't');
      await s.setView({ sort: [{ column: 'name', desc: true }], filter: 'grp >= 2' });
      const expected = (await raw.rows(`SELECT ${q('name')}, id FROM ${SCHEMA}.t WHERE grp >= 2 ORDER BY ${q('name')} DESC, id`)).map(([name, id]) => `${name === null ? '' : name === '' ? '""' : name},${id}`);
      assert.equal(expected.length, 3);
      const path = target();
      const result = await s.exportCsv({ path, columns: ['name', 'id'], options: opts({ newline: '\n' }) }, () => {}, never);
      assert.equal(read(path), `name,id\n${expected.join('\n')}\n`);
      assert.equal(result.rows, 3);
      // and the table as it is again
      await s.setView({ sort: [], filter: '' });
      const again = target();
      await s.exportCsv({ path: again, columns: ['id'], options: opts({ header: false, newline: '\n' }) }, () => {}, never);
      assert.equal(read(again), '1\n2\n3\n4\n5\n');
    });

    test('NULL as a word, a delimiter of its own, a byte order mark', async () => {
      const s = await open(SCHEMA, 't');
      const path = target();
      await s.exportCsv({ path, columns: ['id', 'name', 'note'], options: opts({ delimiter: ';', nullText: 'NULL', bom: true, header: false }) }, () => {}, never);
      const bytes = readFileSync(path);
      assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
      assert.equal(bytes.subarray(3).toString('utf8'), '1;plain;a note\r\n2;with,comma;say "hi"\r\n'.replace('say "hi"', '"say ""hi"""') + '3;"";NULL\r\n4;NULL;"two\nlines"\r\n5;ñandú ✓;tab\there\r\n');
    });

    test('a file of 120,000 rows has every row once, in order', async () => {
      const s = await open(SCHEMA, 'big');
      await s.setView({ sort: [{ column: 'grp', desc: false }], filter: 'grp <> 3' });
      const path = target();
      const result = await s.exportCsv({ path, columns: ['grp', 'id', 'name'], options: opts({ newline: '\n' }) }, () => {}, never);
      const expected = await raw.rows(`SELECT grp, id, ${q('name')} FROM ${SCHEMA}.big WHERE grp <> 3 ORDER BY grp, id`);
      assert.equal(result.rows, expected.length);
      const lines = read(path).split('\n');
      assert.equal(lines.length, expected.length + 2, 'a header, the rows and the end of the last line');
      assert.equal(lines[0], 'grp,id,name');
      for (const i of [0, 1, 999, 50_000, expected.length - 1]) assert.equal(lines[i + 1], expected[i].join(','), `line ${i + 2}`);
    });

    test('a column that is not there, a file that cannot be made', async () => {
      const s = await open(SCHEMA, 't');
      await assert.rejects(() => s.exportCsv({ path: target(), columns: ['id', 'nope'], options: opts() }, () => {}, never), /No column named nope/);
      await assert.rejects(() => s.exportCsv({ path: join(folder, 'no', 'such', 'dir', 'x.csv'), columns: ['id'], options: opts() }, () => {}, never), /ENOENT/);
      await assert.rejects(() => s.exportCsv({ path: target(), columns: ['id'], options: opts({ delimiter: ';;' }) }, () => {}, never), /one character/);
      assert.deepEqual(readdirSync(folder).filter((f) => f.endsWith('.dbx-part')), []);
    });

    test('stopped part of the way: nothing is left, and the table is still readable', async () => {
      const s = await open(t.schema, 'bench_rows');
      const stop = new AbortController();
      const path = target();
      const result = await s.exportCsv({ path, columns: s.columns.map((c) => c.name), options: opts() }, (rows) => rows >= 20_000 && stop.abort(), stop.signal);
      assert.equal(result.cancelled, true);
      assert.equal(existsSync(path), false);
      assert.deepEqual(readdirSync(folder).filter((f) => f.endsWith('.dbx-part')), []);
      assert.equal((await s.window(0, 3)).rows.length, 3, 'the viewer goes on working');
    });

    test('stopped while the server is still sorting: it does not wait for the sort to finish', async () => {
      const s = await open(t.schema, 'bench_rows');
      const column = s.columns.find((c) => !c.isKey && c.kind === 'text');
      assert.ok(column, 'a text column to sort by');
      await s.setView({ sort: [{ column: column.name, desc: false }], filter: '' });
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 400);
      const started = Date.now();
      const path = target();
      const result = await s.exportCsv({ path, columns: [s.columns[0].name], options: opts() }, () => {}, stop.signal);
      assert.equal(result.cancelled, true);
      assert.ok(Date.now() - started < 3000, `stopped in ${Date.now() - started} ms`);
      assert.equal(existsSync(path), false);
    });
  });
}
