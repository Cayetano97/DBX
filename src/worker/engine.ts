import { tr } from '../shared/translate.ts';
import type { DefinitionInfo, DefinitionKind, TableDef } from '../ddl/model.ts';
import type { Cell } from '../shared/codec.ts';
import type { ApplyDdlResult, ApplyResult, CatalogContext, ColumnInfo, CsvExport, CsvResult, ForeignKeyInfo, FunctionInfo, KeyKind, ObjectInfo, ObjectKind, Positioning, RunSummary, SchemaInfo, TriggerInfo, ViewSpec, WriteInfo, WriteOp } from './protocol.ts';
import type { RowSource } from './csv.ts';
import type { QueryRecorder } from './results.ts';

// Rows hop to the webview as raw strings (or null); typing and formatting happen at the edges.

/** One key value is stored every this many rows; a window is then a short scan from the nearest one. */
export const CHECKPOINT_STEP = 10_000;
/** Up to here a plain OFFSET is quick enough; deeper positions wait for the checkpoints instead of scanning. */
export const OFFSET_LIMIT = 50_000;
export const MAX_WINDOW = 2_000;
/** Keys with more columns than this are not used for positioning. */
export const MAX_KEY_COLUMNS = 4;
/**
 * The viewer counts the rows of a table right after it opens when the estimate is missing or small, and that count runs on the session's
 * side connection, which is opened by the first use. Opening it now (while the first window is on its way) takes the connect out of that wait.
 */
export function warmSide(estimate: number | null, side: () => Promise<unknown>): void {
  if (estimate === null || estimate < 100_000) side().catch(() => {});
}

/** How long a save waits for a lock held by someone else before giving up (the tests shorten it). */
export const writeLimits = { lockTimeoutSeconds: 10 };

export interface WindowResult {
  rows: Cell[][];
  /** How the window was found: by the key's checkpoints, by skipping rows, from the top of a view that is kept, or from the order a view wrote down. */
  strategy: 'checkpoint' | 'offset' | 'head' | 'view';
  positioning: Positioning;
  queryMs: number;
}

export interface TableSession {
  readonly objectKind: ObjectKind;
  readonly columns: ColumnInfo[];
  readonly keyColumns: string[];
  readonly keyKind: KeyKind;
  readonly estimatedRows: number | null;
  readonly write: WriteInfo;
  /** Looks at the table another way (see view.ts): sorted, with some rows kept. An empty view is the table as it is. Fails, saying why, when the server does not accept it. */
  setView(spec: ViewSpec): Promise<Positioning>;
  window(start: number, count: number): Promise<WindowResult>;
  count(limit?: number): Promise<{ count: number; exact: boolean }>;
  /** Writes the rows of the current view to a CSV file, reading them on a connection of its own; stops (with what it had written) when the signal says so. */
  exportCsv(job: CsvExport, onProgress: (rows: number, bytes: number) => void, signal: AbortSignal): Promise<CsvResult>;
  cell(key: string[], column: string): Promise<Cell>;
  /** Runs the operations in one transaction; the first failure (or row found changed) undoes them all. */
  apply(ops: WriteOp[]): Promise<ApplyResult>;
  /** The statements `apply` would run, as text. Throws when an operation cannot be turned into one. */
  preview(ops: WriteOp[]): string;
  close(): Promise<void>;
}

/** A connection of its own that runs SQL for an editor: what it SETs, and the transaction it is in, last until it closes. */
export interface QuerySession {
  /**
   * Runs the units one after the other (a statement each for PostgreSQL, a batch each for SQL Server) and stops at the
   * first failure. The recorder keeps the rows and reports the progress; nothing here throws for a failed statement.
   */
  run(units: string[], recorder: QueryRecorder): Promise<RunSummary>;
  /**
   * Whether each statement is committed as it ends. Only an engine whose driver does not do that by itself has it (Oracle, whose
   * statements are otherwise left in a transaction that is lost when the editor closes); the others are in auto-commit unless a
   * transaction was begun.
   */
  setAutoCommit?(on: boolean): void;
  /** What the connection is in, for an engine that tells (PostgreSQL does after every statement); the others are asked with a query. */
  transactionState?(): 'none' | 'open' | 'failed';
  /** Stops what `run` is doing; it then ends as cancelled. Harmless when nothing is running. */
  cancel(): Promise<void>;
  close(): Promise<void>;
}

/** The columns of `base` that are wanted (all when none are named), in the order the table has them; one that is named and is not there is an error. */
export function pickColumns<T extends { name: string }>(base: readonly T[], wanted: readonly string[] | undefined, table: string): T[] {
  if (base.length === 0) throw new Error(tr('{0} has no columns, or does not exist.', table));
  if (!wanted || wanted.length === 0) return [...base];
  const names = new Set(wanted);
  for (const name of names) if (!base.some((c) => c.name === name)) throw new Error(tr('{0} has no column named {1}', table, name));
  return base.filter((c) => names.has(c.name));
}

/** The rows of a table or view, read for a file on a connection of its own: in batches, as the file takes them, until `close`. */
export interface TableRows extends RowSource {
  /** The columns that are read, in the order the rows have them. */
  columns: ColumnInfo[];
}

/** What the server wrote when it was asked for CSV itself: pieces of the file, with `\n` ending the lines (the writer ends them as the file wants). */
export interface CsvPieces {
  /** The columns that are written, in order. */
  columns: ColumnInfo[];
  pieces(): AsyncIterable<Buffer>;
  close(): Promise<void>;
}

export interface DbConnection {
  readonly serverVersion: string;
  /** The databases the user can open on this server, the user's own first. */
  databases(): Promise<string[]>;
  schemas(includeSystem: boolean): Promise<SchemaInfo[]>;
  objects(schema: string): Promise<ObjectInfo[]>;
  columns(schema: string, object: string): Promise<ColumnInfo[]>;
  context(): Promise<CatalogContext>;
  functions(schema: string): Promise<FunctionInfo[]>;
  foreignKeys(schema: string, object: string): Promise<ForeignKeyInfo[]>;
  triggers(schema: string): Promise<TriggerInfo[]>;
  tableDefinition(schema: string, object: string): Promise<TableDef>;
  definition(schema: string, name: string, kind: DefinitionKind, id?: string): Promise<DefinitionInfo>;
  /** Runs the statements in one transaction on a connection of its own; the first failure undoes them all. */
  applyDdl(statements: string[]): Promise<ApplyDdlResult>;
  openTable(schema: string, table: string, maxCellChars: number): Promise<TableSession>;
  /**
   * Starts reading a table or view whole, with no session (no key to position by, no view to set up: the cost of a table is its rows).
   * `columns` are the ones wanted (all when absent), kept in the order the table has them. The signal stops the server's statement.
   */
  openRows(schema: string, object: string, columns: string[] | undefined, signal: AbortSignal, where?: string): Promise<TableRows>;
  /** The lowest and the highest value of a column, as text (nothing when there is none): where a table is cut in ranges for more than one reader. */
  range?(schema: string, object: string, column: string): Promise<{ min: string; max: string } | undefined>;
  /**
   * A faster way to a CSV or TSV file, for the engines whose server can write CSV itself (PostgreSQL's COPY): the rows are never read as
   * values in JavaScript. The text is what `csvField` would write, with `\n` ending the lines. Resolves with nothing when these options
   * cannot be had that way (the caller then reads the rows); `limit` stops at that many rows.
   */
  openCsv?(schema: string, object: string, columns: string[] | undefined, options: { delimiter: string; nullText: string }, limit: number | undefined, signal: AbortSignal, where?: string): Promise<CsvPieces | undefined>;
  openQuery(): Promise<QuerySession>;
  close(): Promise<void>;
}

/**
 * The two connections of a table session (window reads and positioning), opened at the same time. When one fails the other is
 * closed, so no connection is left behind. Call it first in `openTable`: connecting takes as long as the catalog queries, so the two overlap.
 */
export function openPair<T>(open: () => Promise<T>, close: (item: T) => Promise<unknown>): Promise<[T, T]> {
  return Promise.allSettled([open(), open()]).then(async (results) => {
    const [a, b] = results;
    if (a.status === 'fulfilled' && b.status === 'fulfilled') return [a.value, b.value];
    await Promise.all(results.map((r) => (r.status === 'fulfilled' ? Promise.resolve(close(r.value)).catch(() => {}) : undefined)));
    throw (results.find((r): r is PromiseRejectedResult => r.status === 'rejected') as PromiseRejectedResult).reason;
  });
}
