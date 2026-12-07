// A table of 3 million rows on each of the engines that came after PostgreSQL and SQL Server (MySQL, MariaDB, SQLite, Oracle): how long
// the viewer's reads take. The dev databases have to be up (bench/README.md); one that is not is skipped.
//   node bench/db-engines.ts [rows=3000000] [only=mysql,oracle] [check=1]
// Prints a table and writes bench/results/engine-perf.json. With check=1 it exits 1 when a time is over its budget (generous: it is
// there to catch a read that turned into a scan, not to rank the engines).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extraTargets, type Target } from '../test/db/helpers.ts';
import type { TableSession } from '../src/worker/engine.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const ROWS = Number(args.rows ?? 3_000_000);
const only = args.only ? new Set(args.only.split(',')) : undefined;
const check = args.check === '1';
const CAP = 4096;
const SOURCE = 300_000; // (rows of bench_rows that are copied; SQLite's has 250,000)

interface Timings {
  engine: string;
  rows: number;
  build: number;
  open: number;
  first: number;
  deepBeforePositioned: number;
  positioned: number;
  deepAfter: number;
  sortFirst: number;
  sortDeep: number;
  filterFirst: number;
  filterCount: number;
  count: number;
}

/** What each engine has to be told to make the table: the DDL, and how to get N copies of the rows of bench_rows. */
function sql(target: Target, table: string, copies: number, perCopy: number): string[] {
  const q = `${target.schema}.${table}`;
  const source = `${target.schema}.bench_rows`;
  if (target.engine === 'oracle') {
    return [
      `CREATE TABLE ${q} (id NUMBER(19) NOT NULL PRIMARY KEY, grp NUMBER(10), txt VARCHAR2(40))`,
      `INSERT /*+ APPEND */ INTO ${q} SELECT b.id + k.k * ${perCopy}, MOD(b.id + k.k * ${perCopy}, 1000), 'row ' || (b.id + k.k * ${perCopy}) FROM ${source} b CROSS JOIN (SELECT LEVEL - 1 AS k FROM dual CONNECT BY LEVEL <= ${copies}) k`,
      'COMMIT',
    ];
  }
  const ks = (open: string) => Array.from({ length: copies }, (_, i) => `SELECT ${i} AS k`).join(open);
  if (target.engine === 'sqlite') {
    return [
      `CREATE TABLE ${q} (id INTEGER PRIMARY KEY, grp INTEGER, txt TEXT)`,
      `INSERT INTO ${q} SELECT b.id + k.k * ${perCopy}, (b.id + k.k * ${perCopy}) % 1000, 'row ' || (b.id + k.k * ${perCopy}) FROM ${source} b CROSS JOIN (${ks(' UNION ALL ')}) k`,
    ];
  }
  return [
    `CREATE TABLE ${q} (id BIGINT NOT NULL PRIMARY KEY, grp INT, txt VARCHAR(40))`,
    `INSERT INTO ${q} SELECT b.id + k.k * ${perCopy}, (b.id + k.k * ${perCopy}) % 1000, CONCAT('row ', b.id + k.k * ${perCopy}) FROM ${source} b CROSS JOIN (${ks(' UNION ALL ')}) k`,
  ];
}

const ms = async <T>(fn: () => Promise<T>): Promise<[number, T]> => {
  const started = performance.now();
  const value = await fn();
  return [Math.round(performance.now() - started), value];
};

async function untilPositioned(session: TableSession): Promise<number> {
  const started = performance.now();
  for (;;) {
    if ((await session.window(0, 1)).strategy === 'checkpoint') return Math.round(performance.now() - started);
    if (performance.now() - started > 10 * 60_000) throw new Error('positioning never became ready');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function untilView(session: TableSession): Promise<void> {
  const started = performance.now();
  for (;;) {
    if ((await session.window(0, 1)).strategy === 'view') return;
    if (performance.now() - started > 10 * 60_000) throw new Error('the order never became ready');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function measure(target: Target): Promise<Timings> {
  const table = 'perf_big';
  const raw = await target.raw();
  const conn = await target.open();
  let session: TableSession | undefined;
  try {
    await raw.run(`DROP TABLE ${target.schema}.${table}`).catch(() => {});
    const perCopy = SOURCE;
    const copies = Math.ceil(ROWS / (target.engine === 'sqlite' ? 250_000 : SOURCE));
    const [build] = await ms(async () => {
      for (const statement of sql(target, table, copies, target.engine === 'sqlite' ? 250_000 : perCopy)) await raw.run(statement);
    });
    const [open, s] = await ms(() => conn.openTable(target.schema, table, CAP));
    session = s;
    const total = copies * (target.engine === 'sqlite' ? 250_000 : SOURCE);
    const [first] = await ms(() => s.window(0, 200));
    const [deepBeforePositioned, deep] = await ms(() => s.window(total - 1000, 200));
    if (deep.rows.length !== 200) throw new Error(`${target.name}: a deep window had ${deep.rows.length} rows`);
    const positioned = await untilPositioned(s);
    const [deepAfter] = await ms(() => s.window(Math.floor(total / 2), 200));
    const [count] = await ms(() => s.count());
    const [sortFirst] = await ms(async () => {
      await s.setView({ sort: [{ column: 'txt', desc: false }], filter: '' });
      await s.window(0, 200);
    });
    const [sortDeep] = await ms(async () => {
      await untilView(s);
      await s.window(Math.floor(total / 2), 200);
    });
    const [filterFirst] = await ms(async () => {
      await s.setView({ sort: [], filter: 'grp = 7' });
      const w = await s.window(0, 200);
      if (w.rows.length === 0) throw new Error('the filter kept no row');
    });
    const [filterCount] = await ms(() => s.count());
    return { engine: target.name, rows: total, build, open, first, deepBeforePositioned, positioned, deepAfter, sortFirst, sortDeep, filterFirst, filterCount, count };
  } finally {
    await session?.close().catch(() => {});
    await conn.close().catch(() => {});
    await raw.run(`DROP TABLE ${target.schema}.${table}`).catch(() => {});
    await raw.close().catch(() => {});
  }
}

// What a time may be at most (ms). Far above what was measured: a read that became a scan of 3 million rows is what they catch.
const BUDGET: Partial<Record<keyof Timings, number>> = { open: 3000, first: 2000, deepAfter: 1500, filterFirst: 20_000, sortFirst: 60_000 };

const results: Timings[] = [];
for (const target of await extraTargets()) {
  if (only && !only.has(target.name)) continue;
  process.stdout.write(`${target.name}: building ${ROWS.toLocaleString('en')} rows... `);
  try {
    const t = await measure(target);
    results.push(t);
    console.log(`built in ${(t.build / 1000).toFixed(1)} s`);
  } catch (error) {
    console.log(`FAILED: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}

const columns: (keyof Timings)[] = ['open', 'first', 'deepBeforePositioned', 'positioned', 'deepAfter', 'count', 'sortFirst', 'sortDeep', 'filterFirst', 'filterCount'];
console.log(`\n${'ms'.padEnd(10)}${columns.map((c) => c.padStart(21)).join('')}`);
for (const t of results) console.log(`${t.engine.padEnd(10)}${columns.map((c) => String(t[c]).padStart(21)).join('')}`);

let over = 0;
for (const t of results) {
  for (const [key, limit] of Object.entries(BUDGET) as [keyof Timings, number][]) {
    if (Number(t[key]) > limit) {
      over++;
      console.log(`OVER BUDGET  ${t.engine}: ${key} ${t[key]} ms > ${limit} ms`);
    }
  }
}
mkdirSync(join(root, 'bench', 'results'), { recursive: true });
writeFileSync(join(root, 'bench', 'results', 'engine-perf.json'), `${JSON.stringify({ rows: ROWS, measured: new Date().toISOString(), results }, null, 2)}\n`);
if (check && over > 0) process.exitCode = 1;
process.exit(process.exitCode ?? 0);
