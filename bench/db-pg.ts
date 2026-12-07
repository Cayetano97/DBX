// Postgres: random-access window strategies, count strategies and bulk streaming throughput on the 10M-row table.
import pg from 'pg';
import Cursor from 'pg-cursor';
import { CHECKPOINT_STEP, COLUMNS, TOTAL_ROWS, WINDOW, devEnv } from './env.ts';
import { measure, ms, stats, writeResult, type Stats } from './util.ts';

const TRIALS = 12;
const POSITIONS = [0, 1_000_000, 5_000_000, 9_999_000];
const env = devEnv();

const rawTypes = { getTypeParser: () => (v: string) => v } as never;
const config = { host: '127.0.0.1', port: 55432, user: 'dbx', password: env.DBX_PG_PASSWORD, database: 'dbx' };

const client = new pg.Client({ ...config, types: rawTypes });
await client.connect();
const q = (text: string, values: unknown[] = []) => client.query({ text, values, rowMode: 'array' });

const checkpointBuild = await measure(() => q(
  'SELECT id FROM (SELECT id, row_number() OVER (ORDER BY id) AS rn FROM bench_rows) s WHERE rn % $1 = 1',
  [CHECKPOINT_STEP],
), { warmup: 0, runs: 3 });
const checkpoints = (await q(
  'SELECT id FROM (SELECT id, row_number() OVER (ORDER BY id) AS rn FROM bench_rows) s WHERE rn % $1 = 1',
  [CHECKPOINT_STEP],
)).rows.map((r) => r[0] as string);

const strategies: Record<string, (pos: number) => Promise<{ rows: unknown[][] }>> = {
  offset: (pos) => q(`SELECT ${COLUMNS} FROM bench_rows ORDER BY id OFFSET $1 LIMIT $2`, [pos, WINDOW]),
  'keyset (dense ids, best case)': (pos) => q(`SELECT ${COLUMNS} FROM bench_rows WHERE id > $1 ORDER BY id LIMIT $2`, [pos, WINDOW]),
  'boundary (index-only OFFSET, then keyset)': async (pos) => {
    const b = await q('SELECT id FROM bench_rows ORDER BY id OFFSET $1 LIMIT 1', [pos]);
    return q(`SELECT ${COLUMNS} FROM bench_rows WHERE id >= $1 ORDER BY id LIMIT $2`, [b.rows[0][0], WINDOW]);
  },
  [`checkpoint (every ${CHECKPOINT_STEP})`]: (pos) => {
    const k = Math.floor(pos / CHECKPOINT_STEP);
    return q(`SELECT ${COLUMNS} FROM bench_rows WHERE id >= $1 ORDER BY id OFFSET $2 LIMIT $3`, [checkpoints[k], pos - k * CHECKPOINT_STEP, WINDOW]);
  },
};

const windows: Record<string, Record<string, { first: number } & Stats>> = {};
for (const [name, fn] of Object.entries(strategies)) {
  windows[name] = {};
  for (const base of POSITIONS) {
    const samples: number[] = [];
    for (let t = 0; t < TRIALS; t++) {
      const pos = Math.min(base + t * 997, TOTAL_ROWS - WINDOW);
      const start = performance.now();
      const res = await fn(pos);
      samples.push(performance.now() - start);
      if (res.rows.length !== WINDOW || res.rows[0][0] !== String(pos + 1)) {
        throw new Error(`${name} @ ${pos}: got ${res.rows.length} rows, first id ${res.rows[0]?.[0]}`);
      }
    }
    windows[name][String(base)] = { first: samples[0], ...stats(samples.slice(1)) };
  }
}

const other = {
  'count(*) exact': await measure(() => q('SELECT count(*) FROM bench_rows'), { warmup: 1, runs: 3 }),
  'count estimate (reltuples)': await measure(() => q("SELECT reltuples::bigint FROM pg_class WHERE oid = 'bench_rows'::regclass")),
  'open table: first window (no count)': await measure(() => q(`SELECT ${COLUMNS} FROM bench_rows ORDER BY id LIMIT ${WINDOW}`)),
  'sort unindexed (amount) top window': await measure(() => q(`SELECT ${COLUMNS} FROM bench_rows ORDER BY amount LIMIT ${WINDOW}`), { warmup: 1, runs: 3 }),
  'filter status=paid, first window': await measure(() => q(`SELECT ${COLUMNS} FROM bench_rows WHERE status = 'paid' ORDER BY id LIMIT ${WINDOW}`)),
  'filter email LIKE %9999% (seq scan)': await measure(() => q(`SELECT ${COLUMNS} FROM bench_rows WHERE email LIKE '%9999%' ORDER BY id LIMIT ${WINDOW}`), { warmup: 0, runs: 3 }),
};
await client.end();

async function stream(label: string, raw: boolean, limit = 1_000_000) {
  const c = new pg.Client({ ...config, ...(raw ? { types: rawTypes } : {}) });
  await c.connect();
  const cursor = c.query(new Cursor(`SELECT ${COLUMNS} FROM bench_rows LIMIT ${limit}`, [], raw ? { rowMode: 'array' } : {}));
  let rows = 0;
  const start = performance.now();
  for (;;) {
    const batch = await cursor.read(5000);
    if (batch.length === 0) break;
    rows += batch.length;
  }
  const elapsed = performance.now() - start;
  await cursor.close();
  await c.end();
  return { label, rows, ms: Math.round(elapsed), rowsPerSec: Math.round(rows / (elapsed / 1000)) };
}

const streaming = [
  await stream('pg-cursor, raw strings + array rows', true),
  await stream('pg-cursor, default type parsers + object rows', false),
];

console.log(`\nrandom access, window of ${WINDOW} rows, median ms (first trial in brackets)`);
console.log(`${'strategy'.padEnd(46)}${POSITIONS.map((p) => `@${p.toLocaleString('en')}`.padStart(22)).join('')}`);
for (const [name, byPos] of Object.entries(windows)) {
  console.log(name.padEnd(46) + POSITIONS.map((p) => `${ms(byPos[p].median)} (${ms(byPos[p].first)})`.padStart(22)).join(''));
}
console.log(`\ncheckpoint build (${checkpoints.length} ids): median ${ms(checkpointBuild.median)} ms`);
console.log('\nother queries');
for (const [name, v] of Object.entries(other)) console.log(`  ${name.padEnd(40)} median ${ms(v.median).padStart(8)} ms`);
console.log('\nstreaming 1M rows x 20 cols');
for (const s of streaming) console.log(`  ${s.label.padEnd(46)} ${String(s.ms).padStart(6)} ms  ${s.rowsPerSec.toLocaleString('en')} rows/s`);
console.log(`\nwritten ${writeResult('db-pg', { pg: 'postgres:16', windows, checkpointBuild, other, streaming })}`);
