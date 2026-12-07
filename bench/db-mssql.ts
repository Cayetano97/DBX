// SQL Server: random-access window strategies, count strategies and bulk streaming throughput on the 10M-row table.
import { Connection, Request, TYPES } from 'tedious';
import { CHECKPOINT_STEP, COLUMNS, TOTAL_ROWS, WINDOW, devEnv } from './env.ts';
import { measure, ms, stats, writeResult, type Stats } from './util.ts';

const TRIALS = 12;
const POSITIONS = [0, 1_000_000, 5_000_000, 9_999_000];
const env = devEnv();

function connect(): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const conn = new Connection({
      server: '127.0.0.1',
      authentication: { type: 'default', options: { userName: 'sa', password: env.DBX_MSSQL_PASSWORD } },
      options: {
        port: 41433,
        database: 'dbx',
        encrypt: true,
        trustServerCertificate: true,
        rowCollectionOnRequestCompletion: false,
        useUTC: true,
        requestTimeout: 300_000,
      },
    });
    conn.connect((err) => (err ? reject(err) : resolve(conn)));
  });
}

function toCell(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return `0x${v.toString('hex')}`;
  return String(v);
}

type Param = [name: string, type: (typeof TYPES)[keyof typeof TYPES], value: unknown];

function run(
  conn: Connection,
  sql: string,
  params: Param[] = [],
  onRow: (columns: { value: unknown }[]) => void = () => {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = new Request(sql, (err) => (err ? reject(err) : resolve()));
    for (const [name, type, value] of params) req.addParameter(name, type, value as never);
    req.on('row', onRow);
    conn.execSql(req);
  });
}

async function rows(conn: Connection, sql: string, params: Param[] = []): Promise<(string | null)[][]> {
  const out: (string | null)[][] = [];
  await run(conn, sql, params, (columns) => {
    const row = new Array<string | null>(columns.length);
    for (let i = 0; i < columns.length; i++) row[i] = toCell(columns[i].value);
    out.push(row);
  });
  return out;
}

const conn = await connect();
const sel = `SELECT ${COLUMNS} FROM dbo.bench_rows`;
const page = (where: string) => `${sel} ${where} ORDER BY id OFFSET @skip ROWS FETCH NEXT @n ROWS ONLY`;

const CHECKPOINT_SQL =
  'SELECT id FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn FROM dbo.bench_rows) s WHERE rn % @step = 1';
const checkpointBuild = await measure(
  () => rows(conn, CHECKPOINT_SQL, [['step', TYPES.Int, CHECKPOINT_STEP]]),
  { warmup: 0, runs: 3 },
);
const checkpoints = (await rows(conn, CHECKPOINT_SQL, [['step', TYPES.Int, CHECKPOINT_STEP]])).map((r) => r[0]!);

const strategies: Record<string, (pos: number) => Promise<(string | null)[][]>> = {
  offset: (pos) => rows(conn, page(''), [['skip', TYPES.BigInt, pos], ['n', TYPES.Int, WINDOW]]),
  'keyset (dense ids, best case)': (pos) =>
    rows(conn, page('WHERE id > @id').replace('@skip', '0'), [['id', TYPES.BigInt, pos], ['n', TYPES.Int, WINDOW]]),
  'boundary (index-only OFFSET, then keyset)': async (pos) => {
    const b = await rows(conn, 'SELECT id FROM dbo.bench_rows ORDER BY id OFFSET @skip ROWS FETCH NEXT 1 ROWS ONLY', [['skip', TYPES.BigInt, pos]]);
    return rows(conn, page('WHERE id >= @id').replace('@skip', '0'), [['id', TYPES.BigInt, b[0][0]], ['n', TYPES.Int, WINDOW]]);
  },
  [`checkpoint (every ${CHECKPOINT_STEP})`]: (pos) => {
    const k = Math.floor(pos / CHECKPOINT_STEP);
    return rows(conn, page('WHERE id >= @id'), [['id', TYPES.BigInt, checkpoints[k]], ['skip', TYPES.Int, pos - k * CHECKPOINT_STEP], ['n', TYPES.Int, WINDOW]]);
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
      if (res.length !== WINDOW || res[0][0] !== String(pos + 1)) {
        throw new Error(`${name} @ ${pos}: got ${res.length} rows, first id ${res[0]?.[0]}`);
      }
    }
    windows[name][String(base)] = { first: samples[0], ...stats(samples.slice(1)) };
  }
}

const top = `SELECT TOP (${WINDOW}) ${COLUMNS} FROM dbo.bench_rows`;
const other = {
  'count(*) exact': await measure(() => rows(conn, 'SELECT COUNT_BIG(*) FROM dbo.bench_rows'), { warmup: 1, runs: 3 }),
  'count estimate (dm_db_partition_stats)': await measure(() => rows(conn, "SELECT SUM(row_count) FROM sys.dm_db_partition_stats WHERE object_id = OBJECT_ID('dbo.bench_rows') AND index_id IN (0, 1)")),
  'open table: first window (no count)': await measure(() => rows(conn, `${top} ORDER BY id`)),
  'sort unindexed (amount) top window': await measure(() => rows(conn, `${top} ORDER BY amount`), { warmup: 1, runs: 3 }),
  'filter status=paid, first window': await measure(() => rows(conn, `${top} WHERE status = N'paid' ORDER BY id`)),
  'filter email LIKE %9999% (scan)': await measure(() => rows(conn, `${top} WHERE email LIKE N'%9999%' ORDER BY id`), { warmup: 0, runs: 3 }),
};

async function stream(label: string, convert: boolean, limit = 1_000_000) {
  let n = 0;
  const start = performance.now();
  await run(conn, `SELECT TOP (${limit}) ${COLUMNS} FROM dbo.bench_rows`, [], (columns) => {
    n++;
    if (convert) for (let i = 0; i < columns.length; i++) toCell(columns[i].value);
  });
  const elapsed = performance.now() - start;
  return { label, rows: n, ms: Math.round(elapsed), rowsPerSec: Math.round(n / (elapsed / 1000)) };
}

const streaming = [await stream('tedious, row events only', false), await stream('tedious, row events + string cells', true)];
conn.close();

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
console.log(`\nwritten ${writeResult('db-mssql', { mssql: 'SQL Server 2022 CU19 (container)', windows, checkpointBuild, other, streaming })}`);
