import './grid.css';
import { t } from '../i18n.ts';

export interface GridColumn {
  name: string;
  width: number;
  align?: 'left' | 'right';
  /** Display text for a raw value; the default shows it as is. */
  format?: (value: string) => string;
  /** Header tooltip. */
  title?: string;
  /** Draws the key icon in the header. */
  key?: boolean;
}

export interface CellOverlay {
  /** What to show instead of the loaded value; null is NULL. */
  text: string | null;
  kind: 'edited' | 'default';
}

/** What a row has pending, drawn over the data that was loaded for it. */
export interface RowOverlay {
  state?: 'deleted' | 'inserted';
  /** Cells that show something other than what was loaded, by column index. */
  cells?: ReadonlyMap<number, CellOverlay>;
  /** Replaces the row number in the gutter. */
  label?: string;
  /** Marks the row as having gone wrong, and says how. */
  problem?: string;
}

export interface GridOptions {
  columns: GridColumn[];
  rowCount: number;
  rowHeight?: number;
  headerHeight?: number;
  /** Accessible name of the grid. */
  label?: string;
  /** `undefined` means "not loaded yet", `null` is SQL NULL. */
  getCell(row: number, col: number): string | null | undefined;
  onViewport?(firstRow: number, lastRow: number): void;
  onActive?(row: number, col: number): void;
  /** Rows selected with Shift or by dragging; `null` when only the active cell is selected. */
  onSelection?(range: { from: number; to: number } | null): void;
  onCopy?(withHeaders: boolean): void;
  /** Pending changes to draw over a row; asked once each time the row is drawn. */
  getRow?(row: number): RowOverlay | undefined;
  /** Enter, F2 or a double-click on a cell. */
  onActivate?(row: number, col: number): void;
  /** The text typed into a cell is being accepted: return a message to keep the editor open instead. */
  onCommit?(row: number, col: number, text: string, reason: 'enter' | 'tab' | 'shift-tab' | 'blur'): string | undefined;
  /** Runs before the grid's own key handling; return true to say the key was dealt with. */
  onKeyDown?(e: KeyboardEvent): boolean;
  onColumnResized?(col: number, width: number): void;
  onAutosize?(col: number): void;
  /** A click on a column's header (not on its resize handle, and not the end of a drag). */
  onHeaderClick?(col: number, e: MouseEvent): void;
  /** A right click on a header, or the context menu key with a header's column active: where the menu should open. */
  onHeaderMenu?(col: number, at: { x: number; y: number }): void;
  /** A right click on a cell, or the context menu key (Shift+F10) on the active one. */
  onCellMenu?(row: number, col: number, at: { x: number; y: number }): void;
  /** The tooltip of a cell's link icon (a foreign key that can be followed), or undefined when it has none. */
  linkAt?(row: number, col: number): string | undefined;
  /** A click on a cell's link icon, or Ctrl/Cmd+click on a cell that has one; `at` is where it was clicked. */
  onLink?(row: number, col: number, at: { x: number; y: number }): void;
  /** A header was dragged to a new place: `col` goes to display position `to` (counted without it). */
  onColumnMoved?(col: number, to: number): void;
}

/** How a column is sorted, as its header shows it: `rank` is its place among the sort columns (shown when there are several). */
export interface SortMark {
  desc: boolean;
  rank: number;
}

// Browsers cap the height of an element (~33M px in Chromium, ~17M in Firefox); past this the scroll range is scaled.
const MAX_SCROLL_PX = 16_000_000;
const OVERSCAN_ROWS = 3;
const OVERSCAN_PX = 240;
const MAX_CELL_CHARS = 400;
const MIN_COLUMN = 40;
const MAX_COLUMN = 1200;

interface CellEl {
  el: HTMLDivElement;
  text: Text;
  /** The link icon of a foreign key cell, made when the cell first needs one. */
  link?: HTMLSpanElement;
  col: number;
  cls: string;
  /** What is said about the cell besides its text (an edit that is not saved yet), as the accessible description. */
  note: string;
}

interface RowEl {
  el: HTMLDivElement;
  gutter: HTMLDivElement;
  gutterText: Text;
  cells: CellEl[];
  /** Position in the pool; keeps the cell ids unique. */
  index: number;
  row: number; // -1 = unused, -2 = stale (forces a refill)
  gutterLabel: string;
  /** The overlay state last drawn ('deleted', 'inserted' or ''), and its problem text. */
  state: string;
  problem: string;
  /** What is said about the row besides its cells (not saved yet, or what went wrong), as the accessible description. */
  note: string;
  c0: number;
  c1: number;
  loading: boolean;
  selected: boolean;
  activeRow: boolean;
}

function div(className: string): HTMLDivElement {
  const el = document.createElement('div');
  el.className = className;
  return el;
}

let instances = 0;

export class Grid {
  readonly scroller = div('dbx-viewport');
  readonly root = div('dbx-grid');
  private readonly head = div('dbx-head');
  private readonly corner = div('dbx-corner');
  private readonly headClip = div('dbx-head-clip');
  private readonly headInner = div('dbx-head-inner');
  private readonly layer = div('dbx-layer');
  private readonly gutter = div('dbx-gutter');
  private readonly clip = div('dbx-clip');
  private readonly rowsEl = div('dbx-rows');
  private readonly spacer = div('dbx-spacer');
  private readonly resizeObserver: ResizeObserver;
  private readonly opts: GridOptions;
  private readonly rowH: number;
  private readonly headH: number;
  private readonly id = `dbx${instances++}`;
  private columns: GridColumn[];
  /** The columns that are shown, in the order they are shown: an index into `columns` for each place. Everything outside the grid says a column by its index in `columns`. */
  private order: number[] = [];
  /** The place of each column in `order`, or -1 when it is hidden. */
  private posOf: number[] = [];
  /** By place, like these: where each column starts and how wide it is. */
  private colLeft: number[] = [];
  private colWidth: number[] = [];
  private baseCls: string[] = [];
  private headerCells: HTMLDivElement[] = [];
  private sortMarks: ReadonlyMap<number, SortMark> = new Map();
  /** How many of the first columns the person asked to keep in view, and how many of them there is room for (see `refreshFrozen`). */
  private frozenWanted = 0;
  private frozenNow = 0;
  /** A drag of a header has just ended: the click that follows it is not one. */
  private justDragged = false;
  private totalWidth = 0;
  private gutterWidth = 0;
  private pool: RowEl[] = [];
  private vw = 0;
  private vh = 0;
  private topVirtual = 0;
  private maxTop = 0;
  private ratio = 1;
  private expectedScrollTop = -1;
  private sx = 0;
  private raf = 0;
  private resizePending = false;
  private renders = 0;
  private lastFirst = -1;
  private lastLast = -1;
  private active: { row: number; col: number } | null = null;
  private anchor: number | null = null;
  private dragFrom: number | null = null;
  private editor: { el: HTMLTextAreaElement; wrap: HTMLElement; row: number; col: number } | null = null;

  constructor(host: HTMLElement, opts: GridOptions) {
    this.opts = opts;
    this.columns = opts.columns;
    this.showAllColumns();
    this.rowH = opts.rowHeight ?? 24;
    this.headH = opts.headerHeight ?? 28;
    this.root.tabIndex = 0;
    // The grid is the one stop for the keyboard (it scrolls with the arrow keys, PageUp/PageDown, Home and End): a scroller that
    // holds nothing else would be a second one, because the browser makes such scrollers focusable.
    this.scroller.tabIndex = -1;
    this.scroller.setAttribute('role', 'rowgroup'); // (a grid holds rows and groups of rows: what holds the body's rows is one)
    this.root.setAttribute('role', 'grid');
    this.root.setAttribute('aria-multiselectable', 'true');
    this.root.setAttribute('aria-colcount', String(this.order.length));
    this.root.setAttribute('aria-rowcount', String(opts.rowCount + 1));
    if (opts.label) this.root.setAttribute('aria-label', opts.label);
    this.head.setAttribute('role', 'row');
    this.head.style.height = `${this.headH}px`;
    this.corner.style.height = `${this.headH}px`;
    this.corner.title = t('Row number');
    this.corner.textContent = '#';
    this.headInner.style.height = `${this.headH}px`;
    this.headClip.append(this.headInner);
    this.head.append(this.corner, this.headClip);
    this.scroller.style.top = `${this.headH}px`;
    this.clip.append(this.rowsEl);
    this.layer.append(this.gutter, this.clip);
    this.scroller.append(this.layer, this.spacer);
    this.root.append(this.head, this.scroller);
    host.append(this.root);
    this.applyGutterWidth();
    this.layoutColumns();
    this.scroller.addEventListener('scroll', this.onScroll, { passive: true });
    this.scroller.addEventListener('wheel', this.onWheel, { passive: false });
    this.layer.addEventListener('mousedown', this.onMouseDown);
    this.layer.addEventListener('click', this.onCellClick);
    this.layer.addEventListener('dblclick', this.onDoubleClick);
    this.rowsEl.addEventListener('mouseover', this.onMouseOver);
    this.layer.addEventListener('contextmenu', this.onCellContextMenu);
    this.headInner.addEventListener('pointerdown', this.onResizeStart);
    this.headInner.addEventListener('pointerdown', this.onHeaderDown);
    this.headInner.addEventListener('click', this.onHeaderClicked);
    this.headInner.addEventListener('contextmenu', this.onHeaderContextMenu);
    this.headInner.addEventListener('dblclick', this.onResizeDouble);
    this.root.addEventListener('keydown', this.onKeyDown);
    // Measured on the next frame, not inside the observer callback: changing the layout there makes the browser report
    // "ResizeObserver loop completed with undelivered notifications".
    this.resizeObserver = new ResizeObserver(() => {
      this.resizePending = true;
      this.schedule();
    });
    this.resizeObserver.observe(this.scroller);
    this.measure();
    this.schedule();
  }

  // ---- public API --------------------------------------------------------------------------------------------------

  /** Redraws the rows that were still waiting for data. */
  invalidate(): void {
    for (const row of this.pool) if (row.loading) row.row = -2;
    this.schedule();
  }

  /** Redraws every visible row (the data behind them was replaced). */
  refreshAll(): void {
    for (const row of this.pool) row.row = -2;
    this.schedule();
  }

  /** The rows are other rows: draws them again and says again, at that draw, which are on screen (even if they are the same places). */
  announceViewport(): void {
    this.lastFirst = -1;
    this.lastLast = -1;
    this.refreshAll();
  }

  setRowCount(rowCount: number): void {
    this.opts.rowCount = rowCount;
    this.root.setAttribute('aria-rowcount', String(rowCount + 1));
    if (this.editor && this.editor.row >= rowCount) this.endEdit(false);
    if (this.active && this.active.row >= rowCount) {
      this.active = rowCount > 0 ? { row: rowCount - 1, col: this.active.col } : null;
      if (this.anchor !== null) {
        this.anchor = null;
        this.opts.onSelection?.(null);
      }
    }
    this.applyGutterWidth();
    this.updateScale();
    this.setTop(this.topVirtual);
    this.refreshAll();
  }

  setColumns(columns: GridColumn[]): void {
    this.columns = columns;
    this.showAllColumns();
    this.root.setAttribute('aria-colcount', String(this.order.length));
    this.active = null;
    this.anchor = null;
    this.layoutColumns();
    this.updateScale();
    this.relayout();
  }

  /**
   * Which columns are shown and in what order: `order` has the index (in the columns the grid was given) of each column to show,
   * left to right; the ones that are not in it are hidden. Rows, selection and the active cell stay where they are.
   */
  setLayout(order: readonly number[]): void {
    const seen = new Set<number>();
    const clean = order.filter((c) => Number.isInteger(c) && c >= 0 && c < this.columns.length && !seen.has(c) && seen.add(c));
    if (clean.length === 0) return; // a grid with nothing to show is not a layout
    this.setOrder(clean);
    if (this.editor) this.endEdit(false);
    this.root.setAttribute('aria-colcount', String(this.order.length));
    if (this.active && this.posOf[this.active.col] < 0) this.active = { row: this.active.row, col: this.order[Math.min(this.order.length - 1, this.lastPos)] };
    this.layoutColumns();
    this.updateScale();
    this.relayout();
    if (this.active) this.opts.onActive?.(this.active.row, this.active.col);
  }

  /** The columns that are shown, left to right (their indexes in the columns the grid was given). */
  layout(): number[] {
    return [...this.order];
  }

  /**
   * The first `count` columns that are shown stay where they are when the grid is scrolled sideways. Fewer are kept when they would take
   * most of the width: a grid that cannot show anything but frozen columns cannot be scrolled to the others.
   */
  setFrozen(count: number): void {
    this.frozenWanted = Math.max(0, Math.floor(count) || 0);
    this.refreshFrozen(true);
  }

  /** How many columns are kept in view now. */
  frozenColumns(): number {
    return this.frozenNow;
  }

  /** Marks the headers of the columns the rows are sorted by. */
  setSortMarks(marks: ReadonlyMap<number, SortMark>): void {
    this.sortMarks = marks;
    this.applySortMarks();
  }

  setColumnWidths(widths: readonly number[]): void {
    widths.forEach((w, i) => {
      if (this.columns[i]) this.columns[i].width = clamp(w, MIN_COLUMN, MAX_COLUMN);
    });
    this.positionColumns(0);
    this.relayout();
  }

  columnWidths(): number[] {
    return this.columns.map((c) => c.width);
  }

  scrollToRow(row: number, center = false): void {
    this.setTop(center ? row * this.rowH - (this.vh - this.rowH) / 2 : row * this.rowH);
  }

  topRow(): number {
    return Math.floor(this.topVirtual / this.rowH);
  }

  visibleRange(): [number, number] {
    return [this.lastFirst, this.lastLast];
  }

  activeCell(): { row: number; col: number } | null {
    return this.active;
  }

  selectedRows(): { from: number; to: number } | null {
    if (this.anchor === null || this.active === null) return null;
    return { from: Math.min(this.anchor, this.active.row), to: Math.max(this.anchor, this.active.row) };
  }

  setActive(row: number, col: number, reveal: boolean | 'center' = true): void {
    this.moveActive(row, col, false, reveal);
  }

  /** False while a redraw is queued, or before the first one: what is on screen is not the current state yet. */
  isDrawn(): boolean {
    return this.raf === 0 && (this.opts.rowCount === 0 || this.vh === 0 || this.lastLast >= 0);
  }

  /** What `isDrawn` looks at, for tests that wait on it. */
  drawState(): { queued: boolean; rows: number; height: number; lastRow: number; renders: number } {
    return { queued: this.raf !== 0, rows: this.opts.rowCount, height: this.vh, lastRow: this.lastLast, renders: this.renders };
  }

  /** True while any row on screen is still waiting for its data. */
  hasLoadingCells(): boolean {
    return this.pool.some((row) => row.row >= this.lastFirst && row.row <= this.lastLast && row.loading);
  }

  focus(): void {
    this.root.focus({ preventScroll: true });
  }

  // ---- editing a cell ----------------------------------------------------------------------------------------------

  isEditing(): boolean {
    return this.editor !== null;
  }

  /** The text being typed, while a cell is being edited. */
  editorText(): string | undefined {
    return this.editor?.el.value;
  }

  /**
   * Opens a text editor over a cell. Enter accepts it, Shift+Enter or Alt+Enter adds a line, Tab accepts and moves on,
   * Escape drops it; so does clicking elsewhere, unless the text is refused.
   */
  beginEdit(row: number, col: number, text: string, caret: 'select' | 'end' = 'end'): void {
    this.endEdit(false);
    const el = document.createElement('textarea');
    el.className = 'dbx-editor';
    el.value = text;
    el.rows = 1;
    el.spellcheck = false;
    el.wrap = 'off';
    el.style.lineHeight = `${this.rowH - 2}px`; // text centred in a one-row editor, the same step when it grows
    el.setAttribute('aria-label', t('Edit {0}', this.columns[col]?.name ?? t('cell')));
    el.addEventListener('keydown', this.onEditorKey);
    el.addEventListener('blur', this.onEditorBlur);
    el.addEventListener('input', this.onEditorInput);
    // A grid holds rows and cells and nothing else: the editor goes in a row of one cell, which is the one being edited.
    const wrap = div('dbx-editing');
    wrap.setAttribute('role', 'row');
    wrap.setAttribute('aria-rowindex', String(row + 2));
    const cell = div('');
    cell.setAttribute('role', 'gridcell');
    cell.setAttribute('aria-colindex', String(col + 1));
    cell.append(el);
    wrap.append(cell);
    this.editor = { el, wrap, row, col };
    this.rowsEl.append(wrap);
    this.reveal(row, col, false);
    this.positionEditor();
    el.focus({ preventScroll: true });
    if (caret === 'select') el.select();
    else el.setSelectionRange(text.length, text.length);
    this.fitEditor();
    this.schedule();
  }

  /** Accepts what is typed, as if Enter had been pressed (a save is about to run). */
  commitEdit(): void {
    this.finish('blur');
  }

  /** Closes the editor without accepting anything. */
  endEdit(refocus = true): void {
    const editor = this.editor;
    if (!editor) return;
    this.editor = null; // first: removing the focused textarea can raise `blur`, and that must find nothing to commit
    editor.wrap.remove();
    if (refocus) this.focus();
  }

  private finish(reason: 'enter' | 'tab' | 'shift-tab' | 'blur'): void {
    const editor = this.editor;
    if (!editor) return;
    const problem = this.opts.onCommit?.(editor.row, editor.col, editor.el.value, reason);
    if (problem !== undefined && reason !== 'blur') {
      editor.el.setAttribute('aria-invalid', 'true');
      editor.el.title = problem;
      return;
    }
    this.endEdit(reason !== 'blur');
    if (reason === 'tab' || reason === 'shift-tab') this.moveActive(editor.row, this.step(editor.col, reason === 'tab' ? 1 : -1), false, true);
  }

  private onEditorKey = (e: KeyboardEvent): void => {
    const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
    // The keys the editor handles stay with it: once it has closed itself, the grid (an ancestor, which would see the very
    // same event) must not take Enter for "start editing" and reopen it.
    if (e.key === 'Enter' && plain) {
      e.preventDefault();
      e.stopPropagation();
      this.finish('enter');
    } else if (e.key === 'Enter' && (e.altKey || e.shiftKey)) {
      e.preventDefault();
      e.stopPropagation();
      const el = this.editor!.el;
      el.setRangeText('\n', el.selectionStart, el.selectionEnd, 'end');
      this.onEditorInput();
    } else if (e.key === 'Tab' && !e.altKey && !e.ctrlKey) {
      e.preventDefault();
      e.stopPropagation();
      this.finish(e.shiftKey ? 'shift-tab' : 'tab');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.endEdit(true);
    } else if ((e.ctrlKey || e.metaKey) && 'zyacvx'.includes(e.key.toLowerCase()) && e.key.length === 1) {
      // Text editing stays in the editor: VS Code would run its own undo, redo and clipboard commands on the document.
      e.stopPropagation();
    }
  };

  private onEditorBlur = (e: FocusEvent): void => {
    if (this.editor && e.target === this.editor.el) this.finish('blur');
  };

  private onEditorInput = (): void => {
    const el = this.editor?.el;
    if (!el) return;
    el.removeAttribute('aria-invalid');
    el.title = '';
    this.fitEditor();
  };

  // Grows with the text (a few lines at most), so a value with line breaks can be seen while it is edited.
  private fitEditor(): void {
    const el = this.editor?.el;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(this.rowH, Math.min(el.scrollHeight + 2, this.rowH * 8))}px`;
  }

  /**
   * Keeps the editor over its cell. A cell that is out of view parks it off screen instead of hiding it: a hidden element
   * loses focus, and losing focus accepts what was typed (a row that has just been added is not drawn until the next frame).
   */
  private positionEditor(): void {
    const editor = this.editor;
    if (!editor) return;
    const first = Math.floor(this.topVirtual / this.rowH);
    const y = (editor.row - first) * this.rowH - (this.topVirtual - first * this.rowH);
    const place = this.posOf[editor.col];
    const inView = y > -this.rowH && y < this.vh && place >= 0;
    editor.el.style.width = `${Math.max(this.colWidth[place] ?? 0, 140)}px`;
    const x = (this.colLeft[place] ?? 0) + (place < this.frozenNow ? this.sx : 0);
    editor.el.style.transform = inView ? `translate3d(${x}px,${y}px,0)` : 'translate3d(-100000px,-100000px,0)';
  }

  destroy(): void {
    this.endEdit(false);
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    window.removeEventListener('mousemove', this.onDrag);
    window.removeEventListener('mouseup', this.onDragEnd);
    this.root.remove();
  }

  // ---- layout ------------------------------------------------------------------------------------------------------

  private applyGutterWidth(): void {
    const width = Math.max(44, String(Math.max(1, this.opts.rowCount)).length * 8 + 26);
    if (width === this.gutterWidth) return;
    this.gutterWidth = width;
    this.corner.style.width = `${width}px`;
    this.headClip.style.left = `${width}px`;
    this.gutter.style.width = `${width}px`;
    this.clip.style.left = `${width}px`;
    this.spacer.style.width = `${width + this.totalWidth}px`;
  }

  /** Every column shown, in the order they were given. */
  private showAllColumns(): void {
    this.setOrder(this.columns.map((_, i) => i));
  }

  private lastPos = 0;

  private setOrder(order: number[]): void {
    // (where the active column was, to land on a neighbour if it is the one that goes)
    this.lastPos = this.active ? Math.max(0, this.posOf[this.active.col] ?? 0) : 0;
    this.order = order;
    this.posOf = this.columns.map(() => -1);
    order.forEach((c, p) => (this.posOf[c] = p));
  }

  private layoutColumns(): void {
    this.headInner.textContent = '';
    this.headerCells = [];
    this.baseCls = this.columns.map((c) => (c.align === 'right' ? 'dbx-cell dbx-r' : 'dbx-cell'));
    this.order.forEach((c, p) => {
      const column = this.columns[c];
      const cell = div(`${column.align === 'right' ? 'dbx-hcell dbx-r' : 'dbx-hcell'}${this.frozenClass(p)}`);
      cell.setAttribute('role', 'columnheader');
      cell.setAttribute('aria-colindex', String(p + 1));
      cell.dataset.col = String(c);
      cell.title = column.title ?? column.name;
      if (column.key) {
        const icon = document.createElement('span');
        icon.className = 'codicon codicon-key dbx-key';
        cell.append(icon);
      }
      const name = document.createElement('span');
      name.className = 'dbx-hname';
      name.textContent = column.name;
      const handle = div('dbx-resize');
      handle.dataset.col = String(c);
      cell.append(name, handle);
      this.headInner.append(cell);
      this.headerCells.push(cell);
    });
    this.positionColumns(0);
    this.applySortMarks();
  }

  /** Draws (or removes) the arrow and the order number in the headers of the columns the rows are sorted by. */
  private applySortMarks(): void {
    const several = this.sortMarks.size > 1;
    this.order.forEach((c, p) => {
      const cell = this.headerCells[p];
      if (!cell) return;
      cell.querySelector('.dbx-sortmark')?.remove();
      const mark = this.sortMarks.get(c);
      cell.classList.toggle('dbx-sorted', mark !== undefined);
      if (!mark) {
        cell.setAttribute('aria-sort', 'none');
        return;
      }
      cell.setAttribute('aria-sort', mark.desc ? 'descending' : 'ascending');
      const holder = document.createElement('span');
      holder.className = 'dbx-sortmark';
      const arrow = document.createElement('span');
      arrow.className = `codicon codicon-arrow-${mark.desc ? 'down' : 'up'}`;
      arrow.setAttribute('aria-hidden', 'true');
      holder.append(arrow);
      if (several) holder.append(String(mark.rank));
      cell.querySelector('.dbx-hname')?.after(holder);
    });
  }

  private positionColumns(from: number): void {
    let x = from === 0 ? 0 : this.colLeft[from - 1] + this.colWidth[from - 1];
    for (let p = from; p < this.order.length; p++) {
      const width = this.columns[this.order[p]].width;
      this.colLeft[p] = x;
      this.colWidth[p] = width;
      const cell = this.headerCells[p];
      cell.style.left = `${x}px`;
      cell.style.width = `${width}px`;
      x += width;
    }
    this.colLeft.length = this.order.length;
    this.colWidth.length = this.order.length;
    this.totalWidth = x;
    this.headInner.style.width = `${x}px`;
    this.rowsEl.style.width = `${x}px`;
    this.spacer.style.width = `${this.gutterWidth + x}px`;
    this.refreshFrozen(false);
  }

  private frozenClass(place: number): string {
    return place < this.frozenNow ? (place === this.frozenNow - 1 ? ' dbx-frozen dbx-frozen-edge' : ' dbx-frozen') : '';
  }

  /** How wide the frozen columns are. */
  private frozenWidth(): number {
    return this.frozenNow > 0 ? this.colLeft[this.frozenNow - 1] + this.colWidth[this.frozenNow - 1] : 0;
  }

  /** Works out how many of the wanted columns fit (at most 60% of the width, and never all of them) and draws again if that changed. */
  private refreshFrozen(force: boolean): void {
    const room = (this.vw - this.gutterWidth) * 0.6;
    let count = 0;
    let width = 0;
    for (let p = 0; p < Math.min(this.frozenWanted, this.order.length - 1); p++) {
      width += this.colWidth[p] ?? 0;
      if (this.vw > 0 && width > room) break;
      count = p + 1;
    }
    if (count === this.frozenNow && !force) return;
    this.frozenNow = count;
    if (this.headerCells.length === 0) return;
    this.layoutColumns();
    this.relayout();
  }

  private measure(): void {
    const box = this.layer.getBoundingClientRect();
    this.vw = Math.floor(box.width);
    this.vh = Math.floor(box.height);
    this.updateScale();
    this.refreshFrozen(false);
  }

  private updateScale(): void {
    const virtualHeight = this.opts.rowCount * this.rowH;
    this.maxTop = Math.max(0, virtualHeight - this.vh);
    const range = Math.min(this.maxTop, MAX_SCROLL_PX);
    this.ratio = range > 0 ? this.maxTop / range : 1;
    this.spacer.style.height = `${range}px`;
    this.topVirtual = Math.min(this.topVirtual, this.maxTop);
  }

  private schedule(): void {
    if (!this.raf) this.raf = requestAnimationFrame(this.render);
  }

  private setTop(top: number): void {
    this.topVirtual = Math.max(0, Math.min(this.maxTop, top));
    this.scroller.scrollTop = this.topVirtual / this.ratio;
    this.expectedScrollTop = this.scroller.scrollTop;
    this.schedule();
  }

  // ---- drawing -----------------------------------------------------------------------------------------------------

  private render = (): void => {
    this.raf = 0;
    this.renders++;
    if (this.resizePending) {
      this.resizePending = false;
      this.measure();
    }
    const { rowH, vh } = this;
    const rowCount = this.opts.rowCount;
    if (rowCount === 0 || vh === 0) {
      for (const row of this.pool) this.hide(row);
      return;
    }
    const first = Math.floor(this.topVirtual / rowH);
    const offY = this.topVirtual - first * rowH;
    const lastVisible = Math.min(rowCount - 1, first + Math.ceil((vh + offY) / rowH) - 1);
    const start = Math.max(0, first - OVERSCAN_ROWS);
    const end = Math.min(rowCount - 1, lastVisible + OVERSCAN_ROWS);
    this.ensurePool(end - start + 1);
    const size = this.pool.length;
    const [c0, c1] = this.colRange();
    const range = this.selectedRows();
    const activeRow = this.active?.row ?? -1;
    for (let r = start; r <= end; r++) {
      const row = this.pool[r % size];
      if (row.row !== r || row.c0 !== c0 || row.c1 !== c1) this.fillRow(row, r, c0, c1);
      const y = `translate3d(0,${(r - first) * rowH - offY}px,0)`;
      row.el.style.transform = y;
      row.gutter.style.transform = y;
      const selected = range !== null && r >= range.from && r <= range.to;
      if (selected !== row.selected) {
        row.selected = selected;
        row.el.classList.toggle('dbx-sel', selected);
        row.el.setAttribute('aria-selected', String(selected));
        row.gutter.classList.toggle('dbx-sel', selected);
      }
      const isActive = r === activeRow;
      if (isActive !== row.activeRow) {
        row.activeRow = isActive;
        row.gutter.classList.toggle('dbx-active-row', isActive);
      }
    }
    for (const row of this.pool) {
      if (row.row !== -1 && (row.row < start || row.row > end)) this.hide(row);
    }
    const shift = `translate3d(${-this.sx}px,0,0)`;
    this.rowsEl.style.transform = shift;
    this.headInner.style.transform = shift;
    this.holdFrozen();
    this.positionEditor();
    this.pointToActiveCell();
    if (first !== this.lastFirst || lastVisible !== this.lastLast) {
      this.lastFirst = first;
      this.lastLast = lastVisible;
      this.opts.onViewport?.(first, lastVisible);
    }
  };

  /** The frozen columns are moved with the scroll, so that they stay where they are on the screen (everything else moves under them). */
  private holdFrozen(): void {
    const n = this.frozenNow;
    this.heldFrozen = n;
    if (n === 0) return; // (the cells were drawn again without it when the frozen columns changed)
    const to = `translate3d(${this.sx}px,0,0)`;
    for (let p = 0; p < Math.min(n, this.headerCells.length); p++) this.headerCells[p].style.transform = to;
    for (const row of this.pool) {
      if (row.row === -1) continue;
      for (let k = 0; k < Math.min(n, row.cells.length); k++) if (row.cells[k].col !== -1) row.cells[k].el.style.transform = to;
    }
  }

  private heldFrozen = 0;

  private pointToActiveCell(): void {
    const active = this.active;
    const row = active ? this.pool.find((p) => p.row === active.row) : undefined;
    const place = active ? this.posOf[active.col] : -1;
    const cell = row && active && place >= row.c0 && place <= row.c1 ? row.cells[place - row.c0] : undefined;
    if (cell && cell.col === active?.col) this.root.setAttribute('aria-activedescendant', cell.el.id);
    else this.root.removeAttribute('aria-activedescendant');
  }

  private hide(row: RowEl): void {
    if (row.row === -1) return;
    row.el.style.display = 'none';
    row.gutter.style.display = 'none';
    row.row = -1;
    // a row that is not shown waits for nothing: with `loading` left on, a table that has no rows (a filter that keeps none) was
    // "loading" for ever, because a hidden row is at -1 and the viewport that is told again is -1 too
    row.loading = false;
  }

  private ensurePool(n: number): void {
    if (this.pool.length >= n) return;
    while (this.pool.length < n) {
      const el = div('dbx-row');
      el.style.height = `${this.rowH}px`;
      el.setAttribute('role', 'row');
      el.setAttribute('aria-selected', 'false');
      const gutter = div('dbx-grow');
      gutter.style.height = `${this.rowH}px`;
      gutter.setAttribute('aria-hidden', 'true');
      const gutterText = document.createTextNode('');
      gutter.append(gutterText);
      this.rowsEl.append(el);
      this.gutter.append(gutter);
      this.pool.push({ el, gutter, gutterText, cells: [], index: this.pool.length, row: -1, gutterLabel: '', state: '', problem: '', note: '', c0: -1, c1: -1, loading: false, selected: false, activeRow: false });
    }
    for (const row of this.pool) this.hide(row);
  }

  private colRange(): [number, number] {
    const n = this.colLeft.length;
    if (n === 0) return [0, -1];
    const lo = this.sx - OVERSCAN_PX;
    const hi = this.sx + (this.vw - this.gutterWidth) + OVERSCAN_PX;
    let a = 0;
    let b = n - 1;
    while (a < b) {
      const m = (a + b) >> 1;
      if (this.colLeft[m] + this.colWidth[m] > lo) b = m;
      else a = m + 1;
    }
    // the frozen columns are always drawn, and the cells of a row are the columns from the first one drawn to the last
    const c0 = this.frozenNow > 0 ? 0 : a;
    b = n - 1;
    while (a < b) {
      const m = (a + b + 1) >> 1;
      if (this.colLeft[m] < hi) a = m;
      else b = m - 1;
    }
    return [c0, Math.max(a, this.frozenNow - 1)];
  }

  /**
   * The columns in view moved by `delta` places and the row is the same: the cells that are still in view keep the column they
   * show, and the ones that went out on one side are moved to the other, where the columns that come in take them. In the
   * page the cells stay in the order of the columns (what a screen reader and the tests read).
   */
  private shiftCells(row: RowEl, delta: number): void {
    const cells = row.cells;
    if (delta === 0 || Math.abs(delta) >= cells.length) return;
    if (delta > 0) {
      for (const cell of cells.splice(0, delta)) {
        row.el.append(cell.el);
        cells.push(cell);
      }
    } else {
      const moved = cells.splice(cells.length + delta, -delta);
      row.el.prepend(...moved.map((cell) => cell.el));
      cells.unshift(...moved);
    }
  }

  private fillRow(row: RowEl, r: number, c0: number, c1: number): void {
    // Only the columns in view changed (the grid was scrolled sideways): whatever changes what a row shows marks it (`row = -2`),
    // so this is the same row with the same data, and only the cells of the columns that came in have to be written. Writing
    // them all, as a row that changed needs, was every cell on screen for each column that crossed the edge.
    const columnsOnly = row.row === r;
    const overlay = this.opts.getRow?.(r);
    if (columnsOnly) this.shiftCells(row, c0 - row.c0);
    else this.fillRowHead(row, r, overlay);
    row.c0 = c0;
    row.c1 = c1;
    const n = c1 - c0 + 1;
    while (row.cells.length < n) {
      const el = div('dbx-cell');
      el.id = `${this.id}-${row.index}-${row.cells.length}`;
      el.setAttribute('role', 'gridcell');
      const text = document.createTextNode('');
      el.append(text);
      row.el.append(el);
      row.cells.push({ el, text, col: -1, cls: 'dbx-cell', note: '' });
    }
    const active = this.active;
    let loading = false;
    for (let k = 0; k < row.cells.length; k++) {
      const cell = row.cells[k];
      if (k >= n) {
        if (cell.col !== -1) {
          cell.el.style.display = 'none';
          cell.col = -1;
        }
        continue;
      }
      const place = c0 + k;
      const c = this.order[place];
      if (columnsOnly && cell.col === c) continue; // it shows that column of this row already
      if (cell.col !== c) {
        if (cell.col === -1) cell.el.style.display = '';
        cell.el.style.left = `${this.colLeft[place]}px`;
        cell.el.style.width = `${this.colWidth[place]}px`;
        cell.el.style.transform = place < this.frozenNow ? `translate3d(${this.sx}px,0,0)` : '';
        cell.el.setAttribute('aria-colindex', String(place + 1));
        cell.col = c;
      }
      const edited = overlay?.cells?.get(c);
      const value = edited ? edited.text : this.opts.getCell(r, c);
      const linkTitle = this.opts.linkAt?.(r, c);
      let cls = this.baseCls[c];
      let text = '';
      if (edited) cls += edited.kind === 'default' ? ' dbx-edited dbx-default' : ' dbx-edited';
      if (value === undefined) {
        cls += ' dbx-loading';
        loading = true;
      } else if (value === null) {
        cls += ' dbx-null';
        text = 'NULL';
      } else {
        const shown = this.columns[c].format && edited?.kind !== 'default' ? this.columns[c].format!(value) : value;
        text = shown.length > MAX_CELL_CHARS ? `${shown.slice(0, MAX_CELL_CHARS)}…` : shown;
      }
      if (linkTitle) {
        cls += ' dbx-link-cell';
        let link = cell.link;
        if (!link) {
          link = document.createElement('span');
          link.className = 'codicon codicon-link-external dbx-cell-link';
          link.setAttribute('aria-hidden', 'true');
          cell.el.append(link);
          cell.link = link;
        }
        if (link.title !== linkTitle) link.title = linkTitle;
        link.hidden = false;
      } else if (cell.link) {
        cell.link.hidden = true;
      }
      if (place < this.frozenNow) cls += place === this.frozenNow - 1 ? ' dbx-frozen dbx-frozen-edge' : ' dbx-frozen';
      if (active !== null && active.row === r && active.col === c) cls += ' dbx-active';
      if (cell.cls !== cls) {
        cell.el.className = cls;
        cell.cls = cls;
      }
      const cellNote = [edited ? (edited.kind === 'default' ? t('Set to its default, not saved yet') : t('Edited, not saved yet')) : '', linkTitle ?? ''].filter(Boolean).join('. ');
      if (cell.note !== cellNote) {
        if (cellNote) cell.el.setAttribute('aria-description', cellNote);
        else cell.el.removeAttribute('aria-description');
        cell.note = cellNote;
      }
      if (cell.text.data !== text) cell.text.data = text;
    }
    // (the cells that were left alone are of the same row: if they were loading, the row still is)
    row.loading = columnsOnly ? row.loading || loading : loading;
  }

  /** What a row shows apart from its cells: its number, and what is pending on it. */
  private fillRowHead(row: RowEl, r: number, overlay: RowOverlay | undefined): void {
    row.row = r;
    row.el.style.display = '';
    row.gutter.style.display = '';
    row.el.setAttribute('aria-rowindex', String(r + 2));
    const label = overlay?.label ?? String(r + 1);
    if (row.gutterLabel !== label) {
      row.gutterText.data = label;
      row.gutterLabel = label;
    }
    const state = overlay?.state ?? '';
    if (row.state !== state) {
      for (const el of [row.el, row.gutter]) {
        el.classList.toggle('dbx-deleted', state === 'deleted');
        el.classList.toggle('dbx-inserted', state === 'inserted');
      }
      row.state = state;
    }
    const problem = overlay?.problem ?? '';
    if (row.problem !== problem) {
      for (const el of [row.el, row.gutter]) el.classList.toggle('dbx-problem', problem !== '');
      row.gutter.title = problem;
      row.problem = problem;
    }
    // what the colours and the strike-through say to the eye, said to a screen reader too
    const pending = state === 'deleted' ? t('Marked for deletion, not saved yet') : state === 'inserted' ? t('New row, not saved yet') : '';
    const note = problem !== '' && pending !== '' ? `${pending}. ${problem}` : problem || pending;
    if (row.note !== note) {
      if (note) row.el.setAttribute('aria-description', note);
      else row.el.removeAttribute('aria-description');
      row.note = note;
    }
  }

  // ---- input -------------------------------------------------------------------------------------------------------

  private onScroll = (): void => {
    const top = this.scroller.scrollTop;
    if (Math.abs(top - this.expectedScrollTop) > 0.5) this.topVirtual = Math.min(this.maxTop, top * this.ratio);
    this.sx = this.scroller.scrollLeft;
    this.schedule();
  };

  // Past the browser's element-height cap the native wheel would jump by `ratio` rows per pixel; drive it ourselves.
  private onWheel = (e: WheelEvent): void => {
    if (this.ratio <= 1 || e.ctrlKey) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? this.rowH : e.deltaMode === 2 ? this.vh : 1;
    if (e.deltaY) this.setTop(this.topVirtual + e.deltaY * unit);
    if (e.deltaX) this.scroller.scrollLeft += e.deltaX * unit;
  };

  private rowAt(clientY: number): number {
    const rect = this.layer.getBoundingClientRect();
    return Math.max(0, Math.min(this.opts.rowCount - 1, Math.floor((this.topVirtual + clientY - rect.top) / this.rowH)));
  }

  /** The column under a horizontal position of the window. */
  private colAt(clientX: number): number {
    const rect = this.layer.getBoundingClientRect();
    const seen = clientX - rect.left - this.gutterWidth;
    // what is over the frozen columns is where they are drawn, not where the scroll would take them
    const x = seen < this.frozenWidth() ? seen : seen + this.sx;
    let a = 0;
    let b = this.colLeft.length - 1;
    while (a < b) {
      const m = (a + b + 1) >> 1;
      if (this.colLeft[m] <= x) a = m;
      else b = m - 1;
    }
    return this.order[Math.max(0, a)] ?? 0;
  }

  /** The column `by` places to the right (to the left when negative) of a column, as they are shown. */
  private step(col: number, by: number): number {
    const place = Math.max(0, this.posOf[col] ?? 0);
    return this.order[Math.max(0, Math.min(this.order.length - 1, place + by))] ?? col;
  }

  private onMouseDown = (e: MouseEvent): void => {
    if (e.button !== 0 || this.opts.rowCount === 0 || this.columns.length === 0) return;
    // A click inside the editor is the editor's; anywhere else accepts what was typed first.
    if (this.editor) {
      if (e.target === this.editor.el) return;
      this.finish('blur');
    }
    const row = this.rowAt(e.clientY);
    const inGutter = e.clientX - this.layer.getBoundingClientRect().left < this.gutterWidth;
    const col = inGutter ? (this.active?.col ?? 0) : this.colAt(e.clientX);
    if (e.shiftKey && this.active) {
      this.moveActive(row, col, true, false);
    } else {
      this.moveActive(row, col, false, false);
      if (inGutter) {
        this.anchor = row;
        this.opts.onSelection?.({ from: row, to: row });
      }
    }
    this.dragFrom = row;
    window.addEventListener('mousemove', this.onDrag);
    window.addEventListener('mouseup', this.onDragEnd);
    this.focus();
    e.preventDefault();
  };

  private onDrag = (e: MouseEvent): void => {
    if (this.dragFrom === null || !this.active) return;
    const row = this.rowAt(e.clientY);
    if (row === this.active.row) return;
    if (this.anchor === null) this.anchor = this.dragFrom;
    this.moveActive(row, this.active.col, true, false);
  };

  private onDragEnd = (): void => {
    this.dragFrom = null;
    window.removeEventListener('mousemove', this.onDrag);
    window.removeEventListener('mouseup', this.onDragEnd);
  };

  // Title tooltips only for the cells whose text is cut off (or that can be followed), and only when the pointer gets there.
  private onMouseOver = (e: MouseEvent): void => {
    const el = (e.target as HTMLElement).closest<HTMLDivElement>('.dbx-cell');
    if (!el) return;
    const link = el.querySelector<HTMLElement>('.dbx-cell-link');
    el.title = el.scrollWidth > el.clientWidth ? (el.textContent ?? '') : link && !link.hidden ? (link.title ?? '') : '';
  };

  /** A click on the link icon of a foreign key cell, or Ctrl/Cmd+click on such a cell, follows the key. */
  private onCellClick = (e: MouseEvent): void => {
    if (!this.opts.onLink || !this.opts.linkAt || e.button !== 0 || this.opts.rowCount === 0 || this.columns.length === 0) return;
    if (e.clientX - this.layer.getBoundingClientRect().left < this.gutterWidth) return;
    const target = e.target as HTMLElement;
    const icon = target.closest('.dbx-cell-link') !== null;
    if (!icon && !e.ctrlKey && !e.metaKey) return;
    const row = this.rowAt(e.clientY);
    const col = this.colAt(e.clientX);
    if (this.opts.linkAt(row, col) === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    this.opts.onLink(row, col, { x: e.clientX, y: e.clientY });
  };

  private onKeyDown = (e: KeyboardEvent): void => {
    if (this.editor && e.target === this.editor.el) return; // the editor has its own keys
    if (this.opts.onKeyDown?.(e)) return;
    const cols = this.columns.length;
    const rows = this.opts.rowCount;
    if (cols === 0 || rows === 0) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      this.opts.onCopy?.(e.shiftKey);
      return;
    }
    if (e.key === 'Escape') {
      if (this.anchor !== null) this.clearSelection();
      return;
    }
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      if (this.active && this.opts.onCellMenu) {
        e.preventDefault();
        this.opts.onCellMenu(this.active.row, this.active.col, this.cellPoint(this.active.row, this.active.col));
      }
      return;
    }
    if (e.key === 'Enter' || e.key === 'F2') {
      if (this.active) {
        e.preventDefault();
        this.opts.onActivate?.(this.active.row, this.active.col);
      }
      return;
    }
    const page = Math.max(1, Math.floor(this.vh / this.rowH) - 1);
    let { row, col } = this.active ?? { row: this.topRow(), col: 0 };
    switch (e.key) {
      case 'ArrowDown': row++; break;
      case 'ArrowUp': row--; break;
      case 'ArrowRight': col = this.step(col, 1); break;
      case 'ArrowLeft': col = this.step(col, -1); break;
      case 'PageDown': row += page; break;
      case 'PageUp': row -= page; break;
      case 'Home': col = this.order[0]; if (e.ctrlKey) row = 0; break;
      case 'End': col = this.order[this.order.length - 1]; if (e.ctrlKey) row = rows - 1; break;
      default: return;
    }
    e.preventDefault();
    // The first key press only lands on the top-left cell in view; it does not also move.
    if (this.active === null) {
      row = this.topRow();
      col = 0;
    }
    this.moveActive(row, col, e.shiftKey, true);
  };

  private onDoubleClick = (e: MouseEvent): void => {
    if (e.clientX - this.layer.getBoundingClientRect().left < this.gutterWidth) return;
    if ((e.target as HTMLElement).closest('.dbx-cell-link')) return;
    if (this.opts.rowCount === 0 || this.columns.length === 0) return;
    this.opts.onActivate?.(this.rowAt(e.clientY), this.colAt(e.clientX));
  };

  private clearSelection(): void {
    this.anchor = null;
    this.opts.onSelection?.(null);
    this.schedule();
  }

  private moveActive(row: number, col: number, extend: boolean, reveal: boolean | 'center'): void {
    const prev = this.active;
    const r = Math.max(0, Math.min(this.opts.rowCount - 1, row));
    const inRange = Math.max(0, Math.min(this.columns.length - 1, col));
    const c = this.posOf[inRange] >= 0 ? inRange : (this.order[0] ?? 0); // (a hidden column cannot be where the cursor is)
    if (extend) this.anchor ??= prev?.row ?? r;
    else if (this.anchor !== null) {
      this.anchor = null;
      this.opts.onSelection?.(null);
    }
    this.active = { row: r, col: c };
    for (const p of this.pool) if (p.row === r || (prev !== null && p.row === prev.row)) p.row = -2;
    if (reveal) this.reveal(r, c, reveal === 'center');
    this.opts.onActive?.(r, c);
    if (extend) this.opts.onSelection?.(this.selectedRows());
    this.schedule();
  }

  /** Scrolls the cell into view (to the middle of the screen when `center`). */
  private reveal(r: number, c: number, center: boolean): void {
    const top = r * this.rowH;
    if (center) this.setTop(top - (this.vh - this.rowH) / 2);
    else if (top < this.topVirtual) this.setTop(top);
    else if (top + this.rowH > this.topVirtual + this.vh) this.setTop(top + this.rowH - this.vh);
    const visible = this.vw - this.gutterWidth;
    const place = this.posOf[c];
    if (place < 0) return;
    if (place < this.frozenNow) return; // always in view
    const left = this.colLeft[place];
    const right = left + this.colWidth[place];
    const covered = this.frozenWidth();
    if (left < this.sx + covered) this.scroller.scrollLeft = Math.max(0, left - covered);
    else if (right > this.sx + visible) this.scroller.scrollLeft = right - visible;
  }

  // ---- column resizing ---------------------------------------------------------------------------------------------

  private onResizeStart = (e: PointerEvent): void => {
    const handle = (e.target as HTMLElement).closest<HTMLElement>('.dbx-resize');
    if (!handle || e.button !== 0) return;
    const col = Number(handle.dataset.col);
    const startX = e.clientX;
    const startWidth = this.columns[col].width;
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dbx-resizing');
    const move = (ev: PointerEvent) => this.resizeColumn(col, startWidth + ev.clientX - startX);
    const up = () => {
      handle.releasePointerCapture(e.pointerId);
      handle.classList.remove('dbx-resizing');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      this.opts.onColumnResized?.(col, this.columns[col].width);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    e.preventDefault();
  };

  private onResizeDouble = (e: MouseEvent): void => {
    const handle = (e.target as HTMLElement).closest<HTMLElement>('.dbx-resize');
    if (handle) this.opts.onAutosize?.(Number(handle.dataset.col));
  };

  // ---- headers: click, menu and moving a column -------------------------------------------------------------------

  private headerColumn(e: Event): number | undefined {
    const cell = (e.target as HTMLElement).closest<HTMLElement>('.dbx-hcell');
    return cell && !(e.target as HTMLElement).closest('.dbx-resize') ? Number(cell.dataset.col) : undefined;
  }

  private onHeaderClicked = (e: MouseEvent): void => {
    if (this.justDragged) return;
    const col = this.headerColumn(e);
    if (col !== undefined) this.opts.onHeaderClick?.(col, e);
  };

  private onHeaderContextMenu = (e: MouseEvent): void => {
    const col = this.headerColumn(e);
    if (col === undefined || !this.opts.onHeaderMenu) return;
    e.preventDefault();
    this.opts.onHeaderMenu(col, { x: e.clientX, y: e.clientY });
  };

  private onCellContextMenu = (e: MouseEvent): void => {
    if (!this.opts.onCellMenu || this.opts.rowCount === 0 || this.columns.length === 0) return;
    e.preventDefault();
    if (e.clientX - this.layer.getBoundingClientRect().left < this.gutterWidth) return;
    const row = this.rowAt(e.clientY);
    const col = this.colAt(e.clientX);
    // The cell that is clicked is the one the menu is about (unless it is inside the rows that are selected).
    const range = this.selectedRows();
    if (!range || row < range.from || row > range.to || this.active?.col !== col) this.moveActive(row, col, false, false);
    this.opts.onCellMenu(row, col, { x: e.clientX, y: e.clientY });
  };

  /** Where a cell is on the window, for a menu that is opened from the keyboard. */
  private cellPoint(row: number, col: number): { x: number; y: number } {
    const rect = this.layer.getBoundingClientRect();
    const place = Math.max(0, this.posOf[col]);
    const x = rect.left + this.gutterWidth + (this.colLeft[place] ?? 0) - (place < this.frozenNow ? 0 : this.sx) + 12;
    const y = rect.top + (row * this.rowH - this.topVirtual) + this.rowH;
    return { x: Math.max(rect.left + this.gutterWidth, Math.min(rect.right - 24, x)), y: Math.max(rect.top, Math.min(rect.bottom - 8, y)) };
  }

  /** A header held down and moved sideways is a column being moved: a mark shows where it would land. */
  private onHeaderDown = (e: PointerEvent): void => {
    if (e.button !== 0 || !this.opts.onColumnMoved) return;
    const col = this.headerColumn(e);
    if (col === undefined) return;
    const startX = e.clientX;
    let dropAt = -1;
    let dragging = false;
    const mark = div('dbx-dropmark');
    const cell = this.headerCells[this.posOf[col]];
    const clipLeft = (): number => this.headClip.getBoundingClientRect().left;
    const move = (ev: PointerEvent): void => {
      if (!dragging) {
        if (Math.abs(ev.clientX - startX) < 5) return;
        dragging = true;
        cell.classList.add('dbx-moving');
        this.headInner.append(mark);
      }
      // the boundary between two columns that is nearest to the pointer
      const x = ev.clientX - clipLeft() + this.sx;
      let best = 0;
      let distance = Infinity;
      for (let p = 0; p <= this.order.length; p++) {
        const edge = p < this.order.length ? this.colLeft[p] : this.totalWidth;
        if (Math.abs(edge - x) < distance) {
          distance = Math.abs(edge - x);
          best = p;
        }
      }
      dropAt = best;
      mark.style.left = `${best < this.order.length ? this.colLeft[best] : this.totalWidth}px`;
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      mark.remove();
      cell.classList.remove('dbx-moving');
      if (!dragging) return;
      // the click that ends the drag is not a click on the header
      this.justDragged = true;
      window.setTimeout(() => (this.justDragged = false), 0);
      const from = this.posOf[col];
      const to = dropAt > from ? dropAt - 1 : dropAt;
      if (dropAt >= 0 && to !== from) this.opts.onColumnMoved?.(col, to);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  private resizeColumn(col: number, width: number): void {
    this.columns[col].width = clamp(width, MIN_COLUMN, MAX_COLUMN);
    if (this.posOf[col] >= 0) this.positionColumns(this.posOf[col]);
    this.relayout();
  }

  // Cells keep their left/width until told otherwise: once the columns moved, every cell has to be placed again.
  private relayout(): void {
    for (const row of this.pool) {
      for (const cell of row.cells) if (cell.col >= 0) cell.col = -2;
      if (row.row !== -1) row.row = -2;
    }
    this.schedule();
  }
}

const clamp = (n: number, min: number, max: number): number => Math.max(min, Math.min(max, n));
