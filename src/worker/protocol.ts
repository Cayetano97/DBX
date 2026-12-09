import type { DefinitionInfo, DefinitionKind, TableDef } from '../ddl/model.ts';
import type { Dialect } from '../sql/dialect.ts';

/** The engines there are drivers for: `mysql` is MySQL and MariaDB (the server says which). */
export type EngineKind = Dialect;
export type SslMode = 'disable' | 'verify' | 'no-verify';

export interface ConnectionConfig {
  engine: EngineKind;
  host: string;
  port: number;
  user: string;
  password: string;
  /** The database; for SQLite the path of the file, for Oracle the service name. */
  database: string;
  ssl?: SslMode; // postgres, mysql, oracle
  encrypt?: boolean; // sql server
  trustServerCertificate?: boolean; // sql server
  connectTimeoutMs?: number;
  /** PEM contents: the authority that signed the server's certificate, and a client certificate with its key. */
  tls?: { ca?: string; cert?: string; key?: string };
  /** The name the server's certificate is checked against, when `host` is not it (the local end of an SSH tunnel). */
  serverName?: string;
}

export interface SchemaInfo {
  name: string;
}

export type ObjectKind = 'table' | 'view' | 'matview' | 'foreign';

export interface ObjectInfo {
  name: string;
  kind: ObjectKind;
  estimatedRows: number | null;
}

/** A function, an aggregate or a procedure a schema holds (overloads are one entry each). */
export interface FunctionInfo {
  name: string;
  kind: 'function' | 'aggregate' | 'procedure';
  /** The parameters as the server writes them, e.g. `a integer, b text`. */
  args: string;
  /** What it returns; empty for a procedure. */
  returns: string;
  /** The server's id for this one (PostgreSQL oid, SQL Server object id): overloads share a name. */
  id?: string;
  /** PostgreSQL: the argument types alone (`integer, text`), which is what DROP FUNCTION asks for. */
  identity?: string;
  /** A function that triggers call: it is listed for the tree, but is of no use in a query. */
  trigger?: boolean;
}

/** A trigger, listed by the schema of the table it is on. */
export interface TriggerInfo {
  name: string;
  table: string;
  /** The server's id for it (PostgreSQL oid, SQL Server object id). */
  id: string;
  /** When it fires, in words: `BEFORE INSERT OR UPDATE`. */
  summary: string;
  enabled: boolean;
}

/** Whether a set of DDL statements was applied; when not, which statement failed and nothing was changed. */
export type ApplyDdlResult = { ok: true } | { ok: false; at: number; message: string };

/** A foreign key, seen from either of the two tables it joins. */
export interface ForeignKeyInfo {
  name: string;
  schema: string;
  table: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
}

/** Where unqualified names are looked for. */
export interface CatalogContext {
  database: string;
  /** The schemas of the search path, in order. */
  searchPath: string[];
}

/** What the viewer needs to know to align and format a column; the engines map their own types onto these. */
export type TypeKind = 'number' | 'boolean' | 'datetime' | 'text' | 'json' | 'uuid' | 'binary';

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  isKey: boolean;
  kind: TypeKind;
}

export type KeyKind = 'primary' | 'unique' | 'none';

/** What to write into a column: text the database parses into the column's type, NULL, or the column's DEFAULT. */
export type WriteValue = { t: 'v'; v: string } | { t: 'null' } | { t: 'default' };

/** One change to one row. Updates carry the values the user started from, so a concurrent change is noticed. */
export type WriteOp =
  | { type: 'update'; key: string[]; cells: { column: string; original: string | null; value: WriteValue }[] }
  | { type: 'insert'; cells: { column: string; value: WriteValue }[] }
  | { type: 'delete'; key: string[] };

export interface ColumnWrite {
  insertable: boolean;
  updatable: boolean;
  /** Has a default, is an identity or is generated: it can be left out of an INSERT. */
  hasDefault: boolean;
}

export interface WriteInfo {
  privileges: { insert: boolean; update: boolean; delete: boolean };
  /** Aligned with the table's columns. */
  columns: ColumnWrite[];
  /** Why rows of this table cannot be addressed for writing at all, when that is so (not just missing privileges). */
  blocked?: string;
}

export type ApplyResult =
  | { ok: true; affected: number }
  /** `at` is the index of the failing operation; nothing was written. */
  | { ok: false; at: number; kind: 'conflict' | 'error'; message: string };

/** Why a statement failed, as far as the server says. */
export interface QueryError {
  message: string;
  /** SQLSTATE (PostgreSQL) or error number (SQL Server). */
  code?: string;
  /** 1-based character offset into the statement (PostgreSQL). */
  position?: number;
  /** 1-based line within the batch (SQL Server). */
  line?: number;
  detail?: string;
  hint?: string;
}

/** What happens while a query runs, in order; the worker sends these as they occur. */
export type QueryEvent =
  /** The unit of the script at this index started. */
  | { kind: 'statement'; statement: number; text: string }
  /** A result set begins. */
  | { kind: 'columns'; statement: number; set: number; columns: ColumnInfo[] }
  /** Better column types for a set whose columns were announced (PostgreSQL looks up the ones it does not know). */
  | { kind: 'types'; set: number; columns: ColumnInfo[] }
  /** The set has this many rows so far. */
  | { kind: 'rows'; set: number; rows: number }
  | { kind: 'set-done'; set: number; rows: number; truncated?: 'rows' | 'bytes' }
  /** A notice, PRINT or the like. */
  | { kind: 'message'; statement: number; text: string; severity: 'info' | 'error' }
  | { kind: 'statement-done'; statement: number; ms: number; affected?: number; command?: string };

export interface RunSummary {
  status: 'done' | 'cancelled' | 'failed';
  ms: number;
  /** Which unit failed, and why. */
  error?: QueryError & { statement: number };
}

export interface RunLimits {
  /** Rows kept per result set; the query is stopped when a set reaches it. */
  maxRows: number;
  /** Approximate memory kept per result set. */
  maxBytes: number;
  /** Longest value a window carries; `queryCell` has the whole value. */
  maxCellChars: number;
}

/** What the worker sends on its own, apart from answers. */
export type QueryWorkerEvent = { event: 'query'; query: number; run: number; data: QueryEvent };
/** How far an export has got. */
export type ExportWorkerEvent = { event: 'export'; session: number; export: number; rows: number; bytes: number };
/** How far an export of tables (an `exportJob`) has got: the rows and bytes written so far, the tables finished of all of them, and the ones being read now. */
export type JobWorkerEvent = { event: 'job'; job: number; rows: number; bytes: number; done: number; total: number; current: string };
export type WorkerEvent = QueryWorkerEvent | ExportWorkerEvent | JobWorkerEvent;

/** Whether random access by position is fast: `building` means the first deep jump has to wait a few seconds. */
export type Positioning = 'ready' | 'building' | 'unavailable';

/** One column the rows are sorted by. */
export interface SortKey {
  column: string;
  desc: boolean;
}

/** How a table is looked at: the order of its rows and the condition that keeps some of them (SQL, as typed). */
export interface ViewSpec {
  sort: SortKey[];
  filter: string;
}

/** What goes into a CSV file and how it is written. */
export interface CsvOptions {
  delimiter: string;
  /** Put the column names in the first line. */
  header: boolean;
  /** What NULL is written as; empty by default, which is also what an empty string looks like. */
  nullText: string;
  /** Start the file with a byte order mark (Excel reads UTF-8 only with it). */
  bom: boolean;
  newline: '\r\n' | '\n';
}

export interface CsvExport {
  /** The file to write. */
  path: string;
  /** The columns to write, in order (the ones that are shown). */
  columns: string[];
  options: CsvOptions;
}

export interface CsvResult {
  rows: number;
  bytes: number;
  ms: number;
  /** True when the export was stopped before the last row: nothing is left on disk (a file that was there is as it was). */
  cancelled: boolean;
}

/** How the rows of a table are written: CSV and TSV share the CSV options (the delimiter says which). */
export type ExportFormat = 'csv' | 'tsv' | 'json' | 'ndjson' | 'sql';

/** One table or view to export, and the columns of it that are wanted (all of them when absent). */
export interface ExportItem {
  schema: string;
  name: string;
  kind: ObjectKind;
  columns?: string[];
}

/** What an export of tables and views asks for: what, how, and where to. */
export interface ExportJobSpec {
  format: ExportFormat;
  /** CSV and TSV only. */
  csv: CsvOptions;
  items: ExportItem[];
  /** Write the rows. */
  data: boolean;
  /** Write the statements that make the tables (SQL, with the rows when `data` is on too). */
  structure: boolean;
  /** `file`: everything in `path`. `folder`: one file for each table in the folder `path` (and the structure in files of their own). */
  layout: 'file' | 'folder';
  path: string;
  /** Rows written for each table, at most. */
  rowLimit?: number;
  /** Tables read at the same time in a folder (each on a connection of its own). */
  parallel?: number;
  /** Read the rows as values even where the server can write the CSV itself (the tests compare the two). */
  noFastPath?: boolean;
  /** This job is one part of a table (the parts are read at once on threads of their own and put together by whoever asked for them). */
  slice?: ExportSlice;
  /** A table is cut in parts for more than one reader when its key spans at least this many values (300,000 when absent). */
  sliceAbove?: number;
}

/** A part of a table, cut by the values of a whole-number column: from the first value up to (not including) the second; nothing at an end means no limit there. */
export interface ExportSlice {
  column: string;
  from: string | null;
  to: string | null;
  index: number;
  count: number;
}

export interface ExportedFile {
  path: string;
  bytes: number;
  rows: number;
}

export interface ExportJobResult {
  files: ExportedFile[];
  rows: number;
  bytes: number;
  ms: number;
  /** Stopped before the end: the file that was being written is gone, the ones that were finished stay. */
  cancelled: boolean;
  /** Tables that could not be read (a folder carries on without them). */
  errors: { table: string; message: string }[];
  /** What the person should know about what was written (views that have no rows to write, columns left out). */
  notes: string[];
}

export type ErrorKind = 'auth' | 'network' | 'timeout' | 'certificate' | 'database' | 'other';

type Empty = Record<string, never>;

export interface Calls {
  connect: { params: { conn: string; config: ConnectionConfig }; result: { serverVersion: string } };
  disconnect: { params: { conn: string }; result: Empty };
  /** Loads a driver ahead of the first connection that needs it, while the host is still reading the saved password. */
  warm: { params: { engine: EngineKind }; result: Empty };
  /** The databases of the server this connection can open: a connection is bound to one, the tree shows its schemas. */
  databases: { params: { conn: string }; result: { databases: string[] } };
  schemas: { params: { conn: string; includeSystem: boolean }; result: { schemas: SchemaInfo[] } };
  objects: { params: { conn: string; schema: string }; result: { objects: ObjectInfo[] } };
  columns: { params: { conn: string; schema: string; object: string }; result: { columns: ColumnInfo[] } };
  /** What IntelliSense needs besides the tree's catalog: the search path, the routines of a schema, the keys that join tables. */
  context: { params: { conn: string }; result: CatalogContext };
  functions: { params: { conn: string; schema: string }; result: { functions: FunctionInfo[] } };
  foreignKeys: { params: { conn: string; schema: string; object: string }; result: { keys: ForeignKeyInfo[] } };
  triggers: { params: { conn: string; schema: string }; result: { triggers: TriggerInfo[] } };
  /** Everything about a table (or materialized view) that a script or the designer needs: columns, keys, indexes. Never cached. */
  tableDefinition: { params: { conn: string; schema: string; object: string }; result: { table: TableDef } };
  /**
   * What the server gives for a view, routine or trigger; `objectId` picks one overload or trigger. Never cached. (Not called
   * `id`: the parameters are spread into the request, whose own `id` is what the answer is matched by.)
   */
  definition: { params: { conn: string; schema: string; name: string; kind: DefinitionKind; objectId?: string }; result: DefinitionInfo };
  /** Runs the statements in one transaction on a connection of their own: if one fails, none of them is applied. */
  applyDdl: { params: { conn: string; statements: string[] }; result: ApplyDdlResult };
  openTable: {
    params: { conn: string; schema: string; table: string; maxCellChars: number };
    result: {
      session: number;
      objectKind: ObjectKind;
      columns: ColumnInfo[];
      keyColumns: string[];
      keyKind: KeyKind;
      /** `null` when the engine has no estimate (never-analysed tables, views). */
      estimatedRows: number | null;
      write: WriteInfo;
    };
  };
  window: {
    params: { session: number; start: number; count: number };
    result: { start: number; buffer: ArrayBuffer; strategy: string; positioning: Positioning; queryMs: number; encodeMs: number };
  };
  /**
   * Looks at the table another way: sorted by these columns, keeping the rows that meet the condition. Answers once the first rows can
   * be read; what makes deep positions fast is built behind it (`positioning`). Fails, saying why, when the server does not accept it.
   */
  setView: { params: { session: number } & ViewSpec; result: { positioning: Positioning } };
  /** With `limit` the count stops there: `exact` is false when the table has more rows than that. */
  count: { params: { session: number; limit?: number }; result: { count: number; exact: boolean } };
  /** Full value of one cell (cells in windows are cut at `maxCellChars`). */
  cell: { params: { session: number; key: string[]; column: string }; result: { value: string | null } };
  /** Runs the operations in one transaction; the first one that fails (or finds the row changed) undoes them all. */
  apply: { params: { session: number; ops: WriteOp[] }; result: ApplyResult };
  /** The statements `apply` would run, as text with the values written in; nothing is executed. */
  previewWrite: { params: { session: number; ops: WriteOp[] }; result: { sql: string } };
  /** Writes the rows of the current view to a CSV file, reading them on a connection of its own; progress comes as `WorkerEvent`s tagged with `export`. */
  exportCsv: { params: { session: number; export: number } & CsvExport; result: CsvResult };
  /** Stops an export: it answers with what it had written, `cancelled`. */
  cancelExport: { params: { session: number; export: number }; result: Empty };
  /**
   * Writes tables and views to files, reading each on a connection of its own (no table session): a table, a schema or a whole database.
   * Progress comes as `WorkerEvent`s tagged with `job`.
   */
  exportJob: { params: { conn: string; job: number; spec: ExportJobSpec }; result: ExportJobResult };
  /** Stops an export job: it answers with what it had written, `cancelled`. */
  cancelExportJob: { params: { job: number }; result: Empty };
  closeSession: { params: { session: number }; result: Empty };
  /** A connection of its own for running SQL: its session state (SET, temp tables, transactions) lasts until it is closed. */
  openQuery: { params: { conn: string }; result: { query: number } };
  /** Runs the units one after the other and stops at the first failure; the progress comes as `WorkerEvent`s tagged with `run`. */
  runQuery: { params: { query: number; run: number; units: string[] } & RunLimits; result: RunSummary };
  /** Stops what `runQuery` is doing (it then answers `cancelled`). */
  cancelQuery: { params: { query: number }; result: Empty };
  /** A window of rows of a result set of the last run, like `window` for tables. */
  queryWindow: { params: { query: number; set: number; start: number; count: number; viewed?: boolean }; result: { start: number; buffer: ArrayBuffer } };
  /** The whole value of one cell of a result set (windows cut long ones). */
  queryCell: { params: { query: number; set: number; row: number; col: number; viewed?: boolean }; result: { value: string | null } };
  /**
   * Sorts a complete result set by these columns and keeps the rows with a text in them, without asking the server again: `rows` is how many
   * it now shows. Windows, cells and rows asked with `viewed` read through it; an empty spec puts the set back as it came.
   */
  queryView: { params: { query: number; set: number; sort: { col: number; desc: boolean }[]; find: string }; result: { rows: number } };
  /**
   * Runs units on the editor's connection without touching what its last run left to read (BEGIN, COMMIT, ROLLBACK, and a probe of whether
   * a transaction is open): `value` is the first cell of the last result set, if there was one.
   */
  queryExec: { params: { query: number; units: string[] }; result: { ok: boolean; message?: string; value: string | null; tx?: 'none' | 'open' | 'failed' } };
  /** Commit as each statement ends, or only when asked (see `QuerySession.setAutoCommit`). */
  queryMode: { params: { query: number; autoCommit: boolean }; result: Empty };
  /** Rows of a result set with their whole values (an export reads them in turns). */
  queryRows: { params: { query: number; set: number; start: number; count: number; viewed?: boolean }; result: { rows: (string | null)[][] } };
  closeQuery: { params: { query: number }; result: Empty };
}

export type CallName = keyof Calls;

export type WorkerRequest = { [K in CallName]: { id: number; type: K } & Calls[K]['params'] }[CallName];

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string; kind: ErrorKind; code?: string };

export type WorkerMessage = WorkerResponse | WorkerEvent;
