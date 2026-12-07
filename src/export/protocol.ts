// What the export page and the host say to each other. The host owns the catalog (the page asks for the tables of a schema and the columns of
// a table when the person opens them) and runs the export; the page keeps what the person has chosen until they press Export.
import type { EngineKind, ExportJobResult, ObjectKind } from '../worker/protocol.ts';

/** What the person clicked on, which is what the page starts with chosen. */
export type ExportTarget =
  | { scope: 'database' }
  | { scope: 'schema'; schema: string; /** The Tables or the Views folder: only that kind starts chosen. */ only?: 'tables' | 'views' }
  | { scope: 'object'; schema: string; object: string }
  | { scope: 'column'; schema: string; object: string; column: string };

/** The formats the page offers: CSV in three ways (the delimiter and the byte order mark are what differs), JSON, JSON lines and SQL. */
export type PageFormat = 'csv' | 'csv-excel' | 'tsv' | 'json' | 'ndjson' | 'sql';

export interface PageInit {
  connName: string;
  engine: EngineKind;
  /** The schemas the tree lists (the connection's database for MySQL and Oracle, `main` for SQLite). */
  schemas: string[];
  target: ExportTarget;
  /** Where files are written unless the person says otherwise, and what separates the parts of a path there. */
  folder: string;
  separator: string;
  /** What the person chose last time, and what the settings say. */
  last: PageChoices;
  defaults: { header: boolean; nullText: string };
  /** What the page says the target is called, for the name of the file. */
  label: string;
}

/** The options the page remembers between exports. */
export interface PageChoices {
  format: PageFormat;
  header: boolean;
  nullText: string;
  layout: 'file' | 'folder';
  parallel: number;
}

export interface ObjectEntry {
  name: string;
  kind: ObjectKind;
  rows: number | null;
}

export interface ColumnEntry {
  name: string;
  type: string;
}

/** One table or view the person chose, and the columns of it when they chose some only. */
export interface PageItem {
  schema: string;
  name: string;
  kind: ObjectKind;
  columns?: string[];
}

export interface PageRequest {
  format: PageFormat;
  items: PageItem[];
  data: boolean;
  structure: boolean;
  layout: 'file' | 'folder';
  path: string;
  header: boolean;
  nullText: string;
  /** Rows of each table, at most; absent for all of them. */
  rowLimit?: number;
  /** Tables read at the same time (a folder only). */
  parallel?: number;
}

/** What the page shows and has chosen, as the tests ask for it: the drawn tree (not only the state behind it) and the options. */
export interface PageProbe {
  /** The tables and views drawn as chosen, `schema.name`. */
  checked: string[];
  /** The columns drawn as chosen, of the tables that are open. */
  columns: string[];
  selected: PageItem[];
  format: PageFormat;
  layout: 'file' | 'folder';
  path: string;
  data: boolean;
  structure: boolean;
}

export type HostMessage =
  | { type: 'probe' }
  | { type: 'init'; init: PageInit }
  | { type: 'objects'; schema: string; objects: ObjectEntry[]; error?: string }
  | { type: 'columns'; schema: string; table: string; columns: ColumnEntry[]; error?: string }
  /** The answer to `browse`: the path the person picked (nothing when they gave up). */
  | { type: 'picked'; path?: string }
  | { type: 'progress'; rows: number; bytes: number; done: number; total: number; current: string }
  | { type: 'done'; result: ExportJobResult }
  | { type: 'failed'; message: string };

export type PageMessage =
  | { type: 'probed'; probe: PageProbe }
  | { type: 'ready' }
  | { type: 'objects'; schema: string }
  | { type: 'columns'; schema: string; table: string }
  /** Asks where to write: a file (with a name to start from) or a folder. */
  | { type: 'browse'; layout: 'file' | 'folder'; format: PageFormat; current: string }
  | { type: 'run'; request: PageRequest }
  | { type: 'cancel' }
  | { type: 'reveal'; path: string }
  | { type: 'open'; path: string };
