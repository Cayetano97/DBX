import { COLUMN_NAMES } from '../data.ts';
import { WindowStore } from './store.ts';
import type { Adapter, AdapterContext, BenchColumn, BenchOptions } from './types.ts';

const WIDTHS = [80, 90, 130, 80, 90, 60, 150, 70, 190, 190, 100, 200, 160, 110, 70, 260, 200, 290, 70, 100];
const ROW_HEIGHT = 24;
const HEADER_HEIGHT = 28;

export interface FrameStats {
  frames: number;
  fps: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  over20: number;
  over33: number;
}

export interface ScenarioResult {
  frames: FrameStats;
  longFrames: { count: number; maxMs: number; blockingMs: number };
  requests: number;
}

export interface BenchResult {
  grid: string;
  rows: number;
  cols: number;
  latency: number;
  env: { userAgent: string; dpr: number; viewport: [number, number] };
  mountMs: number;
  firstRowsMs: number;
  heapMB: { before: number; afterMount: number; after: number };
  domNodes: { afterMount: number; after: number };
  scenarios: Record<string, ScenarioResult>;
  reach: { scrollHeightPx: number; lastVisibleRow: number; lastRowRendered: boolean | null };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const raf = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const round = (n: number) => Math.round(n * 10) / 10;
const heapMB = () => ((performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0) / 1048576;
const domNodes = () => document.getElementsByTagName('*').length;

async function createWorker(url: string): Promise<Worker> {
  const source = await (await fetch(url)).text();
  return new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
}

function summarize(deltas: number[]): FrameStats {
  const sorted = [...deltas].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
  const mean = deltas.reduce((a, b) => a + b, 0) / Math.max(1, deltas.length);
  return {
    frames: deltas.length,
    fps: Math.round(1000 / mean),
    p50: round(at(50)),
    p95: round(at(95)),
    p99: round(at(99)),
    max: round(sorted[sorted.length - 1] ?? 0),
    over20: sorted.filter((d) => d > 20).length,
    over33: sorted.filter((d) => d > 33.4).length,
  };
}

function sampleFrames(durationMs: number, step: (frame: number) => void): Promise<FrameStats> {
  return new Promise((resolve) => {
    const deltas: number[] = [];
    let last = 0;
    let first = 0;
    let frame = 0;
    const loop = (t: number) => {
      if (!first) first = t;
      if (last) deltas.push(t - last);
      last = t;
      if (t - first >= durationMs) {
        resolve(summarize(deltas));
        return;
      }
      step(frame++);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
}

function observeLongFrames(): () => ScenarioResult['longFrames'] {
  const entries: { duration: number; blocking: number }[] = [];
  let observer: PerformanceObserver | undefined;
  const collect = (list: PerformanceEntryList) => {
    for (const e of list) entries.push({ duration: e.duration, blocking: (e as unknown as { blockingDuration?: number }).blockingDuration ?? 0 });
  };
  try {
    observer = new PerformanceObserver((list) => collect(list.getEntries()));
    observer.observe({ type: 'long-animation-frame' });
  } catch {
    observer = undefined;
  }
  return () => {
    if (observer) collect(observer.takeRecords());
    observer?.disconnect();
    return {
      count: entries.length,
      maxMs: round(Math.max(0, ...entries.map((e) => e.duration))),
      blockingMs: round(entries.reduce((sum, e) => sum + e.blocking, 0)),
    };
  };
}

function scenarioStep(name: string, scroller: HTMLElement): (frame: number) => void {
  switch (name) {
    case 'smooth':
      return () => { scroller.scrollTop += 48; };
    case 'fast':
      return () => { scroller.scrollTop += 480; };
    case 'jump': {
      let seed = 12345;
      const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
      return (frame) => {
        if (frame % 8 === 0) scroller.scrollTop = Math.floor(rnd() * (scroller.scrollHeight - scroller.clientHeight));
      };
    }
    case 'hscroll':
      return (frame) => { scroller.scrollLeft = (frame * 30) % Math.max(1, scroller.scrollWidth - scroller.clientWidth); };
    default:
      throw new Error(`unknown scenario ${name}`);
  }
}

export async function runHarness(adapter: Adapter, host: HTMLElement, opts: BenchOptions, log: (s: string) => void): Promise<BenchResult> {
  const columns: BenchColumn[] = Array.from({ length: opts.cols }, (_, i) => ({
    name: i < 20 ? COLUMN_NAMES[i] : `${COLUMN_NAMES[i % 20]}_${i}`,
    width: WIDTHS[i % 20],
  }));
  const store = new WindowStore(opts.rows, opts.latency, await createWorker(opts.workerUrl));
  const ctx: AdapterContext = { rowCount: opts.rows, columns, rowHeight: ROW_HEIGHT, headerHeight: HEADER_HEIGHT, store };

  const before = heapMB();
  const t0 = performance.now();
  await adapter.mount(host, ctx);
  const mountMs = performance.now() - t0;
  store.request(0, 60);
  while (!store.hasWindow(0)) await raf();
  await raf();
  await raf();
  const firstRowsMs = performance.now() - t0;
  await sleep(200);
  const afterMount = heapMB();
  const nodesAfterMount = domNodes();

  const scenarios: Record<string, ScenarioResult> = {};
  const scroller = adapter.scroller();
  for (const name of opts.scenarios) {
    log(`scenario ${name}…`);
    scroller.scrollTop = 0;
    scroller.scrollLeft = 0;
    await sleep(400);
    store.requests = 0;
    const stopLoaf = observeLongFrames();
    const frames = await sampleFrames(opts.durationMs, scenarioStep(name, scroller));
    scenarios[name] = { frames, longFrames: stopLoaf(), requests: store.requests };
  }

  if (opts.scenarios.length > 0) {
    log('reach end…');
    scroller.scrollLeft = 0;
    scroller.scrollTop = scroller.scrollHeight;
    await sleep(900);
  }
  const text = host.textContent ?? '';
  const expected = `ORD-${String(opts.rows).padStart(10, '0')}`;
  const result: BenchResult = {
    grid: adapter.name,
    rows: opts.rows,
    cols: opts.cols,
    latency: opts.latency,
    env: { userAgent: navigator.userAgent, dpr: devicePixelRatio, viewport: [host.clientWidth, host.clientHeight] },
    mountMs: round(mountMs),
    firstRowsMs: round(firstRowsMs),
    heapMB: { before: round(before), afterMount: round(afterMount), after: round(heapMB()) },
    domNodes: { afterMount: nodesAfterMount, after: domNodes() },
    scenarios,
    reach: {
      scrollHeightPx: scroller.scrollHeight,
      lastVisibleRow: adapter.visibleRange()[1],
      lastRowRendered: text.includes('ORD-') ? text.includes(expected) : null,
    },
  };
  if (!opts.keep) adapter.destroy();
  return result;
}
