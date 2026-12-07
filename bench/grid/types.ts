import type { WindowStore } from './store.ts';

export interface BenchColumn {
  name: string;
  width: number;
}

export interface AdapterContext {
  rowCount: number;
  columns: BenchColumn[];
  rowHeight: number;
  headerHeight: number;
  store: WindowStore;
}

export interface Adapter {
  name: string;
  mount(host: HTMLElement, ctx: AdapterContext): void | Promise<void>;
  scroller(): HTMLElement;
  visibleRange(): [first: number, last: number];
  destroy(): void;
}

export interface BenchOptions {
  rows: number;
  cols: number;
  latency: number;
  durationMs: number;
  scenarios: string[];
  workerUrl: string;
  keep: boolean;
}
