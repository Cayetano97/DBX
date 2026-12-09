// Messages between the results view (a webview in the bottom panel) and the extension host. Rows travel as RowBlock
// ArrayBuffers, asked for by window like a table's; everything else is small.
import type { EngineKind, QueryEvent, RunSummary } from '../worker/protocol.ts';
import type { RunModel } from './model.ts';

/** What the view shows: the run of one SQL editor. */
export interface ResultsState {
  /** The editor the run belongs to (its URI); null before anything has run. */
  doc: string | null;
  /** The editor's file name. */
  title: string;
  /** Name of the connection it runs on. */
  connection?: string;
  /** What the connection says its server is (`production`…), shown beside its name. */
  environment?: string;
  engine?: EngineKind;
  run?: RunModel;
  /** Longest value a window carries; longer ones are cut and read whole on demand. */
  maxCellChars: number;
  /** The most rows a chart reads. */
  chartMaxRows: number;
}

/** Requests the page makes of the host, each answered by one `reply`. */
export interface ResultsCalls {
  /** `viewed`: through the order and filter the set was last given with `view`. */
  window: { params: { run: number; set: number; start: number; count: number; viewed?: boolean }; result: { buffer: ArrayBuffer } };
  cell: { params: { run: number; set: number; row: number; col: number; viewed?: boolean }; result: { value: string | null } };
  /** Sorts a complete result set and keeps the rows with a text in them: how many rows it shows now (an empty spec puts it back). */
  view: { params: { run: number; set: number; sort: { col: number; desc: boolean }[]; find: string }; result: { rows: number } };
  /** Rows of a result set with their whole values, for a chart (through the view when it is sorted or filtered). */
  rows: { params: { run: number; set: number; start: number; count: number; viewed?: boolean }; result: { rows: (string | null)[][] } };
}

export type ResultsCallName = keyof ResultsCalls;

export type ResultsCallMessage = { [K in ResultsCallName]: { type: 'call'; id: number; call: K } & ResultsCalls[K]['params'] }[ResultsCallName];

export type FromResults =
  | { type: 'ready' }
  /** Stop the run that is going. */
  | { type: 'cancel' }
  | { type: 'copy'; text: string }
  /** Write this result set (the one on show) to a file; with a view, the rows and order the page shows. */
  | { type: 'export'; set?: number; viewed?: boolean; rows?: number }
  /** Write a chart image to a file (an SVG as text, a PNG as base64). */
  | { type: 'save'; kind: 'svg' | 'png'; data: string; name: string }
  | { type: 'log'; message: string }
  | { type: 'test-result'; id: number; ok: boolean; result: unknown }
  | ResultsCallMessage;

export type ToResults =
  /** Show this (the first message, and again whenever the editor shown changes). */
  | { type: 'state'; state: ResultsState }
  /** Something happened in a run of the editor being shown. */
  | { type: 'event'; doc: string; run: number; event: QueryEvent }
  | { type: 'end'; doc: string; run: number; summary: RunSummary }
  | { type: 'reply'; id: number; ok: true; result: unknown }
  | { type: 'reply'; id: number; ok: false; error: string }
  /** Scripted checks and benchmarks (integration tests only). */
  | { type: 'test'; id: number; op: string; args?: Record<string, unknown> };
