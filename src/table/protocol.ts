// Messages between the table viewer (webview) and the extension host. Data windows travel as RowBlock ArrayBuffers.
import type { ColumnInfo, ColumnWrite, EngineKind, ErrorKind, ForeignKeyInfo, KeyKind, ObjectKind, Positioning, ViewSpec, WriteValue } from '../worker/protocol.ts';
import type { EnvironmentTag } from '../shared/environment.ts';
import type { Entry } from './changes.ts';
import type { Problem } from './validate.ts';
import type { TableState } from './viewState.ts';

/** What may be done to the rows of a table, as far as the host can tell. */
export interface EditRules {
  /** Why the rows cannot be edited at all; undefined when they can. */
  readOnlyReason?: string;
  privileges: { insert: boolean; update: boolean; delete: boolean };
  /** Aligned with the table's columns. */
  columns: ColumnWrite[];
}

/** What the viewer needs to draw a table; sent each time a session is opened. */
export interface TableInfo {
  engine: EngineKind;
  /** Connection name as the user sees it. */
  connection: string;
  /** Which kind of server it is (label, color, guards), so that editing production does not look like editing a test database. */
  tag?: EnvironmentTag;
  schema: string;
  name: string;
  objectKind: ObjectKind;
  columns: ColumnInfo[];
  keyColumns: string[];
  keyKind: KeyKind;
  estimatedRows: number | null;
  edit: EditRules;
  /** The foreign keys that have this table on either side, to follow from a row. */
  foreignKeys?: ForeignKeyInfo[];
}

export interface ViewerSettings {
  /** Longest value kept per cell in a window; longer ones are cut and read in full on demand. */
  maxCellChars: number;
}

/** Requests the viewer makes of the host, each answered by one `reply`. */
export interface ViewerCalls {
  window: { params: { start: number; count: number }; result: { buffer: ArrayBuffer; strategy: string; positioning: Positioning; queryMs: number } };
  /** Sorts and filters the rows. Answers once the first of them can be read, or says why the server does not accept it (the rows stay as they were). */
  view: { params: ViewSpec; result: { positioning: Positioning } };
  count: { params: { limit?: number }; result: { count: number; exact: boolean } };
  cell: { params: { key: string[]; column: string }; result: { value: string | null } };
}

export type ViewerCallName = keyof ViewerCalls;

export type CallMessage = { [K in ViewerCallName]: { type: 'call'; id: number; call: K } & ViewerCalls[K]['params'] }[ViewerCallName];

/** What the user did to the data: the host decides, records it (so undo, redo, backups and saving work) and answers with `changes`. */
export type EditMessage =
  | { type: 'edit'; action: 'set'; key: string[]; column: string; original: string | null; value: WriteValue }
  | { type: 'edit'; action: 'setNew'; n: number; column: string; value: WriteValue }
  | { type: 'edit'; action: 'delete'; keys: string[][] }
  | { type: 'edit'; action: 'add' }
  | { type: 'edit'; action: 'discard'; targets: ({ key: string[] } | { n: number })[] };

export type ToHost =
  | { type: 'ready' }
  /** Reload the table from the database (new session, same address). */
  | { type: 'refresh' }
  /** The session was lost or never opened: connect again and reopen. */
  | { type: 'reconnect' }
  | { type: 'copy'; text: string }
  | { type: 'log'; message: string }
  | { type: 'save' }
  | { type: 'revert' }
  | { type: 'preview' }
  /** Write the rows of the view that is on to a CSV file; `columns` are the ones that are shown, in the order they are shown. */
  | { type: 'export'; columns: string[] }
  /** The answer to `flush`: whatever was being typed has been handed over. */
  | { type: 'flushed' }
  /** What the page keeps of this table (widths, columns, how binary reads, frozen columns, the sort and filter), to be there when the table is opened again. */
  | { type: 'remember'; state: unknown }
  /** Open another table (one a foreign key of this one joins) with this condition on it. */
  | { type: 'openRelated'; schema: string; table: string; filter: string }
  | { type: 'test-result'; id: number; ok: boolean; result: unknown }
  | EditMessage
  | CallMessage;

export type ToWebview =
  /** `view` is the sort and filter the session has on; the page that was asked to restore another one says so with a `view` call. */
  | { type: 'init'; table: TableInfo; settings: ViewerSettings; view: ViewSpec; changes: Entry[]; problems: Problem[]; remembered?: TableState }
  | { type: 'failed'; message: string; kind: ErrorKind }
  | { type: 'closed'; reason: string }
  | { type: 'goto' }
  /** Open the filter box and put the cursor in it. */
  | { type: 'filter' }
  /** Show only the rows that meet this condition (the rows a foreign key led to). */
  | { type: 'applyFilter'; text: string }
  /** The person asked for an export (a command): answer with `export` and the columns that are shown. */
  | { type: 'export' }
  /** Pending entries to merge into the page's copy (an entry without a value removes it); `focus` is a row that was just added. */
  | { type: 'changes'; entries: Entry[]; focus?: number }
  | { type: 'problems'; problems: Problem[] }
  /** Everything pending was written: the data on screen is stale. */
  | { type: 'saved' }
  /** Hand over whatever is being typed in a cell (a save is about to run). */
  | { type: 'flush' }
  | { type: 'notice'; text: string; severity: 'info' | 'error' }
  | { type: 'reply'; id: number; ok: true; result: unknown }
  | { type: 'reply'; id: number; ok: false; error: string; kind: ErrorKind }
  /** Scripted checks and benchmarks (integration tests only). */
  | { type: 'test'; id: number; op: string; args?: Record<string, unknown> };
