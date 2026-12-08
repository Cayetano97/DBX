// Editing in the page: what may be edited, what a row looks like with its pending changes drawn over it, and what typing,
// Delete and the toolbar turn into. The host owns the changes: everything here is a request to it, answered with `changes`.
import type { CellOverlay, Grid, RowOverlay } from '../grid/grid.ts';
import { t } from '../i18n.ts';
import { ChangeSet, NULL_VALUE, rowId, textValue, type Entry, type WriteValue } from '../../table/changes.ts';
import type { TableInfo, ToHost } from '../../table/protocol.ts';
import { emptyMeansNull, validateValue, type ColumnRules, type Problem } from '../../table/validate.ts';
import { isTruncated, type ColumnView } from './format.ts';
import type { WindowStore } from './store.ts';

/** Most rows one Delete may mark, so a stray Shift+End cannot take the whole table. */
export const MAX_DELETE_ROWS = 5000;

export interface EditContext {
  table(): TableInfo | undefined;
  views(): readonly ColumnView[];
  grid(): Grid | undefined;
  store(): WindowStore | undefined;
  /** Rows the table has; new rows come after them. */
  realRows(): number;
  countIsExact(): boolean;
  countRows(): Promise<void>;
  cap(): number;
  post(message: ToHost): void;
  notice(text: string, severity: 'info' | 'error'): void;
  /** What is pending changed: redraw, recount, refresh the toolbar. */
  changed(): void;
}

const TRUE = /^(t|true|yes|y|on|1)$/i;
const DEFAULT_CELL: CellOverlay = { text: 'DEFAULT', kind: 'default' };

function overlayOf(value: WriteValue): CellOverlay {
  if (value.t === 'default') return DEFAULT_CELL;
  return { text: value.t === 'null' ? null : value.v, kind: 'edited' };
}

export class Edits {
  readonly changes = new ChangeSet();
  private problems = new Map<string, string>();
  private columnIndex = new Map<string, number>();
  private readonly ctx: EditContext;

  constructor(ctx: EditContext) {
    this.ctx = ctx;
  }

  /** A table was opened (or reopened): start from what the host says is pending. */
  reset(table: TableInfo, entries: Entry[], problems: Problem[]): void {
    this.columnIndex = new Map(table.columns.map((c, i) => [c.name, i]));
    this.changes.load(entries);
    this.problems = new Map(problems.map((p) => [`${p.ref.kind}:${p.ref.id}`, p.message]));
  }

  get editable(): boolean {
    const table = this.ctx.table();
    return table !== undefined && table.edit.readOnlyReason === undefined;
  }

  get pending(): number {
    return this.changes.size;
  }

  get privileges(): { insert: boolean; update: boolean; delete: boolean } {
    return this.ctx.table()?.edit.privileges ?? { insert: false, update: false, delete: false };
  }

  private rules(col: number): ColumnRules {
    const table = this.ctx.table()!;
    const column = table.columns[col];
    const write = table.edit.columns[col];
    return { name: column.name, type: column.type, kind: column.kind, nullable: column.nullable, insertable: write.insertable, updatable: write.updatable, hasDefault: write.hasDefault, isKey: column.isKey };
  }

  /** The key of a loaded row, or undefined when it is not loaded or a key value was cut off. */
  keyOf(row: number): string[] | undefined {
    const table = this.ctx.table();
    const store = this.ctx.store();
    if (!table || !store) return undefined;
    const key: string[] = [];
    for (const name of table.keyColumns) {
      const index = this.columnIndex.get(name);
      const value = index === undefined ? undefined : store.getCell(row, index);
      if (typeof value !== 'string' || isTruncated(value, this.ctx.cap())) return undefined;
      key.push(value);
    }
    return key;
  }

  // ---- what the grid draws ----------------------------------------------------------------------------------------

  rowOverlay(row: number): RowOverlay | undefined {
    if (this.changes.empty && this.problems.size === 0) return undefined;
    const real = this.ctx.realRows();
    if (row >= real) {
      const insert = this.changes.insertRows()[row - real];
      return insert ? { state: 'inserted', label: '+', cells: this.newRowCells(insert.cells), problem: this.problems.get(`insert:${insert.n}`) } : undefined;
    }
    const key = this.keyOf(row);
    if (!key) return undefined;
    const id = rowId(key);
    if (this.changes.isDeleted(id)) return { state: 'deleted', problem: this.problems.get(`delete:${id}`) };
    const update = this.changes.getUpdate(id);
    const problem = this.problems.get(`update:${id}`);
    if (!update && !problem) return undefined;
    const cells = new Map<number, CellOverlay>();
    for (const [name, change] of Object.entries(update?.cells ?? {})) {
      const col = this.columnIndex.get(name);
      if (col !== undefined) cells.set(col, overlayOf(change.value));
    }
    return { cells, problem };
  }

  // A new row shows every column: what was typed, DEFAULT where the database fills it in, NULL where nothing was said.
  private newRowCells(given: Record<string, WriteValue>): Map<number, CellOverlay> {
    const table = this.ctx.table()!;
    const cells = new Map<number, CellOverlay>();
    table.columns.forEach((column, i) => {
      const value = given[column.name];
      if (value) cells.set(i, overlayOf(value));
      else cells.set(i, table.edit.columns[i].hasDefault ? DEFAULT_CELL : { text: null, kind: 'edited' });
    });
    return cells;
  }

  /** What a cell shows: the pending value if there is one, else what was loaded. */
  displayRaw(row: number, col: number): string | null | undefined {
    const edited = this.rowOverlay(row)?.cells?.get(col);
    return edited ? edited.text : this.ctx.store()?.getCell(row, col);
  }

  // ---- editing ----------------------------------------------------------------------------------------------------

  /** The text to start an edit from, or undefined when the cell cannot be edited. */
  editText(row: number, col: number): string | undefined {
    const table = this.ctx.table();
    const store = this.ctx.store();
    if (!table || !store || !this.editable) return undefined;
    const write = table.edit.columns[col];
    const name = table.columns[col].name;
    const real = this.ctx.realRows();
    if (row >= real) {
      const insert = this.changes.insertRows()[row - real];
      if (!insert || !write.insertable || !this.privileges.insert) return undefined;
      const given = insert.cells[name];
      return given?.t === 'v' ? given.v : '';
    }
    if (!write.updatable || !this.privileges.update) return undefined;
    const key = this.keyOf(row);
    if (!key || this.changes.isDeleted(rowId(key))) return undefined;
    const pending = this.changes.getUpdate(rowId(key))?.cells[name]?.value;
    if (pending) return pending.t === 'v' ? pending.v : '';
    const raw = store.getCell(row, col);
    if (raw === undefined || (raw !== null && isTruncated(raw, this.ctx.cap()))) return undefined;
    if (raw === null) return '';
    const view = this.ctx.views()[col];
    return view.kind === 'boolean' ? view.format(raw) : raw;
  }

  /** Typed text accepted: returns what is wrong with it, or undefined once the host has been asked to record it. */
  commitText(row: number, col: number, text: string): string | undefined {
    const view = this.ctx.views()[col];
    return this.set(row, col, text === '' && emptyMeansNull(view.kind) ? NULL_VALUE : textValue(text));
  }

  set(row: number, col: number, value: WriteValue): string | undefined {
    const table = this.ctx.table();
    if (!table || !this.editable) return table?.edit.readOnlyReason ?? 'The table is not open.';
    if (this.editText(row, col) === undefined) return `"${table.columns[col].name}" cannot be edited here.`;
    const rules = this.rules(col);
    const problem = validateValue(table.engine, rules, value);
    if (problem) return problem;
    const real = this.ctx.realRows();
    if (row >= real) {
      const insert = this.changes.insertRows()[row - real];
      if (!insert) return 'That row no longer exists.';
      this.ctx.post({ type: 'edit', action: 'setNew', n: insert.n, column: rules.name, value });
      return undefined;
    }
    const key = this.keyOf(row);
    const original = this.ctx.store()?.getCell(row, col);
    if (!key || original === undefined) return 'That row is not loaded yet.';
    let sent = value;
    // `true` typed over `t` is the value that is already there: it must not count as a change.
    if (value.t === 'v' && original !== null && rules.kind === 'boolean' && TRUE.test(value.v.trim()) === TRUE.test(original)) sent = textValue(original);
    this.ctx.post({ type: 'edit', action: 'set', key, column: rules.name, original, value: sent });
    return undefined;
  }

  /** Reports a refusal in the status line; returns whether there was one. */
  private report(problem: string | undefined): boolean {
    if (problem) this.ctx.notice(problem, 'error');
    return problem !== undefined;
  }

  setNull(): void {
    const active = this.ctx.grid()?.activeCell();
    if (active) this.report(this.set(active.row, active.col, NULL_VALUE));
  }

  setDefault(): void {
    const active = this.ctx.grid()?.activeCell();
    if (active) this.report(this.set(active.row, active.col, { t: 'default' }));
  }

  paste(text: string): boolean {
    const active = this.ctx.grid()?.activeCell();
    if (!active || this.editText(active.row, active.col) === undefined) return false;
    this.report(this.commitText(active.row, active.col, text));
    return true;
  }

  /** Rows the toolbar and Delete act on: the selection, or the row of the active cell. */
  private targetRows(): { from: number; to: number } | undefined {
    const grid = this.ctx.grid();
    const active = grid?.activeCell();
    return grid?.selectedRows() ?? (active ? { from: active.row, to: active.row } : undefined);
  }

  hasTarget(): boolean {
    return this.targetRows() !== undefined;
  }

  /** Marks the selected rows for deletion (new rows are simply dropped). */
  async deleteRows(): Promise<void> {
    const store = this.ctx.store();
    const range = this.targetRows();
    if (!store || !range) return;
    const real = this.ctx.realRows();
    const last = Math.min(range.to, range.from + MAX_DELETE_ROWS - 1);
    const release = Math.min(last, real - 1) >= range.from ? await store.ensure(range.from, Math.min(last, real - 1)) : undefined;
    const keys: string[][] = [];
    const fresh: { n: number }[] = [];
    const inserts = this.changes.insertRows();
    try {
      for (let r = range.from; r <= last; r++) {
        if (r >= real) {
          const insert = inserts[r - real];
          if (insert) fresh.push({ n: insert.n });
        } else {
          const key = this.keyOf(r);
          if (key) keys.push(key);
        }
      }
    } finally {
      release?.();
    }
    if (fresh.length > 0) this.ctx.post({ type: 'edit', action: 'discard', targets: fresh });
    if (keys.length > 0) this.ctx.post({ type: 'edit', action: 'delete', keys });
    if (last < range.to) this.ctx.notice(t('Marked the first {0} rows; delete the rest in another pass.', MAX_DELETE_ROWS.toLocaleString('en')), 'info');
  }

  /** Adds an empty row after the last one (which needs the exact count). */
  async addRow(): Promise<void> {
    if (!this.ctx.countIsExact()) await this.ctx.countRows();
    if (!this.ctx.countIsExact()) return this.ctx.notice('The rows could not be counted, so a new row cannot be placed after them.', 'error');
    this.ctx.post({ type: 'edit', action: 'add' });
  }

  // ---- what the host says ------------------------------------------------------------------------------------------

  apply(entries: Entry[], focus?: number): void {
    this.changes.set(entries);
    this.ctx.changed();
    if (focus !== undefined) this.focusNew(focus);
  }

  setProblems(problems: Problem[]): void {
    this.problems = new Map(problems.map((p) => [`${p.ref.kind}:${p.ref.id}`, p.message]));
    this.ctx.changed();
  }

  /** Everything pending was written. */
  clear(): void {
    this.changes.clear();
    this.problems.clear();
  }

  // A row that was just added: go to it and start on its first cell the user can fill in.
  private focusNew(n: number): void {
    const grid = this.ctx.grid();
    const table = this.ctx.table();
    if (!grid || !table) return;
    const index = this.changes.insertRows().findIndex((r) => r.n === n);
    // the first column that is shown and can be filled in (a column that is hidden cannot hold the cursor)
    const col = grid.layout().find((i) => table.edit.columns[i].insertable && !(table.columns[i].isKey && table.edit.columns[i].hasDefault));
    if (index < 0 || col === undefined) return;
    const row = this.ctx.realRows() + index;
    grid.setActive(row, col, 'center');
    grid.beginEdit(row, col, this.editText(row, col) ?? '', 'select');
  }

  // ---- keys the grid does not know ---------------------------------------------------------------------------------

  /** Delete clears a cell (or deletes the selected rows); typing starts an edit that replaces the value. */
  handleKey(e: KeyboardEvent): boolean {
    const grid = this.ctx.grid();
    const active = grid?.activeCell();
    if (!grid || !active || !this.editable || e.ctrlKey || e.metaKey) return false;
    if (e.key === 'Delete') {
      e.preventDefault();
      if (grid.selectedRows()) void this.deleteRows();
      else this.report(this.set(active.row, active.col, NULL_VALUE));
      return true;
    }
    const editable = this.editText(active.row, active.col) !== undefined;
    if (e.key === 'Backspace' && editable) {
      e.preventDefault();
      grid.beginEdit(active.row, active.col, '', 'end');
      return true;
    }
    if (e.key.length === 1 && !e.altKey && editable) {
      e.preventDefault();
      grid.beginEdit(active.row, active.col, e.key, 'end');
      return true;
    }
    return false;
  }
}
