// End-to-end check of the real data worker (dist/dataWorker.js) against both test databases: connect, catalog, windows.
import { fileURLToPath } from 'node:url';
import { RowBlock } from '../src/shared/codec.ts';
import { WorkerClient } from '../src/core/workerClient.ts';
import type { ConnectionConfig } from '../src/worker/protocol.ts';
import { devEnv } from './env.ts';
import { stats } from './util.ts';

const env = devEnv();
const created = performance.now();
const worker = new WorkerClient(fileURLToPath(new URL('../dist/dataWorker.js', import.meta.url)));
let booted = false;

const targets: { label: string; config: ConnectionConfig; schema: string }[] = [
  { label: 'postgres', schema: 'public', config: { engine: 'pg', host: '127.0.0.1', port: 55432, user: 'dbx', password: env.DBX_PG_PASSWORD, database: 'dbx' } },
  { label: 'sql server', schema: 'dbo', config: { engine: 'mssql', host: '127.0.0.1', port: 41433, user: 'sa', password: env.DBX_MSSQL_PASSWORD, database: 'dbx', trustServerCertificate: true } },
];

for (const { label, config, schema } of targets) {
  console.log(`\n== ${label}`);
  const t = performance.now();
  const connect = await worker.call('connect', { conn: label, config });
  if (!booted) {
    booted = true;
    console.log(`worker spawn -> first connect done: ${(performance.now() - created).toFixed(0)} ms (includes loading the 1 MB bundle)`);
  }
  console.log(`connect ${(performance.now() - t).toFixed(0)} ms | ${connect.serverVersion}`);

  const timed = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    const result = await fn();
    console.log(`  ${name.padEnd(34)} ${(performance.now() - start).toFixed(1).padStart(7)} ms`);
    return result;
  };
  const schemas = await timed('schemas', () => worker.call('schemas', { conn: label, includeSystem: false }));
  console.log(`  -> ${schemas.schemas.map((s) => s.name).join(', ')}`);
  const all = await timed('schemas (system included)', () => worker.call('schemas', { conn: label, includeSystem: true }));
  console.log(`  -> ${all.schemas.length} schemas`);
  const small = await timed(`objects ${schema}`, () => worker.call('objects', { conn: label, schema }));
  console.log(`  -> ${small.objects.map((o) => `${o.name}:${o.kind}:${o.estimatedRows}`).join(', ')}`);
  const big = await timed('objects scale (5000 tables + 500 views)', () => worker.call('objects', { conn: label, schema: 'scale' }));
  console.log(`  -> ${big.objects.filter((o) => o.kind === 'table').length} tables, ${big.objects.filter((o) => o.kind === 'view').length} views`);
  await timed('objects scale (again)', () => worker.call('objects', { conn: label, schema: 'scale' }));
  const cols = await timed('columns bench_rows', () => worker.call('columns', { conn: label, schema, object: 'bench_rows' }));
  console.log(`  -> ${cols.columns.length} columns, keys: ${cols.columns.filter((c) => c.isKey).map((c) => c.name).join(',')}`);

  const open = await timed('openTable bench_rows', () => worker.call('openTable', { conn: label, schema, table: 'bench_rows', maxCellChars: 4096 }));
  const t0 = performance.now();
  let strategy = '';
  while (strategy !== 'checkpoint' && performance.now() - t0 < 30_000) {
    strategy = (await worker.call('window', { session: open.session, start: 5_000_000, count: 200 })).strategy;
    if (strategy !== 'checkpoint') await new Promise((resolve) => setTimeout(resolve, 250));
  }
  console.log(`  checkpoints ready after ~${((performance.now() - t0) / 1000).toFixed(1)} s`);
  for (const pos of [0, 5_000_000, 9_999_000]) {
    const total: number[] = [];
    for (let i = 0; i < 8; i++) {
      const start = Math.min(pos + i * 997, 10_000_000 - 200);
      const s = performance.now();
      const r = await worker.call('window', { session: open.session, start, count: 200 });
      total.push(performance.now() - s);
      const block = new RowBlock(r.buffer);
      if (block.get(0, 0) !== String(start + 1) || block.rows !== 200) throw new Error(`bad window @${start}`);
    }
    console.log(`  window @${String(pos).padStart(9)} round trip median ${stats(total).median.toFixed(1)} ms`);
  }
  await worker.call('closeSession', { session: open.session });
  await worker.call('disconnect', { conn: label });
}

// A failed connection must surface as a classified error, not crash the worker.
for (const [label, config] of [
  ['wrong password (pg)', { ...targets[0].config, password: 'definitely-wrong' }],
  ['wrong password (mssql)', { ...targets[1].config, password: 'definitely-wrong' }],
  ['closed port (pg)', { ...targets[0].config, port: 1 }],
  ['unknown database (pg)', { ...targets[0].config, database: 'no_such_db' }],
  ['strict TLS vs self-signed (mssql)', { ...targets[1].config, trustServerCertificate: false }],
] as [string, ConnectionConfig][]) {
  try {
    await worker.call('connect', { conn: 'bad', config });
    console.log(`${label}: unexpectedly connected`);
  } catch (err) {
    const e = err as { kind?: string; code?: string; message: string };
    console.log(`${label}: kind=${e.kind} code=${e.code} | ${e.message.slice(0, 90)}`);
  }
}
await worker.dispose();
