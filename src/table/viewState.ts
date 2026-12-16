// What the viewer remembers of a table after its tab is closed: the sort and filter, the columns shown and their widths, how binary
// columns read, and how many columns are frozen. It is kept per table (connection, schema and name) for the most recently used ones.
// What comes back from the page is checked here: the page is ours, but what is stored should not depend on that. Pure.
import { PEEK_MAX_SAVED, PEEK_MIN } from '../shared/peekSize.ts';
import { MAX_FILTER_CHARS, MAX_SORT_COLUMNS, isPlain } from '../shared/view.ts';
import type { ViewSpec } from '../worker/protocol.ts';

export interface TableState {
  widths?: Record<string, number>;
  /** The sort and filter that were on. */
  view?: ViewSpec;
  layout?: { order?: string[]; hidden?: string[] };
  filterOpen?: boolean;
  binary?: Record<string, 'text' | 'hex'>;
  /** The first this many shown columns stay in view when the table is scrolled sideways. */
  frozen?: number;
  /** The height the value panel was dragged to, when the person changed it. */
  peekHeight?: number;
}

/** How many tables are remembered; the least recently used one is forgotten first. */
export const MAX_REMEMBERED = 80;
const MAX_NAME = 300;
const MAX_COLUMNS = 2000;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const names = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length <= MAX_NAME).slice(0, MAX_COLUMNS) : undefined;

/** What is worth keeping of a page's state, or an empty state. */
export function cleanState(raw: unknown): TableState {
  const out: TableState = {};
  if (!isObject(raw)) return out;
  if (isObject(raw.widths)) {
    const widths: Record<string, number> = {};
    for (const [name, width] of Object.entries(raw.widths).slice(0, MAX_COLUMNS)) {
      if (name.length <= MAX_NAME && typeof width === 'number' && Number.isFinite(width) && width >= 20 && width <= 5000) widths[name] = Math.round(width);
    }
    if (Object.keys(widths).length > 0) out.widths = widths;
  }
  if (isObject(raw.view) && typeof raw.view.filter === 'string' && Array.isArray(raw.view.sort)) {
    const sort = raw.view.sort
      .filter((s): s is { column: string; desc: boolean } => isObject(s) && typeof s.column === 'string' && s.column.length <= MAX_NAME && typeof s.desc === 'boolean')
      .slice(0, MAX_SORT_COLUMNS)
      .map((s) => ({ column: s.column, desc: s.desc }));
    const view: ViewSpec = { sort, filter: raw.view.filter.length <= MAX_FILTER_CHARS ? raw.view.filter : '' };
    if (!isPlain(view)) out.view = view;
  }
  if (isObject(raw.layout)) {
    const order = names(raw.layout.order);
    const hidden = names(raw.layout.hidden);
    if (order || hidden) out.layout = { ...(order ? { order } : {}), ...(hidden ? { hidden } : {}) };
  }
  if (raw.filterOpen === true) out.filterOpen = true;
  if (isObject(raw.binary)) {
    const binary: Record<string, 'text' | 'hex'> = {};
    for (const [name, mode] of Object.entries(raw.binary).slice(0, MAX_COLUMNS)) if (name.length <= MAX_NAME && (mode === 'text' || mode === 'hex')) binary[name] = mode;
    if (Object.keys(binary).length > 0) out.binary = binary;
  }
  if (typeof raw.frozen === 'number' && Number.isInteger(raw.frozen) && raw.frozen > 0 && raw.frozen <= MAX_COLUMNS) out.frozen = raw.frozen;
  if (typeof raw.peekHeight === 'number' && Number.isFinite(raw.peekHeight) && raw.peekHeight >= PEEK_MIN && raw.peekHeight <= PEEK_MAX_SAVED) {
    out.peekHeight = Math.round(raw.peekHeight);
  }
  return out;
}

export const isEmptyState = (state: TableState): boolean => Object.keys(state).length === 0;

/** The little of VS Code's Memento that is needed (so this can be tested without VS Code). */
export interface Memory {
  get<T>(key: string, fallback: T): T;
  update(key: string, value: unknown): PromiseLike<void>;
}

const KEY = 'dbx.tableStates';

/** The connection a stored key was made for, or undefined when the key is not one this code wrote. */
const connectionOfKey = (key: string): string | undefined => {
  try {
    const parts = JSON.parse(key) as unknown;
    if (!Array.isArray(parts) || parts.length !== 3 || !parts.every((part) => typeof part === 'string')) return undefined;
    return parts[0] as string;
  } catch {
    return undefined;
  }
};

export class TableStates {
  private readonly memory: Memory;
  private entries: [string, TableState][];

  constructor(memory: Memory) {
    this.memory = memory;
    const stored = memory.get<unknown>(KEY, []);
    this.entries = Array.isArray(stored)
      ? stored
          .flatMap((entry): [string, TableState][] => (Array.isArray(entry) && typeof entry[0] === 'string' ? [[entry[0], cleanState(entry[1])]] : []))
          .filter(([key]) => connectionOfKey(key) !== undefined)
          .slice(0, MAX_REMEMBERED)
      : [];
  }

  private static key(conn: string, schema: string, table: string): string {
    return JSON.stringify([conn, schema, table]);
  }

  get(conn: string, schema: string, table: string): TableState | undefined {
    const key = TableStates.key(conn, schema, table);
    return this.entries.find(([k]) => k === key)?.[1];
  }

  /** Remembers the state of a table (an empty one forgets it). The table becomes the most recently used. */
  set(conn: string, schema: string, table: string, raw: unknown): void {
    const key = TableStates.key(conn, schema, table);
    const state = cleanState(raw);
    this.entries = this.entries.filter(([k]) => k !== key);
    if (!isEmptyState(state)) this.entries.unshift([key, state]);
    this.entries.length = Math.min(this.entries.length, MAX_REMEMBERED);
    void Promise.resolve(this.memory.update(KEY, this.entries)).catch(() => {});
  }

  /** The connections that have tables remembered. */
  connections(): string[] {
    return [...new Set(this.entries.map(([k]) => connectionOfKey(k)).filter((conn): conn is string => conn !== undefined))];
  }

  /** Forgets every table of a connection (it was removed). */
  forget(conn: string): void {
    this.entries = this.entries.filter(([k]) => connectionOfKey(k) !== conn);
    void Promise.resolve(this.memory.update(KEY, this.entries)).catch(() => {});
  }
}
