// Webview side of the in-VS-Code transport and end-to-end window benchmarks.
import { RowBlock } from '../../src/shared/codec.ts';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

const vscode = acquireVsCodeApi();
const decoder = new TextDecoder();
const status = document.getElementById('status') as HTMLElement;
const pending = new Map<number, (m: { buffer: ArrayBuffer; queryMs: number; encodeMs: number; strategy: string }) => void>();
let nextRid = 1;

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))] ?? 0;

function readVisible(block: RowBlock): number {
  let n = 0;
  for (let r = 0; r < Math.min(40, block.rows); r++) for (let c = 0; c < block.cols; c++) n += block.get(r, c)?.length ?? 0;
  return n;
}

function echo(m: { id: number; kind: string; payload: unknown }): void {
  const t = performance.now();
  let bytes = 0;
  switch (m.kind) {
    case 'object':
      bytes = (m.payload as unknown[]).length;
      break;
    case 'json-string':
      bytes = (m.payload as string).length;
      JSON.parse(m.payload as string);
      break;
    case 'rowblock': {
      const buffer = m.payload as ArrayBuffer;
      bytes = buffer.byteLength;
      readVisible(new RowBlock(buffer));
      break;
    }
    case 'json-utf8': {
      const buffer = m.payload as ArrayBuffer;
      bytes = buffer.byteLength;
      JSON.parse(decoder.decode(buffer));
      break;
    }
  }
  vscode.postMessage({ type: 'echo-reply', id: m.id, kind: m.kind, decodeMs: performance.now() - t, bytes, isArrayBuffer: m.payload instanceof ArrayBuffer });
}

function requestWindow(start: number, count: number) {
  const rid = nextRid++;
  return new Promise<{ buffer: ArrayBuffer; queryMs: number; encodeMs: number; strategy: string }>((resolve) => {
    pending.set(rid, resolve);
    vscode.postMessage({ type: 'window', rid, start, count });
  });
}

async function e2e(m: { id: number; engine: string; positions: number[]; count: number; trials: number; total: number }): Promise<void> {
  const results = [];
  for (const base of m.positions) {
    const totals: number[] = [];
    const queries: number[] = [];
    const encodes: number[] = [];
    let strategy = '';
    for (let t = 0; t < m.trials; t++) {
      const start = Math.min(base + t * 997, m.total - m.count);
      const t0 = performance.now();
      const reply = await requestWindow(start, m.count);
      const block = new RowBlock(reply.buffer);
      readVisible(block);
      totals.push(performance.now() - t0);
      queries.push(reply.queryMs);
      encodes.push(reply.encodeMs);
      strategy = reply.strategy;
      if (block.get(0, 0) !== String(start + 1) || block.rows !== m.count) throw new Error(`bad window @${start}: ${block.get(0, 0)} / ${block.rows} rows`);
    }
    results.push({ pos: base, strategy, endToEndMedianMs: median(totals), endToEndP95Ms: p95(totals), queryMedianMs: median(queries), encodeMedianMs: median(encodes) });
  }
  vscode.postMessage({ type: 'e2e-done', id: m.id, engine: m.engine, results });
}

window.addEventListener('message', (event) => {
  const m = event.data;
  switch (m.type) {
    case 'echo':
      echo(m);
      break;
    case 'rows':
      pending.get(m.rid)?.(m);
      pending.delete(m.rid);
      break;
    case 'e2e-start':
      status.textContent = `e2e ${m.engine}`;
      e2e(m).catch((err) => vscode.postMessage({ type: 'e2e-error', id: m.id, error: String(err) }));
      break;
  }
});

status.textContent = 'ready';
vscode.postMessage({ type: 'ready' });
