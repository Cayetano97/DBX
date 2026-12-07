import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import * as vscode from 'vscode';
import { COLUMN_COUNT, makeRows } from '../../bench/data.ts';
import { WorkerClient } from '../core/workerClient.ts';
import { encodeRowsNode } from '../worker/encode.ts';
import { nextMessage, openPanel } from './panel.ts';

const GRIDS = ['custom', 'glide', 'ag'] as const;

function lagMonitor() {
  const histogram = monitorEventLoopDelay({ resolution: 5 });
  histogram.enable();
  return () => {
    histogram.disable();
    return { p50Ms: histogram.percentile(50) / 1e6, p99Ms: histogram.percentile(99) / 1e6, maxMs: histogram.max / 1e6 };
  };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))] ?? 0;

function devEnv(root: string): Record<string, string> {
  const text = readFileSync(path.join(root, 'dev', '.env'), 'utf8');
  return Object.fromEntries(text.split(/\r?\n/).filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

async function transport(context: vscode.ExtensionContext) {
  const panel = openPanel(context.extensionUri, { title: 'DBX transport bench', script: 'bench-transport.js', options: {} });
  await nextMessage(panel, ['ready'], 30_000);
  const stopLag = lagMonitor();
  const results: Record<string, Record<string, unknown>> = {};
  let id = 1;
  for (const [label, count, runs] of [['window 200 rows', 200, 15], ['window 1k rows', 1000, 15], ['batch 50k rows', 50_000, 5]] as const) {
    const rows = makeRows(count);
    const json = JSON.stringify(rows);
    const kinds: Record<string, () => unknown> = {
      'object (VS Code JSON-serializes)': () => rows,
      'json string': () => json,
      'json utf8 in ArrayBuffer': () => Buffer.from(json).buffer.slice(0) as ArrayBuffer,
      'RowBlock ArrayBuffer': () => encodeRowsNode(rows, COLUMN_COUNT),
    };
    results[label] = {};
    for (const [name, make] of Object.entries(kinds)) {
      const kind = name.startsWith('object') ? 'object' : name === 'json string' ? 'json-string' : name.startsWith('json utf8') ? 'json-utf8' : 'rowblock';
      const rtts: number[] = [];
      const decodes: number[] = [];
      let isArrayBuffer = false;
      for (let i = 0; i < runs + 2; i++) {
        const payload = make();
        const myId = id++;
        const reply = nextMessage<{ type: string; id: number; decodeMs: number; isArrayBuffer: boolean }>(panel, ['echo-reply'], 120_000);
        const t = performance.now();
        void panel.webview.postMessage({ type: 'echo', id: myId, kind, payload });
        const r = await reply;
        if (i >= 2) {
          rtts.push(performance.now() - t);
          decodes.push(r.decodeMs);
        }
        isArrayBuffer = r.isArrayBuffer;
      }
      results[label][name] = { rttMedianMs: median(rtts), rttP95Ms: p95(rtts), webviewDecodeMedianMs: median(decodes), arrivedAsArrayBuffer: isArrayBuffer };
    }
  }
  const lag = stopLag();
  panel.dispose();
  return { results, extensionHostLag: lag };
}

async function e2e(context: vscode.ExtensionContext) {
  const root = context.extensionPath;
  const env = devEnv(root);
  const worker = new WorkerClient(path.join(root, 'dist', 'dataWorker.js'));
  const out: Record<string, unknown> = {};
  const targets = [
    { label: 'postgres', schema: 'public', config: { engine: 'pg' as const, host: '127.0.0.1', port: 55432, user: 'dbx', password: env.DBX_PG_PASSWORD, database: 'dbx' } },
    { label: 'sql server', schema: 'dbo', config: { engine: 'mssql' as const, host: '127.0.0.1', port: 41433, user: 'sa', password: env.DBX_MSSQL_PASSWORD, database: 'dbx', trustServerCertificate: true } },
  ];
  const panel = openPanel(context.extensionUri, { title: 'DBX e2e bench', script: 'bench-transport.js', options: {} });
  await nextMessage(panel, ['ready'], 30_000);
  let session = 0;
  const sub = panel.webview.onDidReceiveMessage(async (m: { type: string; rid: number; start: number; count: number }) => {
    if (m.type !== 'window') return;
    const r = await worker.call('window', { session, start: m.start, count: m.count });
    void panel.webview.postMessage({ type: 'rows', rid: m.rid, buffer: r.buffer, queryMs: r.queryMs, encodeMs: r.encodeMs, strategy: r.strategy });
  });
  for (const { label, schema, config } of targets) {
    await worker.call('connect', { conn: label, config });
    const open = await worker.call('openTable', { conn: label, schema, table: 'bench_rows', maxCellChars: 4096 });
    session = open.session;
    const t0 = performance.now();
    for (;;) {
      const probe = await worker.call('window', { session, start: 5_000_000, count: 200 });
      if (probe.strategy === 'checkpoint') break;
      if (performance.now() - t0 > 60_000) throw new Error('checkpoints never became ready');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const stopLag = lagMonitor();
    const done = nextMessage<{ type: string; results: unknown }>(panel, ['e2e-done', 'e2e-error'], 300_000);
    void panel.webview.postMessage({ type: 'e2e-start', id: 1, engine: label, positions: [0, 1_000_000, 5_000_000, 9_999_000], count: 200, trials: 12, total: 10_000_000 });
    const result = await done;
    if (result.type === 'e2e-error') throw new Error(JSON.stringify(result));
    out[label] = {
      checkpointsReadyAfterMs: Math.round(performance.now() - t0),
      estimatedRows: open.estimatedRows,
      windows: result.results,
      extensionHostLag: stopLag(),
    };
    await worker.call('closeSession', { session });
    await worker.call('disconnect', { conn: label });
  }
  sub.dispose();
  panel.dispose();
  await worker.dispose();
  return out;
}

async function grids(context: vscode.ExtensionContext) {
  const out: Record<string, unknown> = {};
  for (const grid of GRIDS) {
    const panel = openPanel(context.extensionUri, {
      title: `DBX grid bench: ${grid}`,
      script: `bench-${grid}.js`,
      css: grid === 'ag' ? undefined : `bench-${grid}.css`,
      options: { rows: 10_000_000, cols: 20, latency: 25, durationMs: 3000, scenarios: ['smooth', 'fast', 'jump', 'hscroll'], autorun: true },
    });
    const result = await nextMessage<{ type: string; result?: unknown; error?: string }>(panel, ['bench-result', 'bench-error'], 240_000);
    out[grid] = result.type === 'bench-result' ? result.result : { error: result.error };
    panel.dispose();
  }
  return out;
}

export async function runAll(context: vscode.ExtensionContext, only?: string[]) {
  const want = (name: string) => !only || only.includes(name);
  return {
    vscode: vscode.version,
    node: process.version,
    electron: process.versions.electron,
    platform: `${process.platform}-${process.arch}`,
    transport: want('transport') ? await transport(context) : undefined,
    e2e: want('e2e') ? await e2e(context) : undefined,
    grids: want('grids') ? await grids(context) : undefined,
  };
}
