import { tr } from '../shared/translate.ts';
// What the data worker keeps of a query while it runs and afterwards: the rows of each result set, packed into RowBlocks
// of CHUNK_ROWS rows (the size of a viewer window), so a window is one buffer copy; and the running account of the run
// (statements, result sets, messages) that is reported to the host as it happens. Engine-neutral and pure.
import { RowBlock, type Cell } from '../shared/codec.ts';
import { encodeRowsNode } from './encode.ts';
import type { ColumnInfo, QueryEvent } from './protocol.ts';
import { buildView, isShaped, type ResultViewSpec } from './resultView.ts';

/** Rows per chunk: the same as the viewer's window (src/webview/table/store.ts), so a full window is a stored chunk as it is. */
export const CHUNK_ROWS = 256;
/** No single value is kept past this many characters, whatever the limits say. */
export const MAX_STORED_CELL = 16_000_000;

export interface SpoolLimits {
  maxRows: number;
  /** Approximate: what the stored rows take in memory. */
  maxBytes: number;
}

export class ResultSpool {
  readonly cols: number;
  /** Set when a limit stopped the rows: which one. */
  truncated: 'rows' | 'bytes' | undefined;
  private readonly limits: SpoolLimits;
  private readonly chunks: ArrayBuffer[] = [];
  /** The longest value (in characters) of each chunk: a chunk without a long value is served as it is. */
  private readonly longest: number[] = [];
  private tail: Cell[][] = [];
  private tailChars = 0;
  private count = 0;
  private stored = 0;

  constructor(cols: number, limits: SpoolLimits) {
    this.cols = cols;
    this.limits = limits;
  }

  get rows(): number {
    return this.count;
  }

  get bytes(): number {
    return this.stored + this.tailChars;
  }

  /** Keeps a row. Returns false, and keeps nothing, once a limit is reached (`truncated` says which). */
  push(row: Cell[]): boolean {
    if (this.truncated) return false;
    if (this.count >= this.limits.maxRows) {
      this.truncated = 'rows';
      return false;
    }
    if (this.bytes >= this.limits.maxBytes) {
      this.truncated = 'bytes';
      return false;
    }
    let chars = 0;
    for (let c = 0; c < this.cols; c++) {
      const value = row[c];
      if (typeof value !== 'string') continue;
      if (value.length > MAX_STORED_CELL) row[c] = value.slice(0, MAX_STORED_CELL);
      chars += value.length;
    }
    this.tail.push(row);
    this.tailChars += chars + this.cols * 4;
    this.count++;
    if (this.tail.length === CHUNK_ROWS) this.seal();
    return true;
  }

  private seal(): void {
    let longest = 0;
    for (const row of this.tail) {
      for (let c = 0; c < this.cols; c++) {
        const value = row[c];
        if (typeof value === 'string' && value.length > longest) longest = value.length;
      }
    }
    const buffer = encodeRowsNode(this.tail, this.cols);
    this.chunks.push(buffer);
    this.longest.push(longest);
    this.stored += buffer.byteLength;
    this.tail = [];
    this.tailChars = 0;
  }

  /**
   * Rows `start..start+count-1` (as many as exist) as a RowBlock. Values longer than `cap` characters are cut to `cap + 1`,
   * which is how the viewer knows they were cut; `cell` has the whole value.
   */
  window(start: number, count: number, cap: number): ArrayBuffer {
    const end = Math.min(this.count, start + count);
    if (start >= end) return encodeRowsNode([], this.cols);
    const cut = (value: Cell): Cell => (value !== null && value.length > cap ? value.slice(0, cap + 1) : value);
    // The usual request, a whole aligned window of a sealed chunk with nothing to cut, is a copy of the chunk.
    if (count === CHUNK_ROWS && start % CHUNK_ROWS === 0 && start >> 8 < this.chunks.length && this.longest[start >> 8] <= cap) return this.chunks[start >> 8].slice(0);
    const rows: Cell[][] = [];
    for (let r = start; r < end; r++) rows.push(this.rowAt(r).map(cut));
    return encodeRowsNode(rows, this.cols);
  }

  /** Like `window`, for rows `start..start+count-1` of a list of row numbers. */
  windowAt(order: ArrayLike<number>, start: number, count: number, cap: number): ArrayBuffer {
    const cut = (value: Cell): Cell => (value !== null && value.length > cap ? value.slice(0, cap + 1) : value);
    return encodeRowsNode(this.rowsAt(order, start, count).map((row) => row.map(cut)), this.cols);
  }

  /** Rows `start..start+count-1` (as many as exist) with their whole values. */
  range(start: number, count: number): Cell[][] {
    const out: Cell[][] = [];
    for (let r = Math.max(0, start); r < Math.min(this.count, start + count); r++) out.push(this.rowAt(r));
    return out;
  }

  /** Calls `visit` with every row, in order, with its whole values (each chunk is decoded once). */
  scan(visit: (row: Cell[], index: number) => void): void {
    let index = 0;
    for (const chunk of this.chunks) {
      const block = new RowBlock(chunk);
      for (let local = 0; local < block.rows; local++, index++) {
        const row = new Array<Cell>(this.cols);
        for (let c = 0; c < this.cols; c++) row[c] = block.get(local, c);
        visit(row, index);
      }
    }
    for (const row of this.tail) visit(row, index++);
  }

  /** Rows `start..start+count-1` of a list of row numbers (a view), with their whole values. */
  rowsAt(order: ArrayLike<number>, start: number, count: number): Cell[][] {
    const out: Cell[][] = [];
    let loaded = -1;
    let block: RowBlock | undefined;
    for (let i = Math.max(0, start); i < Math.min(order.length, start + count); i++) {
      const row = order[i];
      const k = row >> 8;
      if (k >= this.chunks.length) {
        out.push(this.tail[row - this.chunks.length * CHUNK_ROWS]);
        continue;
      }
      if (k !== loaded) {
        block = new RowBlock(this.chunks[k]);
        loaded = k;
      }
      const local = row & (CHUNK_ROWS - 1);
      const values = new Array<Cell>(this.cols);
      for (let c = 0; c < this.cols; c++) values[c] = block!.get(local, c);
      out.push(values);
    }
    return out;
  }

  /** The whole value of one cell. */
  cell(row: number, col: number): Cell {
    if (row < 0 || row >= this.count || col < 0 || col >= this.cols) throw new Error(tr('No cell at row {0}, column {1}', row, col));
    return this.rowAt(row)[col];
  }

  private rowAt(row: number): Cell[] {
    const k = row >> 8;
    if (k >= this.chunks.length) return this.tail[row - this.chunks.length * CHUNK_ROWS];
    const block = new RowBlock(this.chunks[k]);
    const local = row & (CHUNK_ROWS - 1);
    const out = new Array<Cell>(this.cols);
    for (let c = 0; c < this.cols; c++) out[c] = block.get(local, c);
    return out;
  }
}

export interface RunOptions {
  maxRows: number;
  maxBytes: number;
  /** Longest value a window carries (see ResultSpool.window). */
  maxCellChars: number;
}

interface SetState {
  id: number;
  statement: number;
  columns: ColumnInfo[];
  spool: ResultSpool;
  done: boolean;
  /** Rows already announced, and when: progress is reported at most every PROGRESS_MS. */
  announced: number;
  /** The rows to show, in order, when the set is looked at sorted or filtered (see `setView`). */
  view?: Uint32Array;
}

/** How often (at most) the host hears about growing row counts. */
export const PROGRESS_MS = 80;
/** Time is looked at every this many rows, not on every one. */
const TIME_EVERY = 64;

/**
 * The account of one run. The engines feed it as the server answers; it keeps the rows (a spool per result set) and
 * reports what happens through `emit`.
 */
export class QueryRecorder {
  readonly options: RunOptions;
  private readonly emit: (event: QueryEvent) => void;
  private readonly now: () => number;
  private readonly sets: SetState[] = [];
  private statement = -1;
  private statementStarted = 0;
  private lastProgress = 0;

  constructor(options: RunOptions, emit: (event: QueryEvent) => void, now: () => number = () => performance.now()) {
    this.options = options;
    this.emit = emit;
    this.now = now;
  }

  get setCount(): number {
    return this.sets.length;
  }

  beginStatement(index: number, text: string): void {
    this.statement = index;
    this.statementStarted = this.now();
    this.emit({ kind: 'statement', statement: index, text });
  }

  /** A result set starts; returns its id. */
  beginSet(columns: ColumnInfo[]): number {
    const id = this.sets.length;
    this.sets.push({ id, statement: this.statement, columns, spool: new ResultSpool(columns.length, this.options), done: false, announced: 0 });
    this.emit({ kind: 'columns', statement: this.statement, set: id, columns });
    return id;
  }

  /** Better type names for a set whose columns were already announced. */
  setTypes(set: number, columns: ColumnInfo[]): void {
    const state = this.sets[set];
    if (!state) return;
    state.columns = columns;
    this.emit({ kind: 'types', set, columns });
  }

  /** Keeps a row; false means the set is full and the caller should stop reading. */
  addRow(set: number, row: Cell[]): boolean {
    const state = this.sets[set];
    const kept = state.spool.push(row);
    const rows = state.spool.rows;
    if (kept && (rows === 1 || rows % TIME_EVERY === 0)) this.progress(state, false);
    return kept;
  }

  private progress(state: SetState, force: boolean): void {
    const rows = state.spool.rows;
    if (rows === state.announced) return;
    const now = this.now();
    if (!force && state.announced > 0 && now - this.lastProgress < PROGRESS_MS) return;
    this.lastProgress = now;
    state.announced = rows;
    this.emit({ kind: 'rows', set: state.id, rows });
  }

  endSet(set: number): void {
    const state = this.sets[set];
    if (!state || state.done) return;
    state.done = true;
    this.progress(state, true);
    this.emit({ kind: 'set-done', set, rows: state.spool.rows, truncated: state.spool.truncated });
  }

  message(text: string, severity: 'info' | 'error' = 'info'): void {
    this.emit({ kind: 'message', statement: this.statement, text, severity });
  }

  /** The current statement is over (ended or failed): open sets are closed, and the host is told how long it took. */
  endStatement(info: { affected?: number; command?: string } = {}): void {
    for (const state of this.sets) if (state.statement === this.statement) this.endSet(state.id);
    this.emit({ kind: 'statement-done', statement: this.statement, ms: this.now() - this.statementStarted, affected: info.affected, command: info.command });
  }

  /** Whether the last set of the current statement is still open (rows may still come). */
  openSet(): number | undefined {
    const last = this.sets[this.sets.length - 1];
    return last && last.statement === this.statement && !last.done ? last.id : undefined;
  }

  /**
   * Sorts or filters a set that is complete, for the windows asked with `viewed`: answers how many rows it shows. A spec that changes
   * nothing drops the view. The rows are not copied, only their order is kept.
   */
  setView(set: number, spec: ResultViewSpec): number {
    const state = this.sets[set];
    if (!state) throw new Error(tr('No result set {0}', set));
    if (!state.done) throw new Error(tr('The rows are still arriving'));
    if (!isShaped(spec)) {
      state.view = undefined;
      return state.spool.rows;
    }
    state.view = buildView(state.spool, state.columns.map((c) => c.kind), spec);
    return state.view.length;
  }

  private shown(set: number, viewed: boolean): { state: SetState; view: Uint32Array | undefined } {
    const state = this.sets[set];
    if (!state) throw new Error(tr('No result set {0}', set));
    if (viewed && !state.view) throw new Error(tr('This result is no longer sorted or filtered'));
    return { state, view: viewed ? state.view : undefined };
  }

  window(set: number, start: number, count: number, viewed = false): ArrayBuffer {
    const { state, view } = this.shown(set, viewed);
    return view ? state.spool.windowAt(view, start, count, this.options.maxCellChars) : state.spool.window(start, count, this.options.maxCellChars);
  }

  cell(set: number, row: number, col: number, viewed = false): Cell {
    const { state, view } = this.shown(set, viewed);
    if (!view) return state.spool.cell(row, col);
    if (row < 0 || row >= view.length) throw new Error(tr('No cell at row {0}, column {1}', row, col));
    return state.spool.cell(view[row], col);
  }

  /** Rows of a set as they are stored, not cut: what an export writes. */
  rowRange(set: number, start: number, count: number, viewed = false): Cell[][] {
    const { state, view } = this.shown(set, viewed);
    return view ? state.spool.rowsAt(view, start, count) : state.spool.range(start, count);
  }

  rowsOf(set: number): number {
    return this.sets[set]?.spool.rows ?? 0;
  }

  /** Drops what is stored (the next run replaces it). */
  release(): void {
    this.sets.length = 0;
  }
}
