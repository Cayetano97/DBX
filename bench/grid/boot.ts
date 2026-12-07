import { runHarness, type BenchResult } from './harness.ts';
import type { Adapter, BenchOptions } from './types.ts';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

type Overrides = Partial<BenchOptions> & { autorun?: boolean };

declare global {
  interface Window {
    __benchResult?: BenchResult;
    __benchError?: string;
  }
}

export function boot(adapter: Adapter): void {
  const params = new URLSearchParams(location.search);
  const body: Overrides = document.body.dataset.options ? JSON.parse(document.body.dataset.options) : {};
  const opts: BenchOptions = {
    rows: body.rows ?? Number(params.get('rows') ?? 10_000_000),
    cols: body.cols ?? Number(params.get('cols') ?? 20),
    latency: body.latency ?? Number(params.get('latency') ?? 25),
    durationMs: body.durationMs ?? Number(params.get('duration') ?? 4000),
    scenarios: body.scenarios ?? (params.get('scenarios') ?? 'smooth,fast,jump,hscroll').split(',').filter(Boolean),
    workerUrl: body.workerUrl ?? '/dist/webview/bench-data-worker.js',
    keep: body.keep ?? params.get('keep') === '1',
  };
  const autorun = body.autorun ?? params.get('autorun') === '1';
  const host = document.getElementById('host') as HTMLElement;
  const status = document.getElementById('status') as HTMLElement;
  const out = document.getElementById('out') as HTMLElement;
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : undefined;
  (document.getElementById('title') as HTMLElement).textContent = `${adapter.name} · ${opts.rows.toLocaleString('en')} rows × ${opts.cols} cols · ${opts.latency} ms latency`;

  const run = async () => {
    status.textContent = 'running…';
    try {
      const result = await runHarness(adapter, host, opts, (s) => { status.textContent = s; });
      window.__benchResult = result;
      status.textContent = 'done';
      out.style.display = 'block';
      out.textContent = JSON.stringify(result, null, 2);
      vscode?.postMessage({ type: 'bench-result', result });
    } catch (err) {
      window.__benchError = String(err instanceof Error ? err.stack : err);
      status.textContent = `error: ${window.__benchError}`;
      vscode?.postMessage({ type: 'bench-error', error: window.__benchError });
    }
  };

  if (autorun) void run();
  else {
    const button = document.createElement('button');
    button.textContent = 'Run';
    button.onclick = () => { button.remove(); void run(); };
    (document.getElementById('bar') as HTMLElement).append(button);
  }
}
