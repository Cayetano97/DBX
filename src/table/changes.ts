// The edits waiting to be saved. The host owns them (the page can be rebuilt at any time) and the page keeps a mirror,
// kept in step with small patches. Pure: no VS Code, no DOM.
import type { WriteOp, WriteValue } from '../worker/protocol.ts';

export type { WriteValue };

export const textValue = (v: string): WriteValue => ({ t: 'v', v });
export const NULL_VALUE: WriteValue = { t: 'null' };
export const DEFAULT_VALUE: WriteValue = { t: 'default' };

export function sameValue(a: WriteValue, b: WriteValue): boolean {
  return a.t === b.t && (a.t !== 'v' || a.v === (b as { v: string }).v);
}

/** What identifies an existing row: its key as it was read. */
export const rowId = (key: readonly string[]): string => JSON.stringify(key);

export interface CellChange {
  /** The value read from the database; saving checks that it is still there. */
  original: string | null;
  value: WriteValue;
}

export interface RowUpdate {
  key: string[];
  cells: Record<string, CellChange>;
}

export interface RowDelete {
  key: string[];
}

export interface RowInsert {
  /** Creation order; a new row has no key yet. */
  n: number;
  /** Columns left out take their default. */
  cells: Record<string, WriteValue>;
}

/** What is pending for one row; no `value` means nothing is. */
export type Entry =
  | { kind: 'update'; id: string; value?: RowUpdate }
  | { kind: 'delete'; id: string; value?: RowDelete }
  | { kind: 'insert'; id: string; value?: RowInsert };

/** One user action: `before` and `after` are the entries it touched, so it can be undone and redone. */
export interface Change {
  before: Entry[];
  after: Entry[];
}

export interface Ref {
  kind: Entry['kind'];
  id: string;
}

export class ChangeSet {
  private readonly updates = new Map<string, RowUpdate>();
  private readonly deletes = new Map<string, RowDelete>();
  private readonly inserts = new Map<string, RowInsert>();
  private nextInsert = 1;

  /** Rows with something pending. */
  get size(): number {
    return this.updates.size + this.deletes.size + this.inserts.size;
  }

  get empty(): boolean {
    return this.size === 0;
  }

  get insertCount(): number {
    return this.inserts.size;
  }

  getUpdate(id: string): RowUpdate | undefined {
    return this.updates.get(id);
  }

  isDeleted(id: string): boolean {
    return this.deletes.has(id);
  }

  getInsert(n: number): RowInsert | undefined {
    return this.inserts.get(String(n));
  }

  /** New rows in the order they were added. */
  insertRows(): RowInsert[] {
    return [...this.inserts.values()].sort((a, b) => a.n - b.n);
  }

  /** Whether saving changes the number of rows or a key, which stales every position the table was read by. */
  reshapes(keyColumns: readonly string[]): boolean {
    if (this.deletes.size > 0 || this.inserts.size > 0) return true;
    for (const row of this.updates.values()) if (keyColumns.some((name) => name in row.cells)) return true;
    return false;
  }

  clear(): void {
    this.updates.clear();
    this.deletes.clear();
    this.inserts.clear();
  }

  /** Every pending entry (what a rebuilt page or a backup needs). */
  all(): Entry[] {
    return [
      ...[...this.updates].map(([id, value]): Entry => ({ kind: 'update', id, value })),
      ...[...this.deletes].map(([id, value]): Entry => ({ kind: 'delete', id, value })),
      ...this.insertRows().map((value): Entry => ({ kind: 'insert', id: String(value.n), value })),
    ];
  }

  load(entries: Entry[]): void {
    this.clear();
    this.nextInsert = 1;
    this.set(entries);
  }

  /** Replaces what is pending for the rows the entries name (an entry without a value removes it). */
  set(entries: Entry[]): void {
    for (const entry of entries) {
      const map = (entry.kind === 'update' ? this.updates : entry.kind === 'delete' ? this.deletes : this.inserts) as Map<string, unknown>;
      if (entry.value === undefined) map.delete(entry.id);
      else map.set(entry.id, entry.value);
      if (entry.kind === 'insert' && entry.value) this.nextInsert = Math.max(this.nextInsert, entry.value.n + 1);
    }
  }

  /** The entries as they stand now for these rows. */
  private current(refs: Ref[]): Entry[] {
    return refs.map((ref): Entry => {
      if (ref.kind === 'update') return { kind: 'update', id: ref.id, value: this.updates.get(ref.id) };
      if (ref.kind === 'delete') return { kind: 'delete', id: ref.id, value: this.deletes.get(ref.id) };
      return { kind: 'insert', id: ref.id, value: this.inserts.get(ref.id) };
    });
  }

  // ---- planning: what an action would do, without doing it ---------------------------------------------------------

  /** Edits one cell of an existing row. Going back to the value read from the database drops the change. */
  planEdit(key: string[], column: string, original: string | null, value: WriteValue): Change | undefined {
    const id = rowId(key);
    if (this.deletes.has(id)) return undefined;
    const existing = this.updates.get(id);
    const base = existing?.cells[column]?.original ?? original;
    const cells = { ...existing?.cells };
    const unchanged = (value.t === 'v' && value.v === base) || (value.t === 'null' && base === null);
    if (unchanged) delete cells[column];
    else cells[column] = { original: base, value };
    const was = existing?.cells[column];
    if (unchanged ? was === undefined : was !== undefined && sameValue(was.value, value)) return undefined;
    const refs: Ref[] = [{ kind: 'update', id }];
    return { before: this.current(refs), after: [{ kind: 'update', id, value: Object.keys(cells).length > 0 ? { key, cells } : undefined }] };
  }

  /** Edits one cell of a row that was added and not saved yet. DEFAULT is the same as leaving the cell out. */
  planEditNew(n: number, column: string, value: WriteValue): Change | undefined {
    const row = this.inserts.get(String(n));
    if (!row) return undefined;
    const cells = { ...row.cells };
    if (value.t === 'default') delete cells[column];
    else cells[column] = value;
    const was = row.cells[column];
    if (value.t === 'default' ? was === undefined : was !== undefined && sameValue(was, value)) return undefined;
    const refs: Ref[] = [{ kind: 'insert', id: String(n) }];
    return { before: this.current(refs), after: [{ kind: 'insert', id: String(n), value: { n, cells } }] };
  }

  /** Marks existing rows for deletion; a pending update of such a row is dropped. */
  planDelete(keys: string[][]): Change | undefined {
    const fresh = keys.filter((key) => !this.deletes.has(rowId(key)));
    if (fresh.length === 0) return undefined;
    const refs: Ref[] = fresh.flatMap((key): Ref[] => [{ kind: 'update', id: rowId(key) }, { kind: 'delete', id: rowId(key) }]);
    const after = fresh.flatMap((key): Entry[] => [{ kind: 'update', id: rowId(key) }, { kind: 'delete', id: rowId(key), value: { key } }]);
    return { before: this.current(refs), after };
  }

  /** A new, empty row. */
  planAdd(): Change {
    const n = this.nextInsert;
    return { before: [{ kind: 'insert', id: String(n) }], after: [{ kind: 'insert', id: String(n), value: { n, cells: {} } }] };
  }

  /** Drops whatever is pending for these rows (a new row simply disappears). */
  planDiscard(targets: ({ key: string[] } | { n: number })[]): Change | undefined {
    const refs = targets.flatMap((target): Ref[] =>
      'n' in target
        ? [{ kind: 'insert', id: String(target.n) }]
        : [{ kind: 'update', id: rowId(target.key) }, { kind: 'delete', id: rowId(target.key) }],
    );
    const before = this.current(refs).filter((entry) => entry.value !== undefined);
    if (before.length === 0) return undefined;
    return { before, after: before.map((entry): Entry => ({ kind: entry.kind, id: entry.id }) as Entry) };
  }

  // ---- saving ------------------------------------------------------------------------------------------------------

  /** The operations to run, and which pending row each one is (to point at it when something goes wrong). */
  toOps(): { ops: WriteOp[]; refs: Ref[] } {
    const ops: WriteOp[] = [];
    const refs: Ref[] = [];
    for (const [id, row] of this.deletes) {
      ops.push({ type: 'delete', key: row.key });
      refs.push({ kind: 'delete', id });
    }
    for (const [id, row] of this.updates) {
      ops.push({ type: 'update', key: row.key, cells: Object.entries(row.cells).map(([column, cell]) => ({ column, original: cell.original, value: cell.value })) });
      refs.push({ kind: 'update', id });
    }
    for (const row of this.insertRows()) {
      ops.push({ type: 'insert', cells: Object.entries(row.cells).map(([column, value]) => ({ column, value })) });
      refs.push({ kind: 'insert', id: String(row.n) });
    }
    return { ops, refs };
  }
}
