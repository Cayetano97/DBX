// Messages between the MongoDB collection page (a webview in an editor tab) and the extension host. Documents travel as text the shell parser reads back
// (`ObjectId("…")`, `ISODate("…")`), and as Extended JSON where the host needs to point at one (its `_id`).
import type { Json } from './shell.ts';

/** One document as the page shows it. */
export interface DocRow {
  /** `_id` as Extended JSON, to point at this document in an operation. */
  id: Json;
  /** The `_id` as text. */
  idText: string;
  /** The document as shell text, indented. */
  text: string;
  /** The top-level fields for the table view: name, text of the value, BSON type. */
  fields: { k: string; v: string; t: string }[];
}

export interface IndexRow {
  name: string;
  /** `{ a: 1, b: -1 }` as text. */
  keys: string;
  unique: boolean;
  sparse: boolean;
  ttl?: number;
  partial: boolean;
}

export interface CollInit {
  connection: string;
  environment?: string;
  db: string;
  coll: string;
  readOnly: boolean;
  isView: boolean;
  pageSize: number;
  version: string;
}

export interface Query {
  filter: string;
  sort: string;
  projection: string;
  skip: number;
}

export type ToColl =
  | { type: 'init'; init: CollInit }
  | { type: 'page'; docs: DocRow[]; more: boolean; query: Query; ms: number }
  | { type: 'count'; count: number; estimated: boolean; query: Query }
  | { type: 'indexes'; indexes: IndexRow[] }
  | { type: 'busy'; busy: boolean }
  | { type: 'error'; message: string }
  | { type: 'notice'; message: string }
  /** The text of a new document to start the "Insert" form with. */
  | { type: 'saved'; id: Json };

export type FromColl =
  | { type: 'ready' }
  /** Read a page with this query. */
  | { type: 'query'; query: Query }
  | { type: 'refresh' }
  /** `original` is the text the page showed, `edited` what it holds now: only the fields that differ are written. */
  | { type: 'save'; id: Json; original: string; edited: string }
  | { type: 'insert'; text: string }
  | { type: 'duplicate'; text: string }
  | { type: 'delete'; id: Json; idText: string }
  | { type: 'copy'; text: string; what: string }
  | { type: 'indexes' }
  | { type: 'createIndex'; keys: string; options: string }
  | { type: 'dropIndex'; name: string }
  | { type: 'console' };
