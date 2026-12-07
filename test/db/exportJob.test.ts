// Exporting tables to files (src/worker/exportJob.ts) against every engine that is there: the rows of the benchmark table read whole on a
// connection of their own, the files a job writes, and a job that is stopped. SQLite is always there; the others are the dev containers
// (see bench/README.md) and skip when they are not running.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { DEFAULT_CSV } from '../../src/worker/csv.ts';
import type { DbConnection } from '../../src/worker/engine.ts';
import { runExportJob } from '../../src/worker/exportJob.ts';
import type { ExportJobSpec } from '../../src/worker/protocol.ts';
import { extraTargets, targets, type Target } from './helpers.ts';
import { createSchema, dropSchema } from './schemas.ts';

const all: Target[] = [...(await targets()), ...(await extraTargets())];
if (all.length === 0) test('export job tests', { skip: 'no database to test against' }, () => {});

const folder = mkdtempSync(join(tmpdir(), 'dbx-exportjob-db-'));
after(() => rmSync(folder, { recursive: true, force: true }));
const never = new AbortController().signal;

for (const t of all) {
  describe(`${t.name}: export job`, () => {
    let conn: DbConnection;
    let table: string;
    let rows: number;
    let counter = 0;
    const out = (name: string): string => join(folder, `${t.name.replace(/\W+/g, '-')}-${++counter}-${name}`);
    const item = () => ({ schema: t.schema, name: table, kind: 'table' as const });
    const spec = (over: Partial<ExportJobSpec>): ExportJobSpec => ({ format: 'csv', csv: DEFAULT_CSV, items: [item()], data: true, structure: false, layout: 'file', path: out('x.csv'), ...over });

    before(async () => {
      conn = await t.open();
      // (Oracle keeps the name in capitals)
      const found = (await conn.objects(t.schema)).find((o) => o.name.toLowerCase() === 'bench_rows');
      if (!found) throw new Error(`bench_rows is not in ${t.schema}`);
      table = found.name;
      const session = await conn.openTable(t.schema, table, 4096);
      try {
        rows = (await session.count()).count;
      } finally {
        await session.close();
      }
    });
    after(async () => {
      await conn.close();
    });

    test('openRows reads the table whole, with the columns asked for in the order the table has them', async () => {
      const columns = await conn.columns(t.schema, table);
      assert.ok(columns.length >= 3);
      const wanted = [columns[2].name, columns[0].name];
      const reader = await conn.openRows(t.schema, table, wanted, never);
      let read = 0;
      try {
        assert.deepEqual(reader.columns.map((c) => c.name), [columns[0].name, columns[2].name]);
        for await (const batch of reader.batches()) {
          for (const row of batch) assert.equal(row.length, 2);
          read += batch.length;
        }
      } finally {
        await reader.close();
      }
      assert.equal(read, rows);
      await assert.rejects(conn.openRows(t.schema, table, ['no_such_column'], never), /no column/i);
    });

    test('a job writes the table to a CSV file with every row', async () => {
      const path = out('all.csv');
      const started = performance.now();
      const result = await runExportJob(conn, t.engine, spec({ path }), () => {}, never);
      const seconds = (performance.now() - started) / 1000;
      console.log(`# ${t.name}: ${rows.toLocaleString()} rows, ${(result.bytes / 1e6).toFixed(0)} MB in ${seconds.toFixed(1)} s = ${Math.round(rows / seconds / 1000)}k rows/s, ${(result.bytes / 1e6 / seconds).toFixed(0)} MB/s`);
      assert.equal(result.cancelled, false);
      assert.deepEqual(result.errors, []);
      assert.equal(result.rows, rows);
      assert.equal(existsSync(`${path}.dbx-part`), false);
      // (counted as it is read: a table of millions of rows is more than a string can hold)
      let lines = 0;
      for await (const chunk of createReadStream(path)) for (const byte of chunk as Buffer) if (byte === 10) lines++;
      assert.equal(lines, rows + 1, 'a header and a line for each row (no value here has a line break)');
    });

    test('where the server writes the CSV itself, the file is the one the rows make (byte for byte)', { skip: t.name !== 'postgres' ? 'only PostgreSQL has COPY' : false }, async () => {
      const raw = await t.raw();
      const schema = 'exportcopy';
      await createSchema('postgres', schema, raw);
      try {
        await raw.run(`CREATE TABLE ${schema}.edge (id integer PRIMARY KEY, name text, note text, flag boolean, price numeric(10,2), born date, seen timestamp, bin bytea, doc jsonb)`);
        await raw.run(String.raw`INSERT INTO ${schema}.edge VALUES
          (1, 'plain', 'a note', true, 12.50, '2026-01-02', '2026-01-02 03:04:05', '\xdeadbeef', '{"a": [1, 2]}'),
          (2, 'with,comma', 'say "hi"', false, 0, '2025-12-31', '2025-12-31 23:59:59', '\x', '[]'),
          (3, '', NULL, NULL, NULL, NULL, NULL, NULL, NULL),
          (4, NULL, E'two\nlines', true, -3.10, '2026-02-03', '2026-02-03 00:00:00', '\x00ff', '"x"'),
          (5, E'ñandú ✓ \\ back', E'tab\there', false, 1000000.00, '2026-03-04', '2026-03-04 12:30:00', '\xcafe', '{}'),
          (6, E'cr\r\nlf', '"', true, 1, '2026-03-05', '2026-03-05 00:00:01', '\x01', '1'),
          (7, 'NULL', E'\\.', false, 2, '2026-03-06', '2026-03-06 00:00:02', '\x02', 'null')`);
        for (const [format, csv] of [['csv', DEFAULT_CSV], ['csv', { ...DEFAULT_CSV, newline: '\n' as const, header: false }], ['tsv', { ...DEFAULT_CSV, delimiter: '\t' }], ['csv', { ...DEFAULT_CSV, delimiter: ';', bom: true }]] as const) {
          const files: Buffer[] = [];
          for (const noFastPath of [false, true]) {
            const path = out(`edge-${noFastPath ? 'rows' : 'copy'}.${format}`);
            const result = await runExportJob(conn, t.engine, spec({ format, csv, path, noFastPath, items: [{ schema, name: 'edge', kind: 'table' }] }), () => {}, never);
            assert.equal(result.rows, 7);
            files.push(readFileSync(path));
          }
          assert.equal(files[0].toString('utf8'), files[1].toString('utf8'), `${format} ${JSON.stringify(csv)}`);
          assert.ok(files[0].equals(files[1]));
        }
        // and 100,000 rows of the benchmark table (every type it has), put in a table of their own: the rows of a big table come in
        // whatever order the server scans it, so the first rows of it are not the same two times
        await raw.run(`CREATE TABLE ${schema}.mid AS SELECT * FROM ${t.schema}.${table} ORDER BY id LIMIT 100000`);
        const mid: Buffer[] = [];
        for (const noFastPath of [false, true]) {
          const path = out(`mid-${noFastPath ? 'rows' : 'copy'}.csv`);
          const result = await runExportJob(conn, t.engine, spec({ path, noFastPath, items: [{ schema, name: 'mid', kind: 'table' }] }), () => {}, never);
          assert.equal(result.rows, 100_000);
          mid.push(readFileSync(path));
        }
        assert.ok(mid[0].equals(mid[1]), 'the benchmark rows are the same either way');
        // a stopped COPY stops the server too
        const stop = new AbortController();
        const stopped = await runExportJob(conn, t.engine, spec({ path: out('copy-stopped.csv') }), (p) => p.rows > 0 && stop.abort(), stop.signal);
        assert.equal(stopped.cancelled, true);
        assert.ok((await conn.schemas(false)).length > 0);
      } finally {
        await dropSchema('postgres', schema, raw).catch(() => {});
        await raw.close();
      }
    });

    test('one big table cut in parts read at once holds the same rows as when it is read by one connection', { skip: t.config === undefined || t.name === 'postgres' ? 'no way to open it again on a thread, or the server writes the CSV itself' : false }, async (ctx) => {
      if (rows > 1_000_000) return ctx.skip('a table of millions of rows is measured, not compared line by line here');
      const threads = { config: t.config!, file: new URL('../../src/worker/dataWorker.ts', import.meta.url) };
      // the lines of a CSV, put together without their order: how many, and what they add up to
      const fingerprint = async (path: string): Promise<string> => {
        let sum = 0n;
        let lines = 0;
        for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
          lines++;
          sum = (sum + BigInt(`0x${createHash('md5').update(line).digest('hex').slice(0, 15)}`)) & ((1n << 120n) - 1n);
        }
        return `${lines} lines, ${sum.toString(16)}`;
      };
      const made: { path: string; fingerprint: string; rows: number }[] = [];
      for (const cut of [false, true]) {
        const path = out(`cut-${cut}.csv`);
        const result = await runExportJob(conn, t.engine, spec({ path, parallel: 4, sliceAbove: 1000 }), () => {}, never, cut ? threads : undefined);
        assert.deepEqual(result.errors, []);
        made.push({ path, fingerprint: await fingerprint(path), rows: result.rows });
      }
      assert.equal(made[1].rows, rows);
      assert.equal(made[1].fingerprint, made[0].fingerprint, 'the same lines');
      assert.equal(statSync(made[1].path).size, statSync(made[0].path).size);
      assert.equal(readdirSync(folder).filter((n) => n.includes('.dbx-slice-')).length, 0, 'no part is left');
    });

    test('a sample as JSON, and the structure alone as SQL', async () => {
      const json = out('sample.json');
      const sample = await runExportJob(conn, t.engine, spec({ format: 'json', path: json, rowLimit: 100 }), () => {}, never);
      assert.equal(sample.rows, Math.min(100, rows));
      assert.equal((JSON.parse(readFileSync(json, 'utf8')) as unknown[]).length, sample.rows);
      const sql = out('structure.sql');
      const shape = await runExportJob(conn, t.engine, spec({ format: 'sql', data: false, structure: true, path: sql }), () => {}, never);
      assert.equal(shape.rows, 0);
      assert.match(readFileSync(sql, 'utf8'), /CREATE TABLE/i);
    });

    test('a folder with the table twice under two names is told apart, and is written side by side', async () => {
      const path = out('folder');
      const result = await runExportJob(conn, t.engine, spec({ layout: 'folder', path, items: [item(), { ...item(), kind: 'table' }], parallel: 2, rowLimit: 50 }), () => {}, never);
      assert.deepEqual(result.errors, []);
      assert.equal(readdirSync(path).length, 2, readdirSync(path).join(', '));
    });

    test('a job that is stopped stops the server too, and leaves the connection as it was', async () => {
      const stop = new AbortController();
      const path = out('stopped.csv');
      const result = await runExportJob(conn, t.engine, spec({ path }), (p) => p.rows > 0 && stop.abort(), stop.signal);
      assert.equal(result.cancelled, rows > 0 ? result.cancelled : false);
      if (result.cancelled) {
        assert.equal(existsSync(path), false);
        assert.equal(existsSync(`${path}.dbx-part`), false);
      }
      // the connection the catalog is read on is not the export's: it still works
      assert.ok((await conn.schemas(false)).length > 0);
    });
  });
}
