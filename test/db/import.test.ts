// Importing the rows of a file into a table on the real servers: the values that arrive, all or nothing, the rows that do not fit, a server that
// refuses one, a cancel, identity columns and sequences, and a table made from the file. Skipped for the engines whose container is not up.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTableList } from '../../src/ddl/script.ts';
import type { TableDef } from '../../src/ddl/model.ts';
import { makeConverter, inferTable, type ConvertOptions } from '../../src/import/convert.ts';
import type { CsvRow } from '../../src/import/csvParse.ts';
import { factsFor, runImport, targetColumns, type ImportDb } from '../../src/import/run.ts';
import type { DbConnection, QuerySession } from '../../src/worker/engine.ts';
import type { QueryWorkerEvent, RunLimits } from '../../src/worker/protocol.ts';
import { QueryRecorder } from '../../src/worker/results.ts';
import { extraTargets, targets, type Target } from './helpers.ts';

function dbOver(conn: DbConnection): ImportDb & { sessions: number } {
  const open = new Map<number, { session: QuerySession; recorder?: QueryRecorder }>();
  const listeners = new Set<(e: QueryWorkerEvent) => void>();
  let next = 1;
  return {
    get sessions() {
      return open.size;
    },
    async openQuery() {
      const id = next++;
      open.set(id, { session: await conn.openQuery() });
      return id;
    },
    async runQuery(query: number, run: number, units: string[], limits: RunLimits) {
      const entry = open.get(query)!;
      entry.recorder = new QueryRecorder(limits, (data) => listeners.forEach((l) => l({ event: 'query', query, run, data })));
      return entry.session.run(units, entry.recorder);
    },
    async cancelQuery(query: number) {
      await open.get(query)?.session.cancel();
    },
    async queryRows(query: number, set: number, start: number, count: number) {
      return open.get(query)!.recorder!.rowRange(set, start, count);
    },
    async closeQuery(query: number) {
      const entry = open.get(query);
      open.delete(query);
      await entry?.session.close();
    },
    async queryMode(query: number, autoCommit: boolean) {
      open.get(query)?.session.setAutoCommit?.(autoCommit);
    },
    onQueryEvent(listener: (e: QueryWorkerEvent) => void) {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    },
  } as ImportDb & { sessions: number };
}

const TABLE = 'dbx_it_import';
const DDL: Record<string, (rel: string) => string> = {
  postgres: (t) => `create table ${t} (id integer primary key, name varchar(50) not null, qty integer, price numeric(10,2), born date, ok boolean, note text)`,
  'sql server': (t) => `create table ${t} (id int primary key, name nvarchar(50) not null, qty int, price decimal(10,2), born date, ok bit, note nvarchar(max))`,
  mysql: (t) => `create table ${t} (id int primary key, name varchar(50) not null, qty int, price decimal(10,2), born date, ok tinyint(1), note text)`,
  sqlite: (t) => `create table ${t} (id integer primary key, name text not null, qty integer, price decimal(10,2), born date, ok boolean, note text)`,
};

const OPTIONS: ConvertOptions = { dateOrder: 'dmy', decimalComma: false };
const FILE = ['ID', 'Name', 'Qty', 'Price', 'Born', 'OK', 'Note'];

const fileRow = (i: number): CsvRow => [String(i), i % 7 === 0 ? `O'Brien "${i}" ñ, ü\nline` : `name ${i}`, i % 5 === 0 ? null : String(i % 10), `${i}.25`, '31/03/2024', i % 2 ? 'yes' : 'No', i % 3 === 0 ? null : `note ${i}`];

async function* rowsOf(count: number, make: (i: number) => CsvRow = fileRow): AsyncGenerator<CsvRow> {
  for (let i = 1; i <= count; i++) yield make(i);
}

async function every(): Promise<Target[]> {
  return [...(await targets()), ...(await extraTargets())].filter((t) => t.engine !== 'oracle');
}

async function withTable<T>(name: string, body: (c: { target: Target; conn: DbConnection; db: ReturnType<typeof dbOver>; rel: string; raw: Awaited<ReturnType<Target['raw']>>; job: (rows: AsyncIterable<CsvRow>, extra?: object) => Promise<Parameters<typeof runImport>[1]> }) => Promise<T>, t: { skip(why: string): void }): Promise<T | undefined> {
  const target = (await every()).find((x) => x.name === name);
  if (!target) return void t.skip(`${name} is not available`);
  const conn = await target.open();
  const raw = await target.raw();
  const db = dbOver(conn);
  const rel = target.schema === 'main' ? TABLE : `${target.schema}.${TABLE}`;
  await raw.run(`drop table if exists ${rel}`).catch(() => undefined);
  await raw.run(DDL[name](rel));
  try {
    const job = async (rows: AsyncIterable<CsvRow>, extra: object = {}): Promise<Parameters<typeof runImport>[1]> => {
      const def = await conn.tableDefinition(target.schema, TABLE);
      const infos = await conn.columns(target.schema, TABLE);
      const table = targetColumns(def, infos);
      const converter = makeConverter(FILE, FILE.map((f) => table.find((c) => c.name.toLowerCase() === f.toLowerCase())?.name ?? null), table, OPTIONS);
      return { conn: 'c', engine: target.engine, schema: target.schema === 'main' ? '' : target.schema, table: TABLE, rows, converter, facts: factsFor(target.engine, def, converter.columns.map((c) => c.name)), firstLine: 2, onProblem: 'stop', isCancelled: () => false, ...extra };
    };
    return await body({ target, conn, db, rel, raw, job });
  } finally {
    await raw.run(`drop table if exists ${rel}`).catch(() => undefined);
    await raw.close();
    await conn.close();
  }
}

for (const name of ['postgres', 'sql server', 'mysql', 'sqlite']) {
  test(`${name}: the rows arrive with their values: dates, yes/no, NULLs, quotes, line breaks and accents`, async (t) => {
    await withTable(name, async ({ db, rel, raw, job }) => {
      const result = await runImport(db, await job(rowsOf(5000)));
      assert.equal(result.status, 'done', JSON.stringify(result));
      assert.equal(result.inserted, 5000);
      assert.equal(db.sessions, 0, 'the connection was closed');
      assert.equal((await raw.rows(`select count(*) from ${rel}`))[0][0], '5000');
      const [row] = await raw.rows(`select name, qty, price, born, note from ${rel} where id = 7`);
      assert.equal(row[0], 'O\'Brien "7" ñ, ü\nline');
      assert.equal(row[1], '7');
      assert.match(String(row[2]), /^7\.25?0*$/);
      assert.match(String(row[3]), /^2024-03-31|Mar 31 2024/, 'day-first date read as 31 March');
      assert.equal(row[4], 'note 7');
      assert.deepEqual((await raw.rows(`select qty, note from ${rel} where id = 15`))[0], [null, null], 'empty fields are NULL');
      assert.equal((await raw.rows(`select count(*) from ${rel} where ok is not null`))[0][0], '5000', 'every yes/no arrived as a boolean');
    }, t);
  });

  test(`${name}: all or nothing: a bad row stops the import before anything is kept, and says every problem`, async (t) => {
    await withTable(name, async ({ db, rel, raw, job }) => {
      const bad = (i: number): CsvRow => (i === 300 || i === 2500 ? [String(i), 'x', 'many', 'abc', '2024-02-30', 'maybe', null] : fileRow(i));
      const result = await runImport(db, await job(rowsOf(4000, bad)));
      assert.equal(result.status, 'invalid');
      assert.equal(result.inserted, 0);
      assert.deepEqual(result.problems.map((p) => p.line), [301, 2501], 'lines of the file: row 300 is line 301 with the header');
      assert.ok(result.problems[0].messages.length >= 3);
      assert.equal((await raw.rows(`select count(*) from ${rel}`))[0][0], '0', 'nothing was kept');
      assert.equal(db.sessions, 0);
    }, t);
  });

  test(`${name}: skipping the rows that do not fit imports the others and says which were left out`, async (t) => {
    await withTable(name, async ({ db, rel, raw, job }) => {
      const bad = (i: number): CsvRow => (i % 1000 === 0 ? [String(i), 'x', 'many', '1', '31/03/2024', 'yes', null] : fileRow(i));
      const result = await runImport(db, await job(rowsOf(3000, bad), { onProblem: 'skip' }));
      assert.equal(result.status, 'done');
      assert.equal(result.inserted, 2997);
      assert.equal(result.skipped, 3);
      assert.equal((await raw.rows(`select count(*) from ${rel}`))[0][0], '2997');
    }, t);
  });

  test(`${name}: a row the server refuses undoes the whole import and names the lines of the group`, async (t) => {
    await withTable(name, async ({ db, rel, raw, job }) => {
      // the same key twice, late in the file
      const dup = (i: number): CsvRow => fileRow(i === 4000 ? 17 : i);
      const result = await runImport(db, await job(rowsOf(4500, dup)));
      assert.equal(result.status, 'failed');
      assert.match(result.error ?? '', /duplicate|unique|primary|constraint|UNIQUE/i);
      assert.ok(result.failedLines && result.failedLines.from <= 4001 && result.failedLines.to >= 4001, JSON.stringify(result.failedLines));
      assert.equal((await raw.rows(`select count(*) from ${rel}`))[0][0], '0', 'the rows before it were undone');
      assert.equal(db.sessions, 0);
    }, t);
  });

  test(`${name}: cancelling stops the import and keeps nothing`, async (t) => {
    await withTable(name, async ({ db, rel, raw, job }) => {
      let cancelled = false;
      const result = await runImport(db, await job(rowsOf(200_000), { isCancelled: () => cancelled, progress: (p: { inserted: number }) => void (p.inserted > 0 && (cancelled = true)) }));
      assert.equal(result.status, 'cancelled');
      assert.equal((await raw.rows(`select count(*) from ${rel}`))[0][0], '0');
      assert.equal(db.sessions, 0);
    }, t);
  });
}

test('postgres: an identity column takes the ids of the file, the sequence goes on after them, and without ids it numbers the rows', async (t) => {
  const target = (await every()).find((x) => x.name === 'postgres');
  if (!target) return t.skip('postgres is not available');
  const conn = await target.open();
  const raw = await target.raw();
  const db = dbOver(conn);
  const rel = `${target.schema}.${TABLE}_id`;
  await raw.run(`drop table if exists ${rel}`);
  await raw.run(`create table ${rel} (id integer generated always as identity primary key, name text)`);
  try {
    const def = await conn.tableDefinition(target.schema, `${TABLE}_id`);
    const infos = await conn.columns(target.schema, `${TABLE}_id`);
    const table = targetColumns(def, infos);
    const run = (fileCols: string[], rows: CsvRow[]) => {
      const converter = makeConverter(fileCols, fileCols.map((f) => table.find((c) => c.name === f)?.name ?? null), table, OPTIONS);
      return runImport(db, { conn: 'c', engine: 'pg', schema: target.schema, table: `${TABLE}_id`, rows: (async function* () { yield* rows; })(), converter, facts: factsFor('pg', def, converter.columns.map((c) => c.name)), firstLine: 2, onProblem: 'stop', isCancelled: () => false });
    };
    assert.equal((await run(['id', 'name'], [['10', 'a'], ['20', 'b']])).status, 'done');
    await raw.run(`insert into ${rel} (name) values ('next')`);
    assert.deepEqual(await raw.rows(`select id, name from ${rel} order by id`), [['10', 'a'], ['20', 'b'], ['21', 'next']]);
    assert.equal((await run(['name'], [['c'], ['d']])).status, 'done');
    assert.deepEqual((await raw.rows(`select name from ${rel} where id > 21 order by id`)).map((r) => r[0]), ['c', 'd']);
  } finally {
    await raw.run(`drop table if exists ${rel}`);
    await raw.close();
    await conn.close();
  }
});

test('sql server: an identity column takes the ids of the file (IDENTITY_INSERT is set and unset)', async (t) => {
  const target = (await every()).find((x) => x.name === 'sql server');
  if (!target) return t.skip('sql server is not available');
  const conn = await target.open();
  const raw = await target.raw();
  const db = dbOver(conn);
  const rel = `${target.schema}.${TABLE}_id`;
  await raw.run(`drop table if exists ${rel}`);
  await raw.run(`create table ${rel} (id int identity primary key, name nvarchar(20))`);
  try {
    const def = await conn.tableDefinition(target.schema, `${TABLE}_id`);
    const table = targetColumns(def, await conn.columns(target.schema, `${TABLE}_id`));
    const converter = makeConverter(['id', 'name'], ['id', 'name'], table, OPTIONS);
    const result = await runImport(db, { conn: 'c', engine: 'mssql', schema: target.schema, table: `${TABLE}_id`, rows: (async function* () { yield ['10', 'a'] as CsvRow; yield ['20', 'b'] as CsvRow; })(), converter, facts: factsFor('mssql', def, ['id', 'name']), firstLine: 2, onProblem: 'stop', isCancelled: () => false });
    assert.equal(result.status, 'done', JSON.stringify(result));
    await raw.run(`insert into ${rel} (name) values ('next')`);
    assert.deepEqual(await raw.rows(`select id, name from ${rel} order by id`), [['10', 'a'], ['20', 'b'], ['21', 'next']]);
  } finally {
    await raw.run(`drop table if exists ${rel}`);
    await raw.close();
    await conn.close();
  }
});

for (const name of ['postgres', 'sql server', 'mysql', 'sqlite']) {
  test(`${name}: a table made from the file has the columns the values fit, and the rows go in`, async (t) => {
    const target = (await every()).find((x) => x.name === name);
    if (!target) return t.skip(`${name} is not available`);
    const conn = await target.open();
    const raw = await target.raw();
    const db = dbOver(conn);
    const tableName = `${TABLE}_new`;
    const rel = target.schema === 'main' ? tableName : `${target.schema}.${tableName}`;
    await raw.run(`drop table if exists ${rel}`).catch(() => undefined);
    try {
      const header = ['Id', 'Full Name', 'Price', 'Active', 'Joined', 'Note'];
      const sample: CsvRow[] = Array.from({ length: 300 }, (_, i) => [String(i + 1), `Person ${i}`, `${i}.50`, i % 2 ? 'yes' : 'no', '2024-01-15', i % 3 ? 'ok' : null]);
      const { table, columns } = inferTable(target.engine, header, sample, { dateOrder: 'iso', decimalComma: false }, target.schema === 'main' ? 'main' : target.schema, tableName);
      assert.deepEqual(columns.map((c) => c.name), ['id', 'full_name', 'price', 'active', 'joined', 'note']);
      const made = await conn.applyDdl(createTableList(table as TableDef, target.engine));
      assert.ok(made.ok, JSON.stringify(made));
      const def = await conn.tableDefinition(target.schema, tableName);
      const infos = await conn.columns(target.schema, tableName);
      // the kinds the file implied win over what the catalog says of a column made for it (Oracle's number(1) is a yes/no here)
      const targetCols = targetColumns(def, infos).map((c) => ({ ...c, kind: columns.find((i) => i.name === c.name)?.kind ?? c.kind }));
      const converter = makeConverter(header, columns.map((c) => c.name), targetCols, { dateOrder: 'iso', decimalComma: false });
      const result = await runImport(db, { conn: 'c', engine: target.engine, schema: target.schema === 'main' ? '' : target.schema, table: tableName, rows: (async function* () { yield* sample; })(), converter, facts: factsFor(target.engine, def, converter.columns.map((c) => c.name)), firstLine: 2, onProblem: 'stop', isCancelled: () => false });
      assert.equal(result.status, 'done', JSON.stringify(result));
      assert.equal((await raw.rows(`select count(*) from ${rel}`))[0][0], '300');
      assert.equal((await raw.rows(`select count(*) from ${rel} where note is null`))[0][0], '100');
    } finally {
      await raw.run(`drop table if exists ${rel}`).catch(() => undefined);
      await raw.close();
      await conn.close();
    }
  });
}
