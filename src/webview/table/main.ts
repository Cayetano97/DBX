// The table viewer page: a toolbar, the grid fed by windows from the host, a value panel and a status line.
import './table.css';
import { followTheme } from '../theme.ts';
import { checkFilter, isPlain, isSortable, NO_VIEW, sameView } from '../../shared/view.ts';
import type { ErrorKind, ForeignKeyInfo, ObjectKind, SortKey, ViewSpec } from '../../worker/protocol.ts';
import type { CallMessage, TableInfo, ToHost, ToWebview, ViewerCallName, ViewerCalls, ViewerSettings } from '../../table/protocol.ts';
import type { Entry } from '../../table/changes.ts';
import type { Problem } from '../../table/validate.ts';
import { describe, el, environmentBadge, fmt, icon, makeMeasure, tool } from '../dom.ts';
import { t } from '../i18n.ts';
import { Grid, type GridColumn } from '../grid/grid.ts';
import { ColumnsPanel } from './columnsPanel.ts';
import { MAX_COPY_ROWS, parseRowNumber, toTsv } from './copy.ts';
import { RowCounter, type CountRequest } from './counter.ts';
import { Edits } from './edits.ts';
import { andFilter, cellCondition } from './filter.ts';
import { FilterBar } from './filterBar.ts';
import { outgoingKeys, outgoingLinks, relatedLinks, type Link, type LinkInput } from './links.ts';
import { autosizeWidths, columnView, isTruncated, shownAsText, type BinaryMode, type ColumnView } from './format.ts';
import { peekContent } from '../peek.ts';
import { PeekResizer } from '../peekResize.ts';
import { hideColumn, moveColumn, resolveLayout, sameLayout, shownIndexes, shownNames, showAll, type ColumnLayout, type SavedLayout } from './layout.ts';
import { ContextMenu, type MenuItem } from './menu.ts';
import { clickSort, removeSort, sortBy, sortMarks, sortSummary } from './sort.ts';
import { WINDOW_ROWS, WindowStore, type WindowReply } from './store.ts';
import { runTest, type TestSurface } from './testHooks.ts';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };

const vscode = acquireVsCodeApi();
followTheme();
const post = (message: ToHost): void => vscode.postMessage(message);

const ROW_HEIGHT = 22;
const HEADER_HEIGHT = 26;
const SAVE_DELAY_MS = 250;
const BUSY_AFTER_MS = 400;
const PEEK_DELAY_MS = 120;
const MESSAGE_MS = 4000;
const AUTOSIZE_ROWS = 100;

const KIND_LABEL: Record<ObjectKind, string> = { table: '', view: 'VIEW', matview: 'MATERIALIZED VIEW', foreign: 'FOREIGN TABLE' };

class HostError extends Error {
  readonly kind: ErrorKind;

  constructor(message: string, kind: ErrorKind) {
    super(message);
    this.name = 'HostError';
    this.kind = kind;
  }
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** What survives the page being thrown away and rebuilt (the editor was hidden, or VS Code reloaded). */
interface Saved {
  widths?: Record<string, number>;
  top?: number;
  active?: { row: number; col: number } | null;
  /** The sort and filter that were on, and the columns that were shown, by name. */
  view?: ViewSpec;
  layout?: SavedLayout;
  filterOpen?: boolean;
  /** The binary columns the person set to hexadecimal, by name (the others read as text where they hold text). */
  binary?: Record<string, BinaryMode>;
  /** How many of the first shown columns stay in view when the table is scrolled sideways. */
  frozen?: number;
  /** The height the value panel was dragged to, when the person changed it. */
  peekHeight?: number;
}

type OverlayKind = 'loading' | 'failed' | 'closed' | 'empty';

// ---- DOM ------------------------------------------------------------------------------------------------------------

interface Ui {
  toolbar: HTMLElement;
  refresh: HTMLButtonElement;
  goto: HTMLButtonElement;
  count: HTMLButtonElement;
  countIcon: HTMLElement;
  filter: HTMLButtonElement;
  columns: HTMLButtonElement;
  exportCsv: HTMLButtonElement;
  copy: HTMLButtonElement;
  peekButton: HTMLButtonElement;
  editGroup: HTMLElement;
  addRow: HTMLButtonElement;
  deleteRow: HTMLButtonElement;
  setNull: HTMLButtonElement;
  setDefault: HTMLButtonElement;
  previewSql: HTMLButtonElement;
  save: HTMLButtonElement;
  saveLabel: HTMLElement;
  discard: HTMLButtonElement;
  title: HTMLElement;
  banner: HTMLElement;
  body: HTMLElement;
  gridHost: HTMLElement;
  overlay: HTMLElement;
  gotoBox: HTMLElement;
  gotoInput: HTMLInputElement;
  peek: HTMLElement;
  peekResize: HTMLElement;
  peekTitle: HTMLElement;
  peekNote: HTMLElement;
  peekBody: HTMLElement;
  peekCopy: HTMLButtonElement;
  peekMode: HTMLButtonElement;
  peekClose: HTMLButtonElement;
  footerRows: HTMLElement;
  footerView: HTMLElement;
  footerPos: HTMLElement;
  footerPending: HTMLElement;
  busy: HTMLElement;
  busyText: HTMLElement;
  message: HTMLElement;
}

function buildUi(root: HTMLElement): Ui {
  root.textContent = '';
  const refresh = tool('refresh', 'Refresh', 'Reload the table from the database', 'refresh');
  const goto = tool('list-ordered', 'Go to row', 'Go to row (Ctrl+G)', 'goto');
  const count = tool('symbol-numeric', 'Count rows', 'Count the rows exactly', 'count');
  const filter = tool('filter', 'Filter', 'Show only the rows that meet a condition (Ctrl+F)', 'filter');
  filter.setAttribute('aria-pressed', 'false');
  const columns = tool('checklist', 'Columns', 'Choose which columns are shown, and in what order', 'columns');
  columns.setAttribute('aria-pressed', 'false');
  columns.setAttribute('aria-haspopup', 'dialog');
  const exportCsv = tool('export', 'Export', 'Write the rows, as sorted, filtered and shown, to a CSV file', 'export');
  const copy = tool('copy', 'Copy', 'Copy the selection (Ctrl+C); Ctrl+Shift+C adds the column names', 'copy');
  const peekButton = tool('eye', 'Value', 'Show the whole value of the selected cell (Enter)', 'peek');
  peekButton.setAttribute('aria-pressed', 'false');
  const countIcon = count.querySelector<HTMLElement>('.codicon')!;
  // Only tables that can be edited show these.
  const addRow = tool('add', 'Add row', 'Add a row after the last one', 'add-row');
  const deleteRow = tool('trash', 'Delete', 'Delete the selected rows (Delete key); they are removed when you save', 'delete-row');
  const setNull = tool('', 'NULL', 'Set the cell to NULL', 'set-null');
  const setDefault = tool('', 'DEFAULT', 'Set the cell to its default value', 'set-default');
  const previewSql = tool('diff', 'Preview SQL', 'Show the SQL that saving would run', 'preview');
  const save = tool('save', 'Save', 'Write the changes to the database in one transaction (Ctrl+S)', 'save');
  const saveLabel = save.querySelector<HTMLElement>('.dbx-tool-label')!;
  const discard = tool('discard', 'Discard', 'Throw the pending changes away', 'discard');
  const editGroup = el('span', 'dbx-group');
  editGroup.hidden = true;
  editGroup.append(el('span', 'dbx-sep'), addRow, deleteRow, setNull, setDefault, el('span', 'dbx-sep'), previewSql, save, discard);
  const title = el('div', 'dbx-title');
  const toolbar = el('div', 'dbx-toolbar');
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', t('Table actions'));
  toolbar.append(refresh, el('span', 'dbx-sep'), goto, count, el('span', 'dbx-sep'), filter, columns, exportCsv, el('span', 'dbx-sep'), copy, peekButton, editGroup, title);

  const banner = el('div', 'dbx-banner');
  banner.setAttribute('role', 'note');
  banner.hidden = true;

  const gridHost = el('div', 'dbx-gridhost');

  const peekTitle = el('span', 'dbx-peek-title');
  const peekNote = el('span', 'dbx-peek-note');
  const peekCopy = tool('copy', 'Copy value', 'Copy the whole value', 'peek-copy');
  const peekMode = tool('symbol-binary', 'Show as hex', 'Show this binary column as hexadecimal', 'peek-mode');
  peekMode.hidden = true;
  const peekClose = tool('close', '', 'Close (Escape)', 'peek-close');
  peekClose.setAttribute('aria-label', t('Close the value panel'));
  const peekResize = el('div', 'dbx-peek-resize');
  peekResize.setAttribute('role', 'separator');
  peekResize.setAttribute('aria-orientation', 'horizontal');
  peekResize.setAttribute('aria-label', t('Resize value panel'));
  peekResize.title = t('Drag to resize the value panel; double-click to reset');
  peekResize.tabIndex = 0;
  const peekHead = el('div', 'dbx-peek-head');
  peekHead.append(peekTitle, peekNote, peekMode, peekCopy, peekClose);
  const peekBody = el('pre', 'dbx-peek-body');
  peekBody.tabIndex = 0;
  peekBody.setAttribute('aria-label', t('Cell value'));
  const peek = el('div', 'dbx-peek');
  peek.hidden = true;
  peek.append(peekResize, peekHead, peekBody);

  const gotoInput = el('input', 'dbx-input');
  gotoInput.type = 'text';
  gotoInput.inputMode = 'numeric';
  gotoInput.spellcheck = false;
  gotoInput.autocomplete = 'off';
  gotoInput.setAttribute('aria-label', t('Row number'));
  const gotoBox = el('div', 'dbx-goto');
  gotoBox.setAttribute('role', 'dialog');
  gotoBox.setAttribute('aria-label', t('Go to row'));
  gotoBox.hidden = true;
  gotoBox.append(gotoInput);

  const overlay = el('div', 'dbx-overlay');
  overlay.hidden = true;
  const body = el('div', 'dbx-body');
  body.append(gridHost, peek, gotoBox, overlay);

  const footerRows = el('span', 'dbx-foot-rows');
  const footerView = el('span', 'dbx-foot-view');
  const footerPos = el('span', 'dbx-foot-pos');
  const footerPending = el('span', 'dbx-foot-pending');
  const busyText = el('span');
  const busy = el('span', 'dbx-busy');
  busy.hidden = true;
  busy.append(icon('loading codicon-modifier-spin'), busyText);
  const message = el('span', 'dbx-message');
  message.setAttribute('role', 'status');
  message.setAttribute('aria-live', 'polite');
  const footer = el('div', 'dbx-footer');
  footer.append(footerRows, footerView, footerPos, footerPending, busy, message);

  root.append(toolbar, banner, body, footer);
  return {
    toolbar, refresh, goto, count, countIcon, filter, columns, exportCsv, copy, peekButton, editGroup, addRow, deleteRow, setNull, setDefault, previewSql, save, saveLabel, discard,
    title, banner, body, gridHost, overlay, gotoBox, gotoInput,
    peek, peekResize, peekTitle, peekNote, peekBody, peekCopy, peekMode, peekClose, footerRows, footerView, footerPos, footerPending, busy, busyText, message,
  };
}

const ERROR_HINT: Partial<Record<ErrorKind, string>> = {
  auth: t('Check the user and password of this connection.'),
  network: t('Check that the server is reachable.'),
  timeout: t('The server did not answer in time.'),
  certificate: t('The server certificate was not trusted. Edit the connection to trust it.'),
};

// ---- the viewer -----------------------------------------------------------------------------------------------------

class Viewer implements TestSurface {
  grid: Grid | undefined;
  store: WindowStore | undefined;
  private counter = new RowCounter(null);
  private table: TableInfo | undefined;
  private views: ColumnView[] = [];
  private settings: ViewerSettings = { maxCellChars: 4096 };
  private readonly ui: Ui;
  private readonly edits: Edits;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  /** Bumps whenever a table is (re)opened, so answers meant for the previous one are ignored. */
  private session = 0;
  private saved: Saved;
  private saveTimer = 0;
  private fixedWidth = new Set<number>();
  private firstWindow = false;
  private initAt = 0;
  /** How many times the host has (re)opened the table in this page: tests wait for a reload by watching it. */
  private opens = 0;
  /** The page had nothing saved when it started: a tab that is new (a restored one has its own state). */
  private fresh = false;
  /** What was last handed to the host to keep (the page says it again only when it changes). */
  private remembered = '';
  private firstWindowMs = -1;
  private firstQueryMs = -1;
  private counting = false;
  private inflight = 0;
  private busyTimer = 0;
  private positioning = 'ready';
  private selection: { from: number; to: number } | null = null;
  private closedReason: string | undefined;
  private overlayKind: OverlayKind | undefined;
  private peekOpen = false;
  private peekTimer = 0;
  private peekToken = 0;
  private messageTimer = 0;
  /** The sort and filter the host has on. */
  private view: ViewSpec = NO_VIEW;
  /** The one asked for last: it waits while another is being switched to, and the ones asked for in between are dropped. */
  private wantedView: ViewSpec | undefined;
  private viewRunning: Promise<void> | undefined;
  private viewTimer = 0;
  /** What the view being switched to changes, once it has taken long enough for the status line to say so. */
  private switching: 'sorting' | 'filtering' | undefined;
  private busyWindows = false;
  /** Bumps whenever the rows the count is about change (a filter): a count asked for before is about other rows. */
  private epoch = 0;
  private layout: ColumnLayout = { order: [], hidden: [] };
  /** Foreign keys that start in this table, by the name of each column of the key. */
  private outgoing = new Map<string, ForeignKeyInfo[]>();
  /** Where each column is, by name (foreign keys name their columns). */
  private columnByName = new Map<string, number>();
  private readonly filterBar: FilterBar;
  private readonly columnsPanel: ColumnsPanel;
  private readonly menu: ContextMenu;
  private readonly peekResizer: PeekResizer;

  constructor(root: HTMLElement) {
    this.ui = buildUi(root);
    this.filterBar = new FilterBar(
      {
        apply: (text) => void this.requestView({ sort: this.sortOf(), filter: text }),
        clear: () => void this.requestView({ sort: this.sortOf(), filter: '' }),
        close: () => this.closeFilter(),
      },
      () => this.table?.engine ?? 'pg',
    );
    this.ui.toolbar.after(this.filterBar.root);
    this.columnsPanel = new ColumnsPanel(
      {
        columns: () => this.views.map((v) => ({ name: v.name, type: v.type, isKey: v.isKey })),
        layout: () => this.layout,
        change: (next) => this.setLayout(next),
        closed: (refocus) => {
          this.ui.columns.setAttribute('aria-pressed', 'false');
          if (refocus) this.grid?.focus();
        },
      },
      this.ui.columns,
    );
    this.ui.body.append(this.columnsPanel.root);
    this.menu = new ContextMenu(root);
    this.edits = new Edits({
      table: () => this.table,
      views: () => this.views,
      grid: () => this.grid,
      store: () => this.store,
      realRows: () => this.counter.state.value,
      countIsExact: () => this.counter.state.exact,
      countRows: () => this.countRows(),
      cap: () => this.settings.maxCellChars,
      post,
      notice: (text, severity) => this.setMessage(text, severity),
      changed: () => this.onEditsChanged(),
    });
    this.saved = (vscode.getState() as Saved | undefined) ?? {};
    this.fresh = Object.keys(this.saved).length === 0;
    this.peekResizer = new PeekResizer(this.ui.body, this.ui.peekResize, {
      height: () => this.saved.peekHeight,
      remember: (height) => {
        this.saved.peekHeight = height;
        this.saveNow();
      },
    });
    this.wire();
    window.addEventListener('message', (event: MessageEvent<ToWebview>) => this.onMessage(event.data));
    this.showOverlay('loading');
    post({ type: 'ready' });
  }

  // ---- host conversation ----

  private onMessage(m: ToWebview): void {
    switch (m.type) {
      case 'init':
        this.opens++;
        // A tab that is new gets the table as it was left the last time it was open (widths, columns, frozen columns…). The sort and
        // filter come in `view`: the host has already applied them, or found that the server does not accept them any more.
        if (this.opens === 1 && this.fresh && m.remembered) {
          this.saved = { ...m.remembered, view: undefined };
          this.remembered = this.subset();
        }
        this.open(m.table, m.settings, m.view, m.changes, m.problems);
        break;
      case 'applyFilter':
        this.applyFilter(m.text);
        break;
      case 'changes':
        this.clearError();
        this.edits.apply(m.entries, m.focus);
        break;
      case 'problems':
        this.edits.setProblems(m.problems);
        break;
      case 'saved':
        // Everything pending was written, so what is on screen is stale: read it again.
        this.edits.clear();
        this.store?.invalidate();
        this.onEditsChanged();
        break;
      case 'flush':
        if (this.grid?.isEditing()) this.grid.commitEdit(); // whatever was being typed counts
        post({ type: 'flushed' });
        break;
      case 'notice':
        this.setMessage(m.text, m.severity);
        break;
      case 'failed':
        this.teardown();
        this.showOverlay('failed', m.message, m.kind);
        break;
      case 'closed':
        this.closedReason = m.reason;
        this.showOverlay('closed', m.reason);
        break;
      case 'goto':
        this.openGoto();
        break;
      case 'filter':
        this.openFilter();
        break;
      case 'export':
        this.requestExport();
        break;
      case 'reply': {
        const entry = this.pending.get(m.id);
        if (!entry) break;
        this.pending.delete(m.id);
        if (m.ok) entry.resolve(m.result);
        else entry.reject(new HostError(m.error, m.kind));
        break;
      }
      case 'test':
        void this.runTest(m.id, m.op, m.args);
        break;
    }
  }

  private call<K extends ViewerCallName>(name: K, params: ViewerCalls[K]['params']): Promise<ViewerCalls[K]['result']> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      post({ type: 'call', id, call: name, ...params } as CallMessage);
    });
  }

  private async runTest(id: number, op: string, args?: Record<string, unknown>): Promise<void> {
    try {
      post({ type: 'test-result', id, ok: true, result: await runTest(this, op, args) });
    } catch (error) {
      post({ type: 'test-result', id, ok: false, result: describe(error) });
    }
  }

  // ---- opening and closing a table ----

  private open(table: TableInfo, settings: ViewerSettings, view: ViewSpec, entries: Entry[], problems: Problem[]): void {
    this.rememberPosition(); // a refresh keeps the user where they were
    this.teardown();
    this.closedReason = undefined;
    this.table = table;
    this.settings = settings;
    this.edits.reset(table, entries, problems);
    this.views = table.columns.map((column) => columnView(column, settings.maxCellChars));
    this.columnByName = new Map(this.views.map((view, i) => [view.name, i]));
    this.outgoing = table.foreignKeys ? outgoingKeys(table.foreignKeys, table.schema, table.name) : new Map();
    this.fixedWidth.clear();
    this.views.forEach((v, i) => {
      const width = this.saved.widths?.[v.name];
      if (width) {
        v.width = width;
        this.fixedWidth.add(i);
      }
      if (this.saved.binary?.[v.name] === 'hex') v.setBinaryMode('hex');
    });
    // The columns that were shown come back (the table may have gained or lost some since).
    this.layout = resolveLayout(this.views.map((v) => v.name), this.saved.layout);
    this.saved.layout = this.layout;
    // A page that was just built remembers the sort and filter it had; a host that has none (VS Code was restarted) is asked for them.
    const restore = this.opens === 1 && isPlain(view) && this.saved.view && !isPlain(this.saved.view) ? this.saved.view : undefined;
    this.view = view;
    this.wantedView = undefined;
    if (!restore) this.saved.view = view;
    this.counter = new RowCounter(view.filter.trim() === '' ? table.estimatedRows : null);
    this.firstWindow = false;
    this.initAt = performance.now();
    this.firstWindowMs = -1;
    this.firstQueryMs = -1;
    this.counting = false;
    this.positioning = 'ready';
    this.selection = null;
    this.store = new WindowStore({
      fetch: (start, count) => this.fetchWindow(start, count),
      rowCount: this.counter.state.value,
      onChange: () => this.grid?.invalidate(),
      onWindow: (start, rows, reply) => this.onWindow(start, rows, reply),
      onError: (error) => this.setMessage(error.message, 'error'),
    });
    this.grid = this.createGrid(table);
    this.describeTable(table);
    this.hideOverlay();
    this.updateCountButton();
    this.updateFooter();
    this.updateEmpty();
    this.updateEditUi();
    this.filterBar.setApplied(view.filter);
    if (view.filter.trim() !== '' || this.saved.filterOpen) this.filterBar.reveal();
    else this.filterBar.hide();
    this.syncFilterButton();
    const { top, active } = this.saved;
    if (this.counter.state.value > 0) {
      if (top) this.grid.scrollToRow(top);
      // The keyboard works from the first moment, like in a spreadsheet: a cell is active even before anything is clicked.
      const shown = this.grid.layout();
      this.grid.setActive(active?.row ?? 0, shown.includes(active?.col ?? 0) ? (active?.col ?? 0) : shown[0], false);
    }
    const first = this.counter.initialRequest();
    if (first) void this.runCount(first);
    if (restore) void this.requestView(restore);
    this.grid.focus();
  }

  private teardown(): void {
    this.store?.dispose(); // first: its generation check makes it ignore the rejections below
    this.grid?.destroy();
    this.store = undefined;
    this.grid = undefined;
    this.outgoing = new Map();
    this.columnByName = new Map();
    this.session++; // from here on, whatever is still in flight belongs to a table that is gone
    this.epoch++;
    for (const entry of this.pending.values()) entry.reject(new HostError(t('The table was reopened'), 'other'));
    this.pending.clear();
    this.inflight = 0;
    this.counting = false;
    window.clearTimeout(this.busyTimer);
    window.clearTimeout(this.peekTimer);
    window.clearTimeout(this.viewTimer);
    this.switching = undefined;
    this.setBusy(false);
    this.closePeek(false);
    this.closeGoto(false);
    this.menu.close(false);
    this.columnsPanel.close(false);
    this.selection = null;
  }

  private createGrid(table: TableInfo): Grid {
    // `v.format` is looked up at each call: a binary column swaps it when it changes between text and hexadecimal.
    const columns: GridColumn[] = this.views.map((v) => ({ name: v.name, width: v.width, align: v.align, format: (raw) => v.format(raw), title: v.title, key: v.isKey }));
    const grid = new Grid(this.ui.gridHost, {
      columns,
      rowCount: this.totalRows(),
      rowHeight: ROW_HEIGHT,
      headerHeight: HEADER_HEIGHT,
      label: `${table.schema}.${table.name}`,
      getCell: (row, col) => this.store?.getCell(row, col),
      getRow: (row) => this.edits.rowOverlay(row),
      onViewport: (first, last) => {
        // New rows past the end are not in the database: only ask for windows of rows that are.
        const stored = this.counter.state.value - 1;
        if (first <= stored) this.store?.want(first, Math.min(last, stored));
        this.scheduleSave();
      },
      onActive: () => {
        this.clearError(); // a refusal is about the cell it was typed in
        this.updateFooter();
        this.updateEditUi();
        this.scheduleSave();
        this.schedulePeek();
      },
      onSelection: (range) => {
        this.selection = range;
        this.updateFooter();
        this.updateEditUi();
      },
      onCopy: (withHeaders) => void this.copy(withHeaders),
      // Enter, F2, double-click: edit the cell if it can be edited, else show its whole value. A binary value the grid
      // reads as text (XML, JSON, UTF-16…) opens in the value panel below, formatted; it is edited after switching the
      // column to hexadecimal, where the cell shows the hex it edits.
      onActivate: (row, col) => {
        this.grid?.setActive(row, col, false);
        const view = this.views[col];
        const decoded = view !== undefined && shownAsText(view, this.edits.displayRaw(row, col));
        const text = decoded ? undefined : this.edits.editText(row, col);
        if (text !== undefined) this.grid?.beginEdit(row, col, text, 'end');
        else this.openPeek();
      },
      onCommit: (row, col, text) => {
        const problem = this.edits.commitText(row, col, text);
        if (problem) this.setMessage(problem, 'error');
        return problem;
      },
      onKeyDown: (e) => {
        if (e.key === 'Escape' && this.peekOpen) {
          this.closePeek();
          return true;
        }
        if (e.key === 'Enter' && e.altKey) {
          this.openPeek();
          e.preventDefault();
          return true;
        }
        // Alt+Up and Alt+Down sort by the column of the active cell (with Shift, in addition to the sort there is)
        if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && e.altKey && !e.ctrlKey && !e.metaKey) {
          const at = this.grid?.activeCell();
          if (at) this.sortColumn(at.col, e.key === 'ArrowDown', e.shiftKey);
          e.preventDefault();
          return true;
        }
        return this.edits.handleKey(e);
      },
      onColumnResized: (col, width) => this.setWidth(col, width),
      onAutosize: (col) => this.autosizeColumn(col),
      onHeaderClick: (col, e) => this.changeSort(col, (sort, name) => clickSort(sort, name, e.shiftKey)),
      onHeaderMenu: (col, at) => this.openHeaderMenu(col, at),
      onCellMenu: (row, col, at) => this.openCellMenu(row, col, at),
      linkAt: (row, col) => this.linkTitle(row, col),
      onLink: (row, col, at) => this.followLink(row, col, at),
      onColumnMoved: (col, to) => this.setLayout(moveColumn(this.layout, this.views[col].name, to)),
    });
    grid.setLayout(shownIndexes(this.names(), this.layout));
    grid.setFrozen(this.saved.frozen ?? 0);
    grid.setSortMarks(this.marks(this.view.sort));
    return grid;
  }

  private describeTable(table: TableInfo): void {
    const { title, banner } = this.ui;
    title.textContent = '';
    const name = el('b', '', `${table.schema}.${table.name}`);
    title.append(name);
    const kind = KIND_LABEL[table.objectKind];
    if (kind) title.append(el('span', 'dbx-badge', t(kind)));
    const env = environmentBadge(table.tag);
    if (env) title.append(env);
    this.ui.toolbar.dataset.env = table.tag?.color ?? '';
    title.append(el('span', '', table.connection));
    title.title = `${table.connection} · ${table.schema}.${table.name}`;
    // Why nothing can be changed, when that is so; and the one thing a table without a key adds to it.
    const note = [table.edit.readOnlyReason, table.keyKind === 'none' ? t('Rows are read by position, so their order can shift while the data changes.') : undefined].filter(Boolean).join(' ');
    banner.hidden = note === '';
    banner.textContent = note;
  }

  /** Rows the grid shows: the table's, then the ones added and not saved yet. */
  private totalRows(): number {
    return this.counter.state.value + this.edits.changes.insertCount;
  }

  /** Something pending changed (or was settled): the grid, the toolbar and the footer follow. */
  private onEditsChanged(): void {
    this.grid?.setRowCount(this.totalRows());
    this.updateEditUi();
    this.updateFooter();
    this.updateEmpty();
  }

  private updateEditUi(): void {
    const { ui, edits } = this;
    const editable = edits.editable;
    ui.editGroup.hidden = !editable;
    if (!editable) return;
    const { privileges } = edits;
    const active = this.grid?.activeCell();
    const cellEditable = active !== undefined && active !== null && edits.editText(active.row, active.col) !== undefined;
    ui.addRow.disabled = !privileges.insert;
    ui.deleteRow.disabled = !privileges.delete || !edits.hasTarget();
    ui.setNull.disabled = !cellEditable;
    ui.setDefault.disabled = !cellEditable;
    const pending = edits.pending;
    ui.previewSql.disabled = pending === 0;
    ui.discard.disabled = pending === 0;
    ui.save.disabled = pending === 0;
    ui.saveLabel.textContent = pending > 0 ? t('Save ({0})', fmt(pending)) : t('Save');
  }

  // ---- data ----

  private async fetchWindow(start: number, count: number): Promise<WindowReply> {
    if (this.closedReason) throw new HostError(this.closedReason, 'other');
    const session = this.session;
    if (++this.inflight === 1) this.busyTimer = window.setTimeout(() => this.setBusy(true), BUSY_AFTER_MS);
    try {
      const reply = await this.call('window', { start, count });
      return { buffer: reply.buffer, strategy: reply.strategy, positioning: reply.positioning, queryMs: reply.queryMs };
    } finally {
      if (session === this.session && --this.inflight === 0) {
        window.clearTimeout(this.busyTimer);
        this.setBusy(false);
      }
    }
  }

  private onWindow(start: number, rows: number, reply: WindowReply): void {
    this.positioning = reply.positioning;
    this.clearError();
    if (!this.firstWindow) {
      this.firstWindow = true;
      this.firstWindowMs = performance.now() - this.initAt;
      this.firstQueryMs = reply.queryMs;
      this.autosizeAll();
    }
    const outcome = this.counter.window(start, rows, WINDOW_ROWS);
    if (outcome.changed) this.applyCount();
    if (outcome.request) void this.runCount(outcome.request);
  }

  private applyCount(): void {
    const { value } = this.counter.state;
    if (this.store) this.store.rowCount = value; // the table's rows only: rows that were added are not in the database yet
    this.grid?.setRowCount(this.totalRows());
    this.updateCountButton();
    this.updateFooter();
    this.updateEmpty();
    this.updateEditUi();
  }

  private async runCount(request: CountRequest, manual = false): Promise<void> {
    if (this.counting) return;
    const { session, epoch } = this;
    this.counting = true;
    this.updateCountButton();
    try {
      const result = await this.call('count', request);
      if (session !== this.session || epoch !== this.epoch) return;
      if (this.counter.counted(result)) this.applyCount();
      if (manual) this.setMessage(t('{0} {1}', fmt(result.count), t(result.count === 1 ? 'row' : 'rows')), 'info');
    } catch (error) {
      if (session === this.session && epoch === this.epoch) this.setMessage(t('Could not count rows: {0}', describe(error)), 'error');
    } finally {
      if (session === this.session && epoch === this.epoch) {
        this.counting = false;
        this.updateCountButton();
        this.updateFooter();
      }
    }
  }

  async countRows(): Promise<void> {
    await this.runCount({}, true);
  }

  windowsInFlight(): number {
    return this.inflight;
  }

  chooseMenu(label: string): boolean {
    return this.menu.choose(label);
  }

  resizeColumn(col: number, width: number): void {
    this.setWidth(col, width);
    this.applyWidths(this.views.map((view) => view.width));
  }

  /** A cell's whole value: windows cut long ones, so those are read again by key. */
  private async fullValue(row: number, col: number): Promise<{ value: string | null; complete: boolean }> {
    const { store, table } = this;
    if (!store || !table) throw new Error(t('The table is not open'));
    const pending = this.edits.rowOverlay(row)?.cells?.get(col);
    if (pending) return { value: pending.text, complete: true }; // what is about to be saved is the value
    if (row >= this.counter.state.value) throw new Error(t('That row is new and has no value yet.'));
    const release = await store.ensure(row, row);
    const raw = store.getCell(row, col);
    const key = table.keyColumns.map((name) => store.getCell(row, table.columns.findIndex((c) => c.name === name)));
    release();
    if (raw === undefined) throw new Error(t('The row could not be loaded'));
    const cap = this.settings.maxCellChars;
    if (raw === null) return { value: null, complete: true };
    if (!isTruncated(raw, cap)) return { value: raw, complete: true };
    const cut = raw.slice(0, cap);
    if (table.keyKind === 'none') return { value: cut, complete: false };
    if (key.some((part) => typeof part !== 'string' || isTruncated(part, cap))) return { value: cut, complete: false };
    const result = await this.call('cell', { key: key as string[], column: table.columns[col].name });
    return { value: result.value, complete: true };
  }

  // ---- columns ----

  private applyWidths(widths: number[]): void {
    widths.forEach((width, i) => (this.views[i].width = width));
    this.grid?.setColumnWidths(widths);
  }

  // Key columns of numbers are almost always counters: leave room for as many digits as the table has rows.
  private digitsHint = (col: number): string | undefined => {
    const view = this.views[col];
    return view?.isKey && view.kind === 'number' ? '9'.repeat(String(Math.max(1, this.counter.state.value)).length) : undefined;
  };

  private autosizeAll(): void {
    const { store } = this;
    if (!store) return;
    const fitted = autosizeWidths(this.views, (row, col) => store.getCell(row, col), AUTOSIZE_ROWS, makeMeasure(this.grid?.root ?? this.ui.gridHost), this.digitsHint);
    this.applyWidths(this.views.map((view, i) => (this.fixedWidth.has(i) ? view.width : fitted[i])));
  }

  private autosizeColumn(col: number): void {
    const { grid, store } = this;
    if (!grid || !store) return;
    const [first, last] = grid.visibleRange();
    const [width] = autosizeWidths([this.views[col]], (row) => store.getCell(first + row, col), Math.max(0, last - first + 1), makeMeasure(this.grid?.root ?? this.ui.gridHost), () => this.digitsHint(col));
    this.setWidth(col, width);
    this.applyWidths(this.views.map((view) => view.width));
  }

  private setWidth(col: number, width: number): void {
    this.views[col].width = width;
    this.fixedWidth.add(col);
    (this.saved.widths ??= {})[this.views[col].name] = width;
    this.scheduleSave();
  }

  // ---- sort, filter and columns ----

  private names(): string[] {
    return this.views.map((v) => v.name);
  }

  private marks(sort: readonly SortKey[]): ReturnType<typeof sortMarks> {
    return sortMarks(sort, (name) => this.views.findIndex((v) => v.name === name));
  }

  /** The sort and the filter as they will be once what was asked for last has been switched to. */
  private sortOf(): SortKey[] {
    return (this.wantedView ?? this.view).sort;
  }

  private filterOf(): string {
    return (this.wantedView ?? this.view).filter;
  }

  /** Sorts by a column the way `change` says, unless the server cannot sort by what is in it. */
  private changeSort(col: number, change: (sort: SortKey[], name: string) => SortKey[]): void {
    const { table } = this;
    const view = this.views[col];
    if (!table || !view) return;
    if (!isSortable(table.engine, view.type)) {
      this.setMessage(t('"{0}" is {1}, which cannot be sorted.', view.name, view.type), 'error');
      return;
    }
    void this.requestView({ sort: change(this.sortOf(), view.name), filter: this.filterOf() });
  }

  private sortColumn(col: number, desc: boolean, extend: boolean): void {
    this.changeSort(col, (sort, name) => sortBy(sort, name, desc, extend));
  }

  /**
   * Asks the host for another sort and filter. One request is out at a time: what is asked for meanwhile waits, and only the last of
   * those is sent. The headers show the sort at once, and go back if the host does not accept it.
   */
  private requestView(next: ViewSpec): Promise<void> {
    this.wantedView = next;
    this.grid?.setSortMarks(this.marks(next.sort));
    this.viewRunning ??= this.runViews().finally(() => {
      this.viewRunning = undefined;
      this.ui.gridHost.setAttribute('aria-busy', 'false');
    });
    this.ui.gridHost.setAttribute('aria-busy', 'true');
    return this.viewRunning;
  }

  private async runViews(): Promise<void> {
    while (this.wantedView) {
      const spec = this.wantedView;
      this.wantedView = undefined;
      if (!sameView(spec, this.view)) await this.switchView(spec);
    }
    this.grid?.setSortMarks(this.marks(this.view.sort));
  }

  private async switchView(spec: ViewSpec): Promise<void> {
    const { session } = this;
    const previous = this.view;
    const filtering = spec.filter.trim() !== previous.filter.trim();
    window.clearTimeout(this.viewTimer);
    this.viewTimer = window.setTimeout(() => {
      this.switching = filtering ? 'filtering' : 'sorting';
      this.refreshBusy();
    }, BUSY_AFTER_MS);
    try {
      const reply = await this.call('view', spec);
      if (session !== this.session) return;
      this.view = spec;
      this.saved.view = spec;
      this.positioning = reply.positioning;
      this.afterViewChange(previous);
    } catch (error) {
      if (session !== this.session) return;
      // the rows are as they were: the box says what the server did not like
      if (filtering) {
        this.filterBar.reveal();
        this.filterBar.setError(describe(error));
      } else this.setMessage(t('Could not sort: {0}', describe(error)), 'error');
    } finally {
      window.clearTimeout(this.viewTimer);
      if (session === this.session) {
        this.switching = undefined;
        this.refreshBusy();
      }
    }
  }

  /** The rows now come in another order, or are other rows: what was loaded, counted and selected is about the old ones. */
  private afterViewChange(previous: ViewSpec): void {
    const { table, store, grid } = this;
    if (!table || !store || !grid) return;
    const filterChanged = previous.filter.trim() !== this.view.filter.trim();
    this.epoch++;
    this.counting = false;
    if (filterChanged) this.counter = new RowCounter(this.view.filter.trim() === '' ? table.estimatedRows : null);
    store.reset(this.counter.state.value);
    grid.setSortMarks(this.marks(this.view.sort));
    grid.setRowCount(this.totalRows());
    grid.scrollToRow(0);
    const at = grid.activeCell();
    if (this.counter.state.value > 0) grid.setActive(0, at && grid.layout().includes(at.col) ? at.col : grid.layout()[0], false);
    grid.announceViewport();
    this.filterBar.setApplied(this.view.filter, !this.filterBar.hasFocus || this.filterBar.text.trim() === this.view.filter.trim());
    this.syncFilterButton();
    this.updateCountButton();
    this.updateFooter();
    this.updateEmpty();
    this.updateEditUi();
    this.saveNow();
    if (filterChanged) {
      const first = this.counter.initialRequest();
      if (first) void this.runCount(first);
    }
  }

  /** A sort or filter is being switched to or waits to be (tests wait until it is not). */
  viewPending(): boolean {
    return this.viewRunning !== undefined || this.wantedView !== undefined;
  }

  // ---- the filter box ----

  private openFilter(): void {
    if (!this.table) return;
    this.filterBar.open();
    this.saved.filterOpen = true;
    this.syncFilterButton();
    this.saveNow();
  }

  private toggleFilter(): void {
    if (this.filterBar.isOpen && this.view.filter.trim() === '') this.hideFilter();
    else this.openFilter();
  }

  private hideFilter(): void {
    this.filterBar.hide();
    this.saved.filterOpen = false;
    this.syncFilterButton();
    this.saveNow();
    this.grid?.focus();
  }

  /** Escape, or Enter on what is already applied: what was typed and not applied is dropped, and the keyboard goes back to the grid. */
  private closeFilter(): void {
    this.filterBar.setText(this.view.filter);
    if (this.view.filter.trim() === '') this.hideFilter();
    else this.grid?.focus();
  }

  private syncFilterButton(): void {
    this.ui.filter.setAttribute('aria-pressed', String(this.filterBar.isOpen));
    this.ui.filter.classList.toggle('dbx-on', this.view.filter.trim() !== '');
  }

  /** Show only the rows that meet a condition that came from outside (a foreign key was followed to this table): the box says what it is. */
  private applyFilter(text: string): void {
    const { table } = this;
    if (!table || text.trim() === '') return;
    this.filterBar.reveal();
    this.filterBar.setText(text);
    this.saved.filterOpen = true;
    this.syncFilterButton();
    const problem = checkFilter(text, table.engine);
    if (problem) this.filterBar.setError(problem);
    else void this.requestView({ sort: [], filter: text });
  }

  /** "Only this value" or "not this value" for a cell: written into the filter box, and applied. */
  private filterByCell(row: number, col: number, negate: boolean): void {
    const { table, store } = this;
    const view = this.views[col];
    const raw = store?.getCell(row, col);
    if (!table || !view || raw === undefined) return;
    const condition = cellCondition(table.engine, view, raw, negate);
    if ('reason' in condition) {
      this.setMessage(condition.reason, 'error');
      return;
    }
    const text = andFilter(this.filterOf(), condition.sql);
    this.filterBar.reveal();
    this.filterBar.setText(text);
    this.saved.filterOpen = true;
    this.syncFilterButton();
    const problem = checkFilter(text, table.engine);
    if (problem) this.filterBar.setError(problem);
    else void this.requestView({ sort: this.sortOf(), filter: text });
  }

  // ---- which columns are shown ----

  private setLayout(next: ColumnLayout): void {
    if (sameLayout(next, this.layout)) return;
    this.layout = next;
    this.saved.layout = next;
    this.grid?.setLayout(shownIndexes(this.names(), next));
    this.columnsPanel.refresh();
    this.saveNow();
    this.updateFooter();
    this.updateEditUi();
  }

  private toggleColumns(): void {
    if (this.columnsPanel.isOpen) {
      this.columnsPanel.close(true);
      return;
    }
    if (!this.table) return;
    this.columnsPanel.open();
    this.ui.columns.setAttribute('aria-pressed', 'true');
  }

  // ---- menus ----

  private openHeaderMenu(col: number, at: { x: number; y: number }): void {
    const { table } = this;
    const view = this.views[col];
    if (!table || !view) return;
    const sortable = isSortable(table.engine, view.type);
    const cannot = sortable ? undefined : `${view.type} cannot be sorted`;
    const sort = this.sortOf();
    const sorted = sort.some((s) => s.column === view.name);
    const noSort = sort.length === 0 ? 'Sort by another column first' : cannot;
    const items: MenuItem[] = [
      { label: 'Sort ascending', hint: 'Alt+↑', disabled: !sortable, why: cannot, run: () => this.sortColumn(col, false, false) },
      { label: 'Sort descending', hint: 'Alt+↓', disabled: !sortable, why: cannot, run: () => this.sortColumn(col, true, false) },
      { label: 'Then by this, ascending', hint: 'Shift+Alt+↑', disabled: !sortable || sort.length === 0, why: noSort, run: () => this.sortColumn(col, false, true) },
      { label: 'Then by this, descending', hint: 'Shift+Alt+↓', disabled: !sortable || sort.length === 0, why: noSort, run: () => this.sortColumn(col, true, true) },
      {
        label: sorted && sort.length > 1 ? 'Take out of the sort' : 'Clear the sort',
        disabled: sort.length === 0,
        run: () => void this.requestView({ sort: sorted && sort.length > 1 ? removeSort(sort, view.name) : [], filter: this.filterOf() }),
      },
      { label: '', separator: true },
      ...this.binaryItems(col),
      ...this.columnItems(view.name),
      { label: '', separator: true },
      ...this.freezeItems(col),
    ];
    this.menu.open(items, at, `Column ${view.name}`, () => this.grid?.focus());
  }

  /** Keeping the first columns in view while the rest is scrolled: up to the column of the menu, or not at all. */
  private freezeItems(col: number): MenuItem[] {
    const shown = shownIndexes(this.names(), this.layout);
    const place = shown.indexOf(col);
    const frozen = this.saved.frozen ?? 0;
    return [
      {
        label: 'Freeze columns up to here',
        disabled: place < 0 || place >= shown.length - 1 || place + 1 === frozen,
        why: place >= shown.length - 1 ? 'The last column cannot be frozen: something has to scroll' : 'These columns are frozen already',
        run: () => this.setFrozen(place + 1),
      },
      { label: 'Unfreeze columns', disabled: frozen === 0, why: 'No column is frozen', run: () => this.setFrozen(0) },
    ];
  }

  private setFrozen(count: number): void {
    if (count > 0) this.saved.frozen = count;
    else delete this.saved.frozen;
    this.grid?.setFrozen(count);
    this.saveNow();
  }

  /** Binary columns: read as text where they hold text, or always as hexadecimal. */
  private binaryItems(col: number): MenuItem[] {
    const mode = this.views[col]?.binaryMode;
    if (mode === undefined) return [];
    return [{ label: mode === 'text' ? 'Show as hexadecimal' : 'Show as text', run: () => this.toggleBinaryMode(col) }, { label: '', separator: true }];
  }

  private columnItems(name: string): MenuItem[] {
    return [
      { label: 'Hide column', disabled: shownNames(this.layout).length <= 1, why: 'At least one column stays', run: () => this.setLayout(hideColumn(this.layout, name)) },
      { label: 'Show all columns', disabled: this.layout.hidden.length === 0, why: 'Every column is shown', run: () => this.setLayout(showAll(this.layout)) },
      { label: 'Choose columns…', run: () => this.toggleColumns() },
    ];
  }

  private openCellMenu(row: number, col: number, at: { x: number; y: number }): void {
    const { table, store } = this;
    const view = this.views[col];
    if (!table || !store || !view) return;
    const raw = store.getCell(row, col);
    let notFilterable: string | undefined;
    if (row >= this.counter.state.value) notFilterable = 'This row is not in the database yet.';
    else if (raw === undefined) notFilterable = 'The row has not loaded yet.';
    else if (raw !== null && isTruncated(raw, this.settings.maxCellChars)) notFilterable = 'The value is cut off: write the condition in the filter box.';
    const sortable = isSortable(table.engine, view.type);
    const cannot = sortable ? undefined : `${view.type} cannot be sorted`;
    const items: MenuItem[] = [
      { label: 'Filter by this value', disabled: notFilterable !== undefined, why: notFilterable, run: () => this.filterByCell(row, col, false) },
      { label: 'Exclude this value', disabled: notFilterable !== undefined, why: notFilterable, run: () => this.filterByCell(row, col, true) },
      { label: '', separator: true },
      { label: t('Sort by {0}, ascending', view.name), hint: 'Alt+↑', disabled: !sortable, why: cannot, run: () => this.sortColumn(col, false, false) },
      { label: t('Sort by {0}, descending', view.name), hint: 'Alt+↓', disabled: !sortable, why: cannot, run: () => this.sortColumn(col, true, false) },
      { label: t('Hide {0}', view.name), disabled: shownNames(this.layout).length <= 1, why: 'At least one column stays', run: () => this.setLayout(hideColumn(this.layout, view.name)) },
      { label: '', separator: true },
      ...this.binaryItems(col),
      { label: 'Copy', hint: 'Ctrl+C', run: () => void this.copy(false) },
      { label: 'Copy with column names', hint: 'Ctrl+Shift+C', run: () => void this.copy(true) },
      { label: 'Show the whole value', hint: 'Alt+Enter', run: () => this.openPeek() },
      ...this.linkItems(row, col),
    ];
    this.menu.open(items, at, `Cell in ${view.name}, row ${fmt(row + 1)}`, () => this.grid?.focus());
  }

  /** A cell's value as the foreign keys see it: what is pending to be saved wins over what was loaded. */
  private cellValue(row: number, col: number): string | null | undefined {
    const pending = this.edits.rowOverlay(row)?.cells?.get(col);
    if (pending) return pending.kind === 'default' ? undefined : pending.text;
    return this.store?.getCell(row, col);
  }

  /** What is needed to turn a row into the tables and conditions its foreign keys lead to. */
  private linkInput(row: number): LinkInput | undefined {
    const { table, store } = this;
    if (!table || !store || !table.foreignKeys || table.foreignKeys.length === 0) return undefined;
    const stored = row < this.counter.state.value; // (a row that is not saved yet is not in the database to be referred to)
    return {
      dialect: table.engine,
      schema: table.schema,
      table: table.name,
      foreignKeys: table.foreignKeys,
      columns: this.views,
      value: (name) => {
        const at = this.columnByName.get(name);
        return at === undefined || !stored ? undefined : this.cellValue(row, at);
      },
      cut: (raw) => isTruncated(raw, this.settings.maxCellChars),
    };
  }

  /** Tooltip of the link icon of a foreign key cell: only when the value leads to one row. */
  private linkTitle(row: number, col: number): string | undefined {
    const view = this.views[col];
    if (!view || !this.outgoing.has(view.name)) return undefined;
    const input = this.linkInput(row);
    if (!input) return undefined;
    const link = outgoingLinks(input, view.name).find((l) => l.filter !== undefined);
    if (!link || !this.table) return undefined;
    const name = link.schema === this.table.schema ? link.table : `${link.schema}.${link.table}`;
    return t('Open the referenced row in {0}', name);
  }

  /** Follows the key from a cell (its link icon, or Ctrl/Cmd+click): one target opens at once, several offer a menu. */
  private followLink(row: number, col: number, at: { x: number; y: number }): void {
    const view = this.views[col];
    const input = this.linkInput(row);
    if (!view || !input) return;
    const ready = outgoingLinks(input, view.name).filter((l): l is Link & { filter: string } => l.filter !== undefined);
    if (ready.length === 0) return;
    if (ready.length === 1) {
      const [link] = ready;
      post({ type: 'openRelated', schema: link.schema, table: link.table, filter: link.filter });
      return;
    }
    const table = this.table;
    if (!table) return;
    const name = (link: Link): string => (link.schema === table.schema ? link.table : `${link.schema}.${link.table}`);
    const items: MenuItem[] = ready.map((link) => ({
      label: t('Go to the referenced row in {0}', name(link)),
      run: () => post({ type: 'openRelated', schema: link.schema, table: link.table, filter: link.filter }),
    }));
    this.menu.open(items, at, `Foreign keys of ${view.name}`, () => this.grid?.focus());
  }

  /** Following a foreign key: to the row this one refers to (from a cell of the key), and to the rows that refer to this one. */
  private linkItems(row: number, col: number): MenuItem[] {
    const { table } = this;
    const view = this.views[col];
    const input = this.linkInput(row);
    if (!table || !view || !input) return [];
    const links = relatedLinks(input, view.name);
    if (links.length === 0) return [];
    const name = (link: Link): string => (link.schema === table.schema ? link.table : `${link.schema}.${link.table}`);
    const toTable = links.filter((l) => l.direction === 'in').reduce((counts, l) => counts.set(name(l), (counts.get(name(l)) ?? 0) + 1), new Map<string, number>());
    const items = links.slice(0, 14).map((link): MenuItem => {
      const label =
        link.direction === 'out'
          ? t('Go to the referenced row in {0}', name(link))
          : (toTable.get(name(link)) ?? 0) > 1
            ? t('Rows of {0} that refer to this row ({1})', name(link), link.columns.join(', '))
            : t('Rows of {0} that refer to this row', name(link));
      return { label, disabled: link.filter === undefined, why: link.why, run: () => link.filter !== undefined && post({ type: 'openRelated', schema: link.schema, table: link.table, filter: link.filter }) };
    });
    return [{ label: '', separator: true }, ...items];
  }

  // ---- export ----

  /** The host asks how and where, and writes the file: the page says which columns are shown, in what order. */
  private requestExport(): void {
    if (!this.table || this.closedReason) return;
    post({ type: 'export', columns: shownNames(this.layout) });
  }

  // ---- copy ----

  private copyValue(raw: string | null | undefined, view: ColumnView): string | null {
    if (raw === undefined || raw === null) return null;
    if (view.kind === 'boolean') return view.format(raw);
    const cap = this.settings.maxCellChars;
    return view.plain(raw.length > cap ? raw.slice(0, cap) : raw);
  }

  private async copy(withHeaders: boolean): Promise<void> {
    const { grid, store } = this;
    if (!grid || !store) return;
    const range = grid.selectedRows();
    const active = grid.activeCell();
    try {
      if (range) {
        const last = Math.min(range.to, range.from + MAX_COPY_ROWS - 1);
        if (last - range.from > WINDOW_ROWS) this.setMessage(t('Copying {0} rows…', fmt(last - range.from + 1)), 'info');
        const stored = this.counter.state.value - 1; // rows added and not saved yet are not in the database to be loaded
        const release = Math.min(last, stored) >= range.from ? await store.ensure(range.from, Math.min(last, stored)) : undefined;
        // the columns that are shown, in the order they are shown
        const shown = grid.layout();
        const rows: (string | null)[][] = [];
        try {
          for (let r = range.from; r <= last; r++) rows.push(shown.map((c) => this.copyValue(this.edits.displayRaw(r, c), this.views[c])));
        } finally {
          release?.();
        }
        post({ type: 'copy', text: toTsv(rows, withHeaders ? shown.map((c) => this.views[c].name) : undefined) });
        const total = range.to - range.from + 1;
        this.setMessage(last < range.to ? `Copied the first ${fmt(MAX_COPY_ROWS)} of ${fmt(total)} selected rows` : `Copied ${fmt(rows.length)} ${rows.length === 1 ? 'row' : 'rows'}`, 'info');
      } else if (active) {
        const { value, complete } = await this.fullValue(active.row, active.col);
        const view = this.views[active.col];
        const text = value === null ? '' : view.kind === 'boolean' ? view.format(value) : view.plain(value);
        post({ type: 'copy', text: withHeaders ? toTsv([[text]], [view.name]) : text });
        this.setMessage(complete ? 'Copied cell' : t('Copied the first {0} characters of the cell', fmt(this.settings.maxCellChars)), 'info');
      }
    } catch (error) {
      this.setMessage(t('Could not copy: {0}', describe(error)), 'error');
    }
  }

  // ---- value panel ----

  togglePeek(open: boolean): void {
    if (open) this.openPeek();
    else this.closePeek();
  }

  private openPeek(): void {
    if (!this.grid) return;
    this.peekOpen = true;
    this.ui.peek.hidden = false;
    this.peekResizer.show();
    this.ui.peekButton.setAttribute('aria-pressed', 'true');
    void this.refreshPeek();
  }

  /** The panel's Hex/Text button: there for binary columns only, and it offers the other way of reading. */
  private syncPeekMode(view: ColumnView): void {
    const { peekMode } = this.ui;
    peekMode.hidden = view.binaryMode === undefined;
    const label = peekMode.querySelector('.dbx-tool-label');
    if (label) label.textContent = view.binaryMode === 'text' ? t('Show as hex') : t('Show as text');
    peekMode.title = view.binaryMode === 'text' ? t('Show this binary column as hexadecimal') : t('Show this binary column as text where it holds text');
  }

  private toggleBinaryMode(col: number): void {
    const view = this.views[col];
    if (view?.binaryMode === undefined) return;
    this.setBinaryMode(col, view.binaryMode === 'text' ? 'hex' : 'text');
  }

  /** Switches a binary column between its text and its hexadecimal; remembered with the page. */
  private setBinaryMode(col: number, mode: BinaryMode): void {
    const view = this.views[col];
    if (!view || view.binaryMode === undefined || view.binaryMode === mode) return;
    view.setBinaryMode(mode);
    const saved = (this.saved.binary ??= {});
    if (mode === 'hex') saved[view.name] = mode;
    else delete saved[view.name];
    this.grid?.refreshAll();
    if (this.peekOpen) void this.refreshPeek();
    this.saveNow();
  }

  private closePeek(refocus = true): void {
    if (!this.peekOpen && this.ui.peek.hidden) return;
    this.peekOpen = false;
    this.peekToken++;
    this.ui.peek.hidden = true;
    this.peekResizer.hide();
    this.ui.peekButton.setAttribute('aria-pressed', 'false');
    if (refocus) this.grid?.focus();
  }

  private schedulePeek(): void {
    if (!this.peekOpen) return;
    window.clearTimeout(this.peekTimer);
    this.peekTimer = window.setTimeout(() => void this.refreshPeek(), PEEK_DELAY_MS);
  }

  private async refreshPeek(): Promise<void> {
    const { ui } = this;
    const active = this.grid?.activeCell();
    const token = ++this.peekToken;
    ui.peekNote.textContent = '';
    ui.peekBody.classList.remove('dbx-null');
    ui.peekMode.hidden = true;
    if (!active) {
      ui.peekTitle.textContent = t('Value');
      ui.peekBody.textContent = t('Select a cell to see its whole value.');
      return;
    }
    const view = this.views[active.col];
    ui.peekTitle.textContent = t('{0} · {1} · row {2}', view.name, view.type, fmt(active.row + 1));
    this.syncPeekMode(view);
    try {
      const { value, complete } = await this.fullValue(active.row, active.col);
      if (token !== this.peekToken) return;
      if (value === null) {
        ui.peekBody.textContent = t('NULL');
        ui.peekBody.classList.add('dbx-null');
      } else {
        const content = peekContent(value, view);
        ui.peekBody.textContent = content.text;
        ui.peekNote.textContent = content.note;
      }
      if (!complete) ui.peekNote.textContent = t('Cut at {0} characters: this table has no key to read the rest by.', fmt(this.settings.maxCellChars));
    } catch (error) {
      if (token === this.peekToken) ui.peekBody.textContent = t('Could not read the value: {0}', describe(error));
    }
  }

  // ---- go to row ----

  private openGoto(): void {
    const { gotoBox, gotoInput } = this.ui;
    if (!this.grid) return;
    if (gotoBox.hidden) {
      gotoBox.hidden = false;
      gotoInput.value = '';
      gotoInput.removeAttribute('aria-invalid');
      const { value, exact } = this.counter.state;
      gotoInput.placeholder = t('Row number, 1 to {0}{1}', exact ? '' : '~', fmt(value));
    }
    gotoInput.focus();
    gotoInput.select();
  }

  private closeGoto(refocus = true): void {
    if (this.ui.gotoBox.hidden) return;
    this.ui.gotoBox.hidden = true;
    if (refocus) this.grid?.focus();
  }

  private submitGoto(): void {
    const { gotoInput } = this.ui;
    const row = parseRowNumber(gotoInput.value, this.counter.state.value);
    if (row === undefined || !this.grid) {
      gotoInput.setAttribute('aria-invalid', 'true');
      return;
    }
    this.closeGoto();
    this.grid.setActive(row, this.grid.activeCell()?.col ?? 0, 'center');
  }

  // ---- status ----

  private updateFooter(): void {
    const { value, exact } = this.counter.state;
    const { footerRows, footerView, footerPos, footerPending } = this.ui;
    const filter = this.view.filter.trim();
    footerRows.textContent = exact ? `${fmt(value)} ${value === 1 ? 'row' : 'rows'}` : `~${fmt(value)} rows`;
    footerRows.title = exact ? '' : filter === '' ? t('Estimated from table statistics. Use "Count rows" for the exact number.') : t('Not counted yet. Use "Count rows" for the exact number.');
    const { sort } = this.view;
    footerView.textContent = [sort.length > 0 ? t('Sorted by {0}', sort.map((s) => `${s.column} ${s.desc ? '▼' : '▲'}`).join(', ')) : '', filter === '' ? '' : t('Filtered')].filter(Boolean).join(' · ');
    footerView.title = [sort.length > 0 ? sortSummary(sort) : '', filter === '' ? '' : t('only rows where {0}', filter)].filter(Boolean).join('; ');
    const active = this.grid?.activeCell();
    const parts: string[] = [];
    if (active) parts.push(t('Row {0}', fmt(active.row + 1)), this.views[active.col]?.name ?? '');
    if (this.selection) parts.push(t('{0} selected', fmt(this.selection.to - this.selection.from + 1)));
    footerPos.textContent = parts.filter(Boolean).join(' · ');
    const pending = this.edits.pending;
    footerPending.textContent = pending > 0 ? t('{0} pending {1}', fmt(pending), t(pending === 1 ? 'change' : 'changes')) : '';
  }

  private updateCountButton(): void {
    const { count, countIcon } = this.ui;
    count.disabled = this.counter.state.exact || this.counting;
    countIcon.className = this.counting ? 'codicon codicon-loading codicon-modifier-spin' : 'codicon codicon-symbol-numeric';
  }

  private updateEmpty(): void {
    const { exact, value } = this.counter.state;
    if (exact && value === 0 && this.table && this.edits.changes.insertCount === 0) this.showOverlay('empty');
    else if (this.overlayKind === 'empty') this.hideOverlay();
  }

  /** Rows are being waited for. */
  private setBusy(on: boolean): void {
    this.busyWindows = on;
    this.refreshBusy();
  }

  private refreshBusy(): void {
    const on = this.busyWindows || this.switching !== undefined;
    this.ui.busy.hidden = !on;
    if (!on) return;
    this.ui.busyText.textContent = this.switching ? (this.switching === 'sorting' ? t('Sorting…') : t('Filtering…')) : this.positioning === 'building' ? t('Preparing fast positioning…') : t('Loading…');
  }

  private setMessage(text: string, kind: 'info' | 'error'): void {
    window.clearTimeout(this.messageTimer);
    const shown = t(text);
    this.ui.message.textContent = shown;
    this.ui.message.className = `dbx-message dbx-${kind}`;
    this.ui.message.title = shown;
    if (kind === 'info') this.messageTimer = window.setTimeout(() => this.clearMessage(), MESSAGE_MS);
  }

  /** Errors stay until something else happens (unlike notes, which fade); this is that something. */
  private clearError(): void {
    if (this.ui.message.classList.contains('dbx-error')) this.clearMessage();
  }

  private clearMessage(): void {
    window.clearTimeout(this.messageTimer);
    this.ui.message.textContent = '';
    this.ui.message.className = 'dbx-message';
    this.ui.message.title = '';
  }

  private showOverlay(kind: OverlayKind, detail = '', errorKind: ErrorKind = 'other'): void {
    const box = this.ui.overlay;
    box.textContent = '';
    box.className = kind === 'empty' ? 'dbx-overlay dbx-quiet' : 'dbx-overlay';
    box.hidden = false;
    this.overlayKind = kind;
    const retry = (label: string) => {
      const button = el('button', 'dbx-tool dbx-primary', t(label));
      button.type = 'button';
      button.dataset.action = 'overlay';
      button.addEventListener('click', () => {
        post({ type: 'reconnect' });
        this.showOverlay('loading');
      });
      return button;
    };
    switch (kind) {
      case 'loading':
        box.append(icon('loading codicon-modifier-spin'), el('div', 'dbx-ov-title', t('Opening table…')));
        break;
      case 'failed': {
        box.append(icon('error'), el('div', 'dbx-ov-title', t('Could not open the table')), el('div', 'dbx-ov-detail', detail));
        const hint = ERROR_HINT[errorKind];
        if (hint) box.append(el('div', '', hint));
        box.append(retry('Retry'));
        break;
      }
      case 'closed':
        box.append(icon('debug-disconnect'), el('div', 'dbx-ov-title', t('The connection was closed')), el('div', 'dbx-ov-detail', detail), retry('Reconnect'));
        break;
      case 'empty':
        box.append(icon('info'), el('div', '', this.view.filter.trim() === '' ? t('This table has no rows.') : t('No row meets the filter.')));
        break;
    }
    const button = box.querySelector('button');
    if (button && kind !== 'empty') button.focus();
  }

  private hideOverlay(): void {
    this.ui.overlay.hidden = true;
    this.ui.overlay.textContent = '';
    this.overlayKind = undefined;
  }

  // ---- state that outlives the page ----

  private rememberPosition(): void {
    if (!this.grid) return;
    this.saved.top = this.grid.topRow();
    this.saved.active = this.grid.activeCell();
  }

  /** What the person chose (a sort, a filter, the columns) is kept at once: it must still be there when the page is thrown away a moment later. */
  private saveNow(): void {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = 0;
    this.rememberPosition();
    this.persist();
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = 0;
      this.rememberPosition();
      this.persist();
    }, SAVE_DELAY_MS);
  }

  /** Keeps the state with the page (it survives the page being rebuilt), and tells the host what is worth keeping for the table's next visit. */
  private persist(): void {
    vscode.setState(this.saved);
    const kept = this.subset();
    if (kept === this.remembered) return;
    this.remembered = kept;
    post({ type: 'remember', state: JSON.parse(kept) });
  }

  /** What outlives the tab: how the table is looked at, not where the person was in it. */
  private subset(): string {
    const { widths, view, layout, filterOpen, binary, frozen, peekHeight } = this.saved;
    return JSON.stringify({ widths, view, layout, filterOpen, binary, frozen, peekHeight });
  }

  // ---- wiring ----

  private wire(): void {
    const { ui } = this;
    ui.refresh.addEventListener('click', () => {
      this.rememberPosition();
      this.setMessage('Refreshing…', 'info');
      post({ type: 'refresh' });
    });
    ui.goto.addEventListener('click', () => this.openGoto());
    ui.count.addEventListener('click', () => void this.countRows());
    ui.filter.addEventListener('click', () => this.toggleFilter());
    ui.columns.addEventListener('click', () => this.toggleColumns());
    ui.exportCsv.addEventListener('click', () => this.requestExport());
    ui.copy.addEventListener('click', () => void this.copy(false));
    ui.peekButton.addEventListener('click', () => (this.peekOpen ? this.closePeek() : this.openPeek()));
    ui.peekClose.addEventListener('click', () => this.closePeek());
    ui.peekMode.addEventListener('click', () => {
      const col = this.grid?.activeCell()?.col;
      if (col !== undefined) this.toggleBinaryMode(col);
    });
    ui.addRow.addEventListener('click', () => void this.edits.addRow());
    ui.deleteRow.addEventListener('click', () => void this.edits.deleteRows());
    ui.setNull.addEventListener('click', () => this.edits.setNull());
    ui.setDefault.addEventListener('click', () => this.edits.setDefault());
    ui.previewSql.addEventListener('click', () => post({ type: 'preview' }));
    ui.save.addEventListener('click', () => post({ type: 'save' }));
    ui.discard.addEventListener('click', () => post({ type: 'revert' }));
    // Ctrl+V on a selected cell: VS Code runs the paste and the page gets the text here.
    document.addEventListener('paste', (e) => {
      if (this.grid?.isEditing() || (e.target instanceof Element && e.target.closest('input, textarea'))) return;
      const text = e.clipboardData?.getData('text/plain');
      if (text !== undefined && this.edits.paste(text)) e.preventDefault();
    });
    ui.peekCopy.addEventListener('click', () => {
      const text = ui.peekBody.classList.contains('dbx-null') ? '' : (ui.peekBody.textContent ?? '');
      post({ type: 'copy', text });
      this.setMessage('Copied value', 'info');
    });
    ui.gotoInput.addEventListener('input', () => ui.gotoInput.removeAttribute('aria-invalid'));
    ui.gotoInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.submitGoto();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closeGoto();
      }
    });
    ui.gotoInput.addEventListener('blur', () => window.setTimeout(() => !ui.gotoBox.contains(document.activeElement) && this.closeGoto(false), 100));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.peekOpen && !e.defaultPrevented) {
        const target = e.target instanceof Element ? e.target : null;
        if (!target?.closest('input, textarea, select, [contenteditable="true"]')) {
          e.preventDefault();
          this.closePeek();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        this.openGoto();
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        this.openFilter();
      }
    });
    window.addEventListener('error', (e) => {
      if (!/^ResizeObserver loop/.test(e.message)) post({ type: 'log', message: t('Unhandled error: {0}', e.message) }); // that one is a harmless browser notice
    });
    window.addEventListener('unhandledrejection', (e) => post({ type: 'log', message: t('Unhandled rejection: {0}', describe(e.reason)) }));
  }

  // ---- test surface ----

  probe(): Record<string, unknown> {
    const { grid, store, ui } = this;
    const [first, last] = grid ? grid.visibleRange() : [-1, -1];
    // the columns that are shown, in the order they are shown
    const shown = grid ? grid.layout() : this.views.map((_, i) => i);
    const cells: string[][] = [];
    if (grid && store && first >= 0) {
      for (let r = first; r <= Math.min(last, first + 59); r++) {
        cells.push(
          shown.map((c) => {
            const raw = this.edits.displayRaw(r, c); // what the grid shows: pending values over the loaded ones
            return raw === undefined ? '…' : raw === null ? 'NULL' : this.views[c].format(raw);
          }),
        );
      }
    }
    const overlays: { row: number; state?: string; edited: number[]; problem?: string }[] = [];
    if (grid && first >= 0) {
      for (let r = first; r <= Math.min(last, first + 59); r++) {
        const overlay = this.edits.rowOverlay(r);
        if (overlay) overlays.push({ row: r, state: overlay.state, edited: [...(overlay.cells?.keys() ?? [])], problem: overlay.problem });
      }
    }
    const heap = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
    return {
      table: this.table ? `${this.table.schema}.${this.table.name}` : null,
      rowCount: { ...this.counter.state },
      columns: shown.map((c) => this.views[c].name),
      allColumns: this.views.map((view) => view.name),
      view: { sort: this.view.sort, filter: this.view.filter, pending: this.viewPending(), switching: this.switching ?? null },
      positioning: this.positioning,
      saved: this.saved,
      layout: { order: this.layout.order, hidden: this.layout.hidden },
      headers: [...document.querySelectorAll<HTMLElement>('.dbx-hcell')].map((h) => ({ name: h.querySelector('.dbx-hname')?.textContent ?? '', sort: h.getAttribute('aria-sort'), mark: h.querySelector('.dbx-sortmark')?.textContent ?? '', index: h.getAttribute('aria-colindex') })),
      filterBar: { open: this.filterBar.isOpen, text: this.filterBar.text, error: this.filterBar.errorText, pressed: ui.filter.getAttribute('aria-pressed') },
      menu: { open: this.menu.isOpen, items: this.menu.items() },
      columnsPanel: { open: this.columnsPanel.isOpen, rows: this.columnsPanel.rows() },
      widths: grid?.columnWidths() ?? [],
      topRow: grid?.topRow() ?? 0,
      visible: [first, last],
      loading: grid?.hasLoadingCells() ?? false,
      drawn: grid?.isDrawn() ?? false,
      renders: grid?.drawState().renders ?? 0,
      opens: this.opens,
      pending: this.inflight,
      timing: { firstWindowMs: this.firstWindowMs, firstQueryMs: this.firstQueryMs },
      active: grid?.activeCell() ?? null,
      selected: this.selection,
      cells,
      edit: {
        editable: this.edits.editable,
        pending: this.edits.pending,
        inserts: this.edits.changes.insertCount,
        editing: grid?.isEditing() ?? false,
        editorText: grid?.editorText() ?? null,
        editGroupHidden: ui.editGroup.hidden,
        save: ui.saveLabel.textContent,
        enabled: { add: !ui.addRow.disabled, delete: !ui.deleteRow.disabled, null: !ui.setNull.disabled, default: !ui.setDefault.disabled, save: !ui.save.disabled },
      },
      overlays,
      footer: { rows: ui.footerRows.textContent, view: ui.footerView.textContent, position: ui.footerPos.textContent, pending: ui.footerPending.textContent, message: ui.message.textContent, busy: !ui.busy.hidden },
      overlay: this.overlayKind ?? null,
      banner: ui.banner.hidden ? null : ui.banner.textContent,
      title: ui.title.textContent,
      peek: { open: this.peekOpen, title: ui.peekTitle.textContent, note: ui.peekNote.textContent, body: ui.peekBody.textContent, height: ui.peek.hidden ? 0 : Math.round(ui.peek.getBoundingClientRect().height) },
      overlayText: ui.overlay.hidden ? null : ui.overlay.textContent,
      goto: { open: !ui.gotoBox.hidden, invalid: ui.gotoInput.getAttribute('aria-invalid') === 'true' },
      a11y: {
        grids: document.querySelectorAll('[role="grid"]').length,
        headers: document.querySelectorAll('[role="columnheader"]').length,
        gridcells: document.querySelectorAll('[role="gridcell"]').length,
        rowcount: grid?.root.getAttribute('aria-rowcount') ?? null,
        colcount: grid?.root.getAttribute('aria-colcount') ?? null,
        activedescendant: grid?.root.getAttribute('aria-activedescendant') ?? null,
      },
      countDisabled: ui.count.disabled,
      nodes: document.getElementsByTagName('*').length,
      domCells: document.querySelectorAll('.dbx-cell').length,
      heapMB: heap === undefined ? null : Math.round(heap / 1e5) / 10,
    };
  }
}

new Viewer(document.getElementById('app')!);
