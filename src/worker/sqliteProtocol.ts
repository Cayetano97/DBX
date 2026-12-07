// What a SQLite handle (sqliteHandle.ts) and the thread that runs it (sqliteWorker.ts) say to each other. Types only.
import type { Cell } from '../shared/codec.ts';

/** What can be bound to a `?`: text, numbers (whole ones are bound as integers), bytes and NULL. */
export type Param = string | number | bigint | Uint8Array | null;

/** A value as the driver reads it (integers as BigInt so that none loses digits). */
export type RawValue = string | number | bigint | Uint8Array | null;

export interface OpenParams {
  /** What `DatabaseSync` is given: a path or a `file:` URI. */
  location: string;
  readOnly: boolean;
  busyMs: number;
}

export interface StreamColumn {
  name: string;
  /** The type the column was declared with, when the result column is a column of a table (null for an expression). */
  declared: string | null;
}

export type Request =
  | ({ id: number; op: 'open' } & OpenParams)
  /** Every row, as text (or, with `raw`, as the driver reads them: what a key is bound back from). */
  | { id: number; op: 'rows'; sql: string; params: Param[]; raw: boolean }
  /** A statement that is run for its effect. */
  | { id: number; op: 'run'; sql: string; params: Param[] }
  /** One statement of a script: its columns, then its rows in batches, or its effect when it has no columns. */
  | { id: number; op: 'stream'; sql: string; params: Param[]; batchRows: number }
  | { id: number; op: 'close' };

/** Messages that are not requests: a batch was taken (the next may be sent), or the running request should stop. */
export type Control = { type: 'ack' } | { type: 'cancel' };

export interface WorkerError {
  message: string;
  code?: string;
  errcode?: number;
  errstr?: string;
}

export type Reply = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: WorkerError };

/** Progress of a `stream` request, before its reply. */
export type StreamEvent =
  | { id: number; event: 'columns'; columns: StreamColumn[] }
  /** `classes` (with the first batch only): the storage class of the first value of each column that has one. */
  | { id: number; event: 'rows'; rows: Cell[][]; classes?: (string | null)[] };

export type FromWorker = Reply | StreamEvent;

export interface StreamResult {
  /** The statement had result columns (it was read as a result set). */
  columns: boolean;
  rows: number;
  /** Rows changed, for a statement without columns. */
  changes: number;
  /** Stopped before the last row because it was asked to. */
  cancelled: boolean;
}
