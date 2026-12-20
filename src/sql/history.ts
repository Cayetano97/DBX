import { tr } from '../shared/translate.ts';
// What was run, kept between sessions: the text, where, how it ended and how long it took. Pure apart from the storage it
// is given (VS Code's global state in the extension, a plain object in the tests).
import type { EngineKind } from '../worker/protocol.ts';

export interface HistoryEntry {
  id: number;
  /** When it was run (Date.now()). */
  at: number;
  conn: string;
  connName: string;
  engine: EngineKind;
  sql: string;
  status: 'done' | 'failed' | 'cancelled';
  ms: number;
  /** Rows of the result sets, when there were any. */
  rows?: number;
  error?: string;
}

export interface KeyValueStorage {
  get<T>(key: string, fallback: T): T;
  update(key: string, value: unknown): PromiseLike<void>;
}

const KEY = 'dbx.sql.history';
/** A pasted dump is not a query worth keeping whole. */
export const MAX_STORED_SQL = 20_000;
/**
 * All the text kept together. VS Code writes the whole list again at every run, reads it before every window starts and sends it
 * over the wire when the extension runs on another machine: 500 entries of 100,000 characters would be 50 MB of that.
 */
export const MAX_STORED_TOTAL = 1_000_000;

/** The newest entries whose text fits `MAX_STORED_TOTAL` (the newest is always kept). */
function fit(entries: HistoryEntry[]): HistoryEntry[] {
  let total = 0;
  for (let i = 0; i < entries.length; i++) {
    total += entries[i].sql.length + (entries[i].error?.length ?? 0);
    if (total > MAX_STORED_TOTAL && i > 0) return entries.slice(0, i);
  }
  return entries;
}

export class HistoryStore {
  private readonly storage: KeyValueStorage;
  private readonly limit: () => number;
  private entries: HistoryEntry[];

  constructor(storage: KeyValueStorage, limit: () => number) {
    this.storage = storage;
    this.limit = limit;
    this.entries = storage.get<HistoryEntry[]>(KEY, []);
  }

  /** Newest first. */
  all(): readonly HistoryEntry[] {
    return this.entries;
  }

  /** Remembers a run. The same text on the same connection as the last one only updates it: a query run again and again is one line. */
  add(entry: Omit<HistoryEntry, 'id'>): Promise<void> {
    const limit = Math.max(0, Math.floor(this.limit()));
    if (limit === 0) return Promise.resolve();
    const sql = entry.sql.length > MAX_STORED_SQL ? entry.sql.slice(0, MAX_STORED_SQL) : entry.sql;
    const latest = this.entries[0];
    const next: HistoryEntry = { ...entry, sql, id: (latest?.id ?? 0) + 1 };
    const same = latest && latest.sql === sql && latest.conn === entry.conn;
    this.entries = fit([next, ...(same ? this.entries.slice(1) : this.entries)].slice(0, limit));
    return this.save();
  }

  remove(id: number): Promise<void> {
    this.entries = this.entries.filter((e) => e.id !== id);
    return this.save();
  }

  clear(): Promise<void> {
    this.entries = [];
    return this.save();
  }

  /** The limit was lowered: drop what no longer fits. */
  trim(): Promise<void> {
    const limit = Math.max(0, Math.floor(this.limit()));
    if (this.entries.length <= limit) return Promise.resolve();
    this.entries = fit(this.entries.slice(0, limit));
    return this.save();
  }

  private async save(): Promise<void> {
    await this.storage.update(KEY, this.entries);
  }
}

/** "3 min ago", "yesterday", "12 Mar": how long ago, in the fewest words. */
export function ago(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return tr('just now');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return tr('{0} min ago', minutes);
  const hours = Math.round(minutes / 60);
  if (hours < 24) return tr('{0} h ago', hours);
  const days = Math.round(hours / 24);
  if (days === 1) return tr('yesterday');
  if (days < 7) return tr('{0} days ago', days);
  return new Date(at).toLocaleDateString('en', { day: 'numeric', month: 'short', year: days > 300 ? 'numeric' : undefined });
}
