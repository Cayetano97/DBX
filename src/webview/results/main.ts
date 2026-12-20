// The results page: the run of a SQL editor as tabs (one per result set, then the messages) over the same grid the table
// viewer uses, fed by windows from the host while rows are still arriving, with a status line and a value panel.
import '../table/table.css';
import './results.css';
import { followTheme } from '../theme.ts';
import { applyEvent, describeRun, finishRun, firstTab, formatDuration, type RunModel, type SetModel } from '../../sql/model.ts';
import type { FromResults, ResultsCallMessage, ResultsCallName, ResultsCalls, ResultsState, ToResults } from '../../sql/protocol.ts';
import type { QueryEvent, RunSummary, SortKey } from '../../worker/protocol.ts';
import { describe, el, fmt, icon, makeMeasure, tool } from '../dom.ts';
import { t } from '../i18n.ts';
import { peekContent } from '../peek.ts';
import { PeekResizer } from '../peekResize.ts';
import { Grid, type GridColumn } from '../grid/grid.ts';
import { MAX_COPY_ROWS, toTsv } from '../table/copy.ts';
import { autosizeWidths, columnView, isTruncated, type BinaryMode, type ColumnView } from '../table/format.ts';
import { clickSort, sortMarks } from '../table/sort.ts';
import { WINDOW_ROWS, WindowStore, type WindowReply } from '../table/store.ts';
import { runTest, type TestSurface } from '../table/testHooks.ts';
import { ChartPanel } from '../chart/panel.ts';
import type { ChartConfig } from '../../chart/model.ts';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };

const vscode = acquireVsCodeApi();
followTheme();
const post = (message: FromResults): void => vscode.postMessage(message);

const ROW_HEIGHT = 22;
const HEADER_HEIGHT = 26;
const AUTOSIZE_ROWS = 100;
const MESSAGE_MS = 4000;
const SAVE_DELAY_MS = 250;
const PEEK_DELAY_MS = 120;
const FIND_DELAY_MS = 250;
/** How many results keep the way they were sorted or filtered while the page lives. */
const MAX_SHAPES = 24;
const TICK_MS = 200;

type Tab = number | 'messages';

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** How a result is looked at: sorted (a column is named by its position, names can repeat) and kept to the rows with a text. */
interface Shape {
  sort: SortKey[];
  find: string;
}

/** What survives the page being thrown away and rebuilt (the panel was hidden, or VS Code reloaded). */
interface Saved {
  doc?: string;
  run?: number;
  tab?: Tab;
  /** The tab was chosen by the user, not picked by the page as results arrived. */
  picked?: boolean;
  top?: number;
  widths?: Record<string, number>;
  /** The binary columns set to hexadecimal, as `<result>/<column>` (the others read as text where they hold text). */
  binary?: Record<string, BinaryMode>;
  /** The chart is shown instead of the grid, and the settings of the chart of each result (by its columns). */
  chart?: boolean;
  charts?: Record<string, ChartConfig>;
  /** The results that are sorted or filtered, by `<editor>|<run>|<result>`. */
  shapes?: Record<string, Shape>;
  /** The height the value panel was dragged to, when the person changed it. */
  peekHeight?: number;
}

interface Ui {
  status: HTMLElement;
  statusIcon: HTMLElement;
  cancel: HTMLButtonElement;
  copy: HTMLButtonElement;
  exportButton: HTMLButtonElement;
  chartButton: HTMLButtonElement;
  peekButton: HTMLButtonElement;
  find: HTMLInputElement;
  title: HTMLElement;
  tabs: HTMLElement;
  banner: HTMLElement;
  body: HTMLElement;
  gridHost: HTMLElement;
  messages: HTMLElement;
  empty: HTMLElement;
  peek: HTMLElement;
  peekResize: HTMLElement;
  peekTitle: HTMLElement;
  peekNote: HTMLElement;
  peekBody: HTMLElement;
  peekCopy: HTMLButtonElement;
  peekMode: HTMLButtonElement;
  peekClose: HTMLButtonElement;
  footerRows: HTMLElement;
  footerPos: HTMLElement;
  footerNote: HTMLElement;
  message: HTMLElement;
}

function buildUi(root: HTMLElement): Ui {
  root.textContent = '';
  const statusIcon = icon('circle-outline');
  const status = el('span', 'dbx-r-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const cancel = tool('debug-stop', 'Cancel', 'Stop the query that is running', 'cancel');
  cancel.hidden = true;
  const copy = tool('copy', 'Copy', 'Copy the selection (Ctrl+C); Ctrl+Shift+C adds the column names', 'copy');
  const exportButton = tool('export', 'Export', 'Write this result to a file: CSV, Excel, JSON or SQL', 'export');
  const chartButton = tool('graph', 'Chart', 'Draw this result as a chart', 'chart');
  chartButton.setAttribute('aria-pressed', 'false');
  const peekButton = tool('eye', 'Value', 'Show the whole value of the selected cell (Alt+Enter)', 'peek');
  peekButton.setAttribute('aria-pressed', 'false');
  const find = el('input', 'dbx-input dbx-r-find');
  find.type = 'search';
  find.placeholder = t('Filter rows');
  find.title = t('Keep the rows that have this text in any cell (Ctrl+F)');
  find.setAttribute('aria-label', t('Filter rows'));
  find.dataset.action = 'find';
  find.hidden = true;
  const title = el('div', 'dbx-title');
  const bar = el('div', 'dbx-toolbar');
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', t('Query results'));
  const state = el('span', 'dbx-r-state');
  state.append(statusIcon, status);
  bar.append(state, cancel, el('span', 'dbx-sep'), copy, exportButton, chartButton, peekButton, find, title);

  const tabs = el('div', 'dbx-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', t('Results'));

  const banner = el('div', 'dbx-banner');
  banner.setAttribute('role', 'note');
  banner.hidden = true;

  const gridHost = el('div', 'dbx-gridhost');
  const messages = el('div', 'dbx-messages');
  messages.hidden = true;
  messages.tabIndex = 0;
  const empty = el('div', 'dbx-overlay dbx-quiet');
  empty.hidden = true;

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

  const body = el('div', 'dbx-body');
  body.append(gridHost, messages, empty, peek);

  const footerRows = el('span', 'dbx-foot-rows');
  const footerPos = el('span', 'dbx-foot-pos');
  const footerNote = el('span', 'dbx-foot-note');
  const message = el('span', 'dbx-message');
  message.setAttribute('role', 'status');
  message.setAttribute('aria-live', 'polite');
  const footer = el('div', 'dbx-footer');
  footer.append(footerRows, footerPos, footerNote, message);

  root.append(bar, tabs, banner, body, footer);
  return { status, statusIcon, cancel, copy, exportButton, chartButton, peekButton, find, title, tabs, banner, body, gridHost, messages, empty, peek, peekResize, peekTitle, peekNote, peekBody, peekCopy, peekMode, peekClose, footerRows, footerPos, footerNote, message };
}

const STATUS_ICON = { running: 'loading codicon-modifier-spin', done: 'check', failed: 'error', cancelled: 'circle-slash' } as const;

class ResultsViewer implements TestSurface {
  grid: Grid | undefined;
  store: WindowStore | undefined;
  private state: ResultsState | undefined;
  private tab: Tab | undefined;
  private views: ColumnView[] = [];
  private readonly ui: Ui;
  private readonly pending = new Map<number, Pending>();
  private readonly tabEls = new Map<Tab, { button: HTMLButtonElement; count: HTMLElement }>();
  private nextId = 1;
  /** Bumps whenever a run is shown afresh, so answers meant for the previous one are ignored. */
  private generation = 0;
  private inflight = 0;
  private selection: { from: number; to: number } | null = null;
  private saved: Saved;
  private saveTimer = 0;
  private tick = 0;
  private fixedWidth = new Set<number>();
  private firstWindow = false;
  /** The user chose a tab: results arriving later do not take it away. */
  private picked = false;
  private cancelling = false;
  private peekOpen = false;
  /** How many rows the result on show has through its sort and filter (nothing when it is shown as it came). */
  private viewRows: number | undefined;
  private findTimer = 0;
  /** Sorts or filters that are being made by the worker. */
  private viewing = 0;
  private peekTimer = 0;
  private peekToken = 0;
  private messageTimer = 0;
  /** How many times the host has sent a whole state: tests wait for a reload by watching it. */
  private states = 0;
  private readonly chart: ChartPanel;
  private readonly peekResizer: PeekResizer;

  constructor(root: HTMLElement) {
    this.ui = buildUi(root);
    this.saved = (vscode.getState() as Saved | undefined) ?? {};
    this.peekResizer = new PeekResizer(this.ui.body, this.ui.peekResize, {
      height: () => this.saved.peekHeight,
      remember: (height) => {
        this.saved.peekHeight = height;
        this.persist();
      },
    });
    this.chart = new ChartPanel(this.ui.body, {
      rows: async (start, count) => {
        const run = this.run;
        if (!run || typeof this.tab !== 'number') return [];
        return (await this.call('rows', { run: run.id, set: this.tab, start, count, viewed: this.viewRows !== undefined })).rows;
      },
      save: (file) => post({ type: 'save', ...file }),
      copy: (text, what) => post({ type: 'copy', text, what } as FromResults),
      remember: (config) => {
        (this.saved.charts ??= {})[this.chartKey()] = config;
        this.persist();
      },
    });
    this.wire();
    window.addEventListener('message', (event: MessageEvent<ToResults>) => this.onMessage(event.data));
    this.showEmpty('Run a query with Ctrl+Enter (the selection, or the statement at the cursor) or Ctrl+Shift+Enter (everything).');
    post({ type: 'ready' });
  }

  // ---- host conversation ----

  private onMessage(m: ToResults): void {
    switch (m.type) {
      case 'state':
        this.states++;
        this.setState(m.state);
        break;
      case 'event':
        if (this.matches(m.doc, m.run)) this.onEvent(m.event);
        break;
      case 'end':
        if (this.matches(m.doc, m.run)) this.onEnd(m.summary);
        break;
      case 'reply': {
        const entry = this.pending.get(m.id);
        if (!entry) break;
        this.pending.delete(m.id);
        if (m.ok) entry.resolve(m.result);
        else entry.reject(new Error(m.error));
        break;
      }
      case 'test':
        void this.runTest(m.id, m.op, m.args);
        break;
    }
  }

  private matches(doc: string, run: number): boolean {
    return this.state?.doc === doc && this.state.run?.id === run;
  }

  private call<K extends ResultsCallName>(name: K, params: ResultsCalls[K]['params']): Promise<ResultsCalls[K]['result']> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      post({ type: 'call', id, call: name, ...params } as ResultsCallMessage);
    });
  }

  private async runTest(id: number, op: string, args?: Record<string, unknown>): Promise<void> {
    try {
      post({ type: 'test-result', id, ok: true, result: await runTest(this, op, args) });
    } catch (error) {
      post({ type: 'test-result', id, ok: false, result: describe(error) });
    }
  }

  // ---- showing a run ----

  private get run(): RunModel | undefined {
    return this.state?.run;
  }

  private setState(state: ResultsState): void {
    this.rememberPosition();
    this.teardown();
    this.state = state;
    this.picked = false;
    this.cancelling = false;
    this.ui.title.textContent = [state.connection, state.environment ? `[${state.environment}]` : undefined, state.title].filter(Boolean).join(' · ');
    this.ui.title.title = this.ui.title.textContent;
    const run = state.run;
    this.renderTabs();
    this.updateStatus();
    this.ui.find.hidden = true;
    if (!run) {
      this.tab = undefined;
      this.showEmpty(state.doc === null ? 'Run a query with Ctrl+Enter (the selection, or the statement at the cursor) or Ctrl+Shift+Enter (everything).' : 'Nothing has run in this editor yet.');
      return;
    }
    // The same run shown again keeps the tab the user chose; one the page picked itself is picked afresh.
    const same = this.saved.doc === state.doc && this.saved.run === run.id;
    const restored = same && this.saved.picked ? this.saved.tab : undefined;
    const wanted = restored !== undefined && (restored === 'messages' || run.sets[restored]) ? restored : firstTab(run);
    this.picked = restored !== undefined;
    this.selectTab(wanted, true);
    if (run.status === 'running') this.startTick();
  }

  private teardown(): void {
    this.store?.dispose(); // first: its generation check makes it ignore the rejections below
    this.grid?.destroy();
    this.store = undefined;
    this.grid = undefined;
    this.generation++;
    for (const entry of this.pending.values()) entry.reject(new Error('The results were replaced'));
    this.pending.clear();
    this.inflight = 0;
    window.clearInterval(this.tick);
    window.clearTimeout(this.peekTimer);
    this.tick = 0;
    this.selection = null;
    this.closePeek(false);
  }

  private onEvent(event: QueryEvent): void {
    const run = this.run!;
    applyEvent(run, event);
    switch (event.kind) {
      case 'statement':
      case 'statement-done':
        this.updateStatus();
        if (this.tab === 'messages') this.renderMessages();
        break;
      case 'columns':
        this.addTab(event.set);
        if (!this.picked && run.sets.length === 1) this.selectTab(event.set, true);
        break;
      case 'types':
        if (this.tab === event.set) this.views.forEach((view, i) => ((view.type = event.columns[i]?.type ?? view.type), (view.title = `${view.name} · ${view.type}`)));
        break;
      case 'rows':
      case 'set-done':
        this.updateTabCount(event.set);
        if (this.tab === event.set) this.growSet(run.sets[event.set]);
        // the chart is drawn when the rows are all there (or from what has come, when it is switched on while they arrive)
        if (event.kind === 'set-done' && this.tab === event.set && this.saved.chart) this.applyChart();
        if (event.kind === 'set-done' && this.tab === event.set) this.syncFind(run.sets[event.set]);
        this.updateStatus();
        break;
      case 'message':
        this.updateTabCount('messages');
        if (this.tab === 'messages') this.renderMessages();
        break;
    }
  }

  private onEnd(summary: RunSummary): void {
    const run = this.run!;
    finishRun(run, summary);
    window.clearInterval(this.tick);
    this.tick = 0;
    this.cancelling = false;
    this.updateStatus();
    this.updateTabCount('messages');
    this.tabEls.get('messages')?.button.classList.toggle('dbx-failed', summary.status === 'failed');
    if (summary.status === 'failed' && !this.picked && (this.tab === undefined || this.tab === 'messages' || run.sets[this.tab as number]?.rows === 0)) this.selectTab('messages', true);
    else if (this.tab === 'messages') this.renderMessages();
    this.updateFooter();
  }

  // ---- tabs ----

  private renderTabs(): void {
    const { tabs } = this.ui;
    tabs.textContent = '';
    this.tabEls.clear();
    const run = this.run;
    if (!run) return;
    for (const set of run.sets) if (set) this.addTab(set.id);
    this.addMessagesTab();
  }

  private makeTab(id: Tab, label: string): { button: HTMLButtonElement; count: HTMLElement } {
    const button = el('button', 'dbx-tabbtn');
    button.type = 'button';
    button.setAttribute('role', 'tab');
    button.dataset.action = `tab-${id}`;
    const count = el('span', 'dbx-tabcount');
    button.append(el('span', 'dbx-tablabel', label), count);
    button.addEventListener('click', () => {
      this.picked = true;
      this.selectTab(id, false);
    });
    this.tabEls.set(id, { button, count });
    return { button, count };
  }

  private addTab(id: number): void {
    if (this.tabEls.has(id)) return;
    const { button } = this.makeTab(id, `Result ${id + 1}`);
    const messages = this.tabEls.get('messages')?.button;
    if (messages) this.ui.tabs.insertBefore(button, messages);
    else this.ui.tabs.append(button);
    if (!messages) this.addMessagesTab();
    this.updateTabCount(id);
  }

  private addMessagesTab(): void {
    if (this.tabEls.has('messages')) return;
    this.ui.tabs.append(this.makeTab('messages', t('Messages')).button);
    this.updateTabCount('messages');
  }

  private updateTabCount(id: Tab): void {
    const entry = this.tabEls.get(id);
    const run = this.run;
    if (!entry || !run) return;
    if (id === 'messages') {
      const errors = run.messages.filter((m) => m.severity === 'error').length;
      entry.count.textContent = run.messages.length > 0 ? String(run.messages.length) : '';
      entry.button.classList.toggle('dbx-failed', errors > 0);
    } else {
      const set = run.sets[id];
      entry.count.textContent = set ? `${fmt(set.rows)}${set.done ? '' : '…'}` : '';
    }
  }

  private selectTab(tab: Tab, quiet: boolean): void {
    const run = this.run;
    if (!run) return;
    for (const [id, entry] of this.tabEls) {
      entry.button.setAttribute('aria-selected', String(id === tab));
      entry.button.tabIndex = id === tab ? 0 : -1;
      entry.button.classList.toggle('dbx-active', id === tab);
    }
    if (this.tab !== undefined) this.rememberPosition(); // (not while the page is still being given its first state: that would erase what it restores from)
    this.tab = tab;
    this.ui.banner.hidden = true;
    if (tab === 'messages') {
      this.teardownGrid();
      this.ui.find.hidden = true;
      this.ui.gridHost.hidden = true;
      this.ui.empty.hidden = true;
      this.ui.messages.hidden = false;
      this.chart.hide();
      this.renderMessages();
    } else {
      this.ui.messages.hidden = true;
      this.showSet(run.sets[tab]);
      this.applyChart();
    }
    this.ui.chartButton.disabled = tab === 'messages';
    this.updateFooter();
    if (!quiet) this.tabEls.get(tab)?.button.focus();
  }

  // ---- result sets ----

  private teardownGrid(): void {
    this.store?.dispose();
    this.grid?.destroy();
    this.store = undefined;
    this.grid = undefined;
    this.generation++;
    this.inflight = 0;
    this.selection = null;
    this.firstWindow = false;
    this.viewRows = undefined;
    this.closePeek(false);
  }

  /** Shows a result: as it came, or sorted and filtered the way it was last asked (the worker is asked first, and says how many rows are left). */
  private showSet(set: SetModel, focus = true): void {
    this.teardownGrid();
    this.ui.gridHost.hidden = false;
    this.ui.empty.hidden = true;
    this.syncFind(set);
    const shape = set.done ? this.shapeOf(set.id) : undefined;
    if (!shape) {
      this.mountSet(set, undefined, focus);
      return;
    }
    const generation = this.generation;
    this.viewing++;
    this.call('view', { run: this.run!.id, set: set.id, sort: shape.sort.map((s) => ({ col: Number(s.column), desc: s.desc })), find: shape.find })
      .then(({ rows }) => {
        if (generation === this.generation) this.mountSet(set, rows, focus);
      })
      .catch((error) => {
        if (generation !== this.generation) return;
        this.setMessage(t('Could not sort or filter: {0}', describe(error)), 'error');
        this.setShape(set.id, undefined);
        this.syncFind(set);
        this.mountSet(set, undefined, focus);
      })
      .finally(() => this.viewing--);
  }

  private mountSet(set: SetModel, viewRows: number | undefined, focus: boolean): void {
    const cap = this.state!.maxCellChars;
    const shape = this.shapeOf(set.id);
    const total = viewRows ?? set.rows;
    this.viewRows = viewRows;
    this.views = set.columns.map((column) => columnView(column, cap));
    this.fixedWidth.clear();
    this.views.forEach((view, i) => {
      const width = this.saved.widths?.[`${set.id}/${view.name}`];
      if (width) {
        view.width = width;
        this.fixedWidth.add(i);
      }
      if (this.saved.binary?.[`${set.id}/${view.name}`] === 'hex') view.setBinaryMode('hex');
    });
    const generation = this.generation;
    this.store = new WindowStore({
      fetch: (start, count) => this.fetchWindow(set.id, generation, start, count, viewRows !== undefined),
      rowCount: total,
      onChange: () => this.grid?.invalidate(),
      onWindow: () => this.onWindow(),
      onError: (error) => this.setMessage(error.message, 'error'),
    });
    // `v.format` is looked up at each call: a binary column swaps it when it changes between text and hexadecimal.
    const columns: GridColumn[] = this.views.map((v) => ({ name: v.name, width: v.width, align: v.align, format: (raw) => v.format(raw), title: v.title, key: false }));
    this.grid = new Grid(this.ui.gridHost, {
      columns,
      rowCount: total,
      rowHeight: ROW_HEIGHT,
      headerHeight: HEADER_HEIGHT,
      label: t('Result {0}', set.id + 1),
      getCell: (row, col) => this.store?.getCell(row, col),
      onViewport: (first, last) => {
        if (this.store && this.store.rowCount > 0) this.store.want(first, Math.min(last, this.store.rowCount - 1));
        this.scheduleSave();
      },
      onActive: () => {
        this.updateFooter();
        this.scheduleSave();
        this.schedulePeek();
      },
      onSelection: (range) => {
        this.selection = range;
        this.updateFooter();
      },
      onCopy: (withHeaders) => void this.copy(withHeaders),
      onActivate: (row, col) => {
        this.grid?.setActive(row, col, false);
        this.openPeek();
      },
      onKeyDown: (e) => {
        if (e.key === 'Escape' && this.peekOpen) {
          this.closePeek();
          return true;
        }
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f' && !this.ui.find.hidden && !this.ui.find.disabled) {
          this.ui.find.focus();
          this.ui.find.select();
          e.preventDefault();
          return true;
        }
        if (e.key === 'Enter' && e.altKey) {
          this.openPeek();
          e.preventDefault();
          return true;
        }
        return false;
      },
      onColumnResized: (col, width) => this.setWidth(set.id, col, width),
      onAutosize: (col) => this.autosizeColumn(set.id, col),
      onHeaderClick: (col, e) => this.sortClick(col, e),
    });
    this.grid.setSortMarks(sortMarks(shape?.sort ?? [], (column) => Number(column)));
    this.updateBanner(set);
    this.updateEmpty(set);
    if (total > 0) {
      const { top } = this.saved;
      if (top && this.saved.tab === set.id && this.saved.doc === this.state?.doc && this.saved.run === this.run?.id) this.grid.scrollToRow(top);
      this.grid.setActive(0, 0, false);
    }
    if (focus) this.grid.focus();
    this.updateFooter();
    // A chart of the result follows the sort and filter too: it is read again through the view.
    if (this.saved.chart) this.applyChart();
  }

  // ---- sorting and filtering a result ----

  private shapeKey(set: number): string {
    return `${this.state?.doc ?? ''}|${this.run?.id ?? ''}|${set}`;
  }

  private shapeOf(set: number): Shape | undefined {
    return this.saved.shapes?.[this.shapeKey(set)];
  }

  /** Remembers how a result is looked at (with nothing to remember, it is put back as it came). */
  private setShape(set: number, shape: Shape | undefined): void {
    const shapes = (this.saved.shapes ??= {});
    const key = this.shapeKey(set);
    delete shapes[key];
    if (shape && (shape.sort.length > 0 || shape.find.trim() !== '')) {
      // what an earlier run of the same editor kept is of no use now
      const own = `${this.state?.doc ?? ''}|`;
      for (const old of Object.keys(shapes)) if (old.startsWith(own) && !old.startsWith(`${own}${this.run?.id ?? ''}|`)) delete shapes[old];
      shapes[key] = shape;
      const keys = Object.keys(shapes);
      for (const old of keys.slice(0, Math.max(0, keys.length - MAX_SHAPES))) delete shapes[old];
    }
    this.persist();
  }

  private currentSet(): SetModel | undefined {
    return typeof this.tab === 'number' ? this.run?.sets[this.tab] : undefined;
  }

  /** Sorts or filters the result on show differently; the grid is built again, from the top. */
  private changeShape(shape: Shape, focus: boolean): void {
    const set = this.currentSet();
    if (!set) return;
    if (!set.done) {
      this.setMessage('Wait for all the rows to arrive to sort or filter them.', 'info');
      return;
    }
    this.setShape(set.id, shape);
    this.saved.top = 0;
    this.showSet(set, focus);
  }

  private sortClick(col: number, e: MouseEvent): void {
    const set = this.currentSet();
    if (!set) return;
    const shape = this.shapeOf(set.id) ?? { sort: [], find: '' };
    this.changeShape({ ...shape, sort: clickSort(shape.sort, String(col), e.shiftKey) }, true);
  }

  private applyFind(): void {
    window.clearTimeout(this.findTimer);
    const set = this.currentSet();
    if (!set || !set.done) return;
    const shape = this.shapeOf(set.id) ?? { sort: [], find: '' };
    const text = this.ui.find.value;
    if (shape.find === text) return;
    this.changeShape({ ...shape, find: text }, false);
  }

  /** The filter box belongs to the result tabs, and waits for all the rows to be there. */
  private syncFind(set: SetModel): void {
    const { find } = this.ui;
    find.hidden = false;
    find.disabled = !set.done;
    if (document.activeElement !== find) find.value = this.shapeOf(set.id)?.find ?? '';
  }

  /** Test surface: types into the filter box and applies it at once. */
  find(text: string): void {
    this.ui.find.value = text;
    this.applyFind();
  }

  viewPending(): boolean {
    return this.viewing > 0;
  }

  /** The set has more rows (or is now complete): the grid and the windows that were loaded short follow. */
  private growSet(set: SetModel): void {
    const { grid, store } = this;
    if (!grid || !store) return;
    // a result that is sorted or filtered is complete: it does not grow
    if (this.viewRows === undefined && set.rows !== store.rowCount) {
      store.rowCount = set.rows;
      grid.setRowCount(set.rows);
      store.refreshPartial();
      const [first, last] = grid.visibleRange();
      if (first >= 0) store.want(first, Math.min(last, set.rows - 1));
      if (!grid.activeCell() && set.rows > 0) grid.setActive(0, 0, false);
    }
    this.updateBanner(set);
    this.updateEmpty(set);
    this.updateFooter();
  }

  private updateBanner(set: SetModel): void {
    const { banner } = this.ui;
    if (!set.truncated) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    banner.textContent =
      set.truncated === 'rows'
        ? t('Showing the first {0} rows: the limit was reached and the query was stopped. Narrow it with WHERE or LIMIT, or raise dbx.sql.maxRows.', fmt(set.rows))
        : t('Showing the first {0} rows: the result reached the size limit (dbx.sql.maxResultMB) and the query was stopped.', fmt(set.rows));
  }

  private updateEmpty(set: SetModel): void {
    const shown = this.viewRows ?? set.rows;
    if (set.done && shown === 0) this.showEmpty(set.rows === 0 ? 'The query returned no rows.' : 'No row matches the filter.', true);
    else if (!this.ui.empty.hidden) this.ui.empty.hidden = true;
  }

  private showEmpty(text: string, keepGrid = false): void {
    const { empty, gridHost, messages } = this.ui;
    empty.textContent = t(text);
    empty.hidden = false;
    if (!keepGrid) {
      gridHost.hidden = true;
      messages.hidden = true;
    }
  }

  private async fetchWindow(set: number, generation: number, start: number, count: number, viewed: boolean): Promise<WindowReply> {
    const run = this.run;
    if (!run) throw new Error('There are no results');
    this.inflight++;
    try {
      const reply = await this.call('window', { run: run.id, set, start, count, viewed });
      return { buffer: reply.buffer, strategy: 'spool', positioning: 'ready', queryMs: 0 };
    } finally {
      if (generation === this.generation) this.inflight--;
    }
  }

  private onWindow(): void {
    if (this.firstWindow) return;
    this.firstWindow = true;
    this.autosizeAll();
  }

  windowsInFlight(): number {
    return this.inflight;
  }

  // ---- columns ----

  private applyWidths(widths: number[]): void {
    widths.forEach((width, i) => (this.views[i].width = width));
    this.grid?.setColumnWidths(widths);
  }

  private autosizeAll(): void {
    const { store } = this;
    if (!store) return;
    const fitted = autosizeWidths(this.views, (row, col) => store.getCell(row, col), AUTOSIZE_ROWS, makeMeasure(this.grid?.root ?? this.ui.gridHost));
    this.applyWidths(this.views.map((view, i) => (this.fixedWidth.has(i) ? view.width : fitted[i])));
  }

  private autosizeColumn(set: number, col: number): void {
    const { grid, store } = this;
    if (!grid || !store) return;
    const [first, last] = grid.visibleRange();
    const [width] = autosizeWidths([this.views[col]], (row) => store.getCell(first + row, col), Math.max(0, last - first + 1), makeMeasure(grid.root));
    this.setWidth(set, col, width);
    this.applyWidths(this.views.map((view) => view.width));
  }

  private setWidth(set: number, col: number, width: number): void {
    this.views[col].width = width;
    this.fixedWidth.add(col);
    (this.saved.widths ??= {})[`${set}/${this.views[col].name}`] = width;
    this.scheduleSave();
  }

  resizeColumn(col: number, width: number): void {
    if (typeof this.tab !== 'number') return;
    this.setWidth(this.tab, col, width);
    this.applyWidths(this.views.map((view) => view.width));
  }

  // ---- messages ----

  private renderMessages(): void {
    const { messages } = this.ui;
    const run = this.run;
    messages.textContent = '';
    if (!run) return;
    const lines = (statement: number): void => {
      for (const message of run.messages) {
        if (message.statement !== statement) continue;
        const line = el('div', `dbx-m-line dbx-m-${message.severity}`);
        line.append(icon(message.severity === 'error' ? 'error' : 'info'), el('span', 'dbx-m-text', message.text));
        messages.append(line);
      }
    };
    const known = new Set(run.statements.map((s) => s?.index));
    for (const statement of run.statements) {
      if (!statement) continue;
      const head = el('div', `dbx-m-stmt dbx-m-${statement.status}`);
      const name = statement.status === 'running' ? 'loading codicon-modifier-spin' : statement.status === 'failed' ? 'error' : statement.status === 'cancelled' ? 'circle-slash' : 'pass';
      head.append(icon(name), el('span', 'dbx-m-sql', statement.text), el('span', 'dbx-m-ms', statement.ms === undefined ? '' : formatDuration(statement.ms)));
      messages.append(head);
      lines(statement.index);
      const error = run.error;
      if (error && error.statement === statement.index) {
        const facts: [string, string | undefined][] = [
          [t('Detail'), error.detail],
          [t('Hint'), error.hint],
          [t('Position'), error.position === undefined ? undefined : t('character {0}', error.position)],
          [t('Line'), error.line === undefined ? undefined : String(error.line)],
          [t('Code'), error.code],
        ];
        for (const [label, text] of facts) {
          if (text) messages.append(el('div', 'dbx-m-line dbx-m-fact', `${label}: ${text}`));
        }
      }
    }
    // Messages that belong to no statement (the connection could not be made).
    for (const message of run.messages) {
      if (known.has(message.statement)) continue;
      const line = el('div', `dbx-m-line dbx-m-${message.severity}`);
      line.append(icon(message.severity === 'error' ? 'error' : 'info'), el('span', 'dbx-m-text', message.text));
      messages.prepend(line);
    }
    if (messages.childElementCount === 0) messages.append(el('div', 'dbx-m-line dbx-m-fact', t('No messages.')));
  }

  // ---- status ----

  private startTick(): void {
    window.clearInterval(this.tick);
    this.tick = window.setInterval(() => this.updateStatus(), TICK_MS);
  }

  private updateStatus(): void {
    const { status, statusIcon, cancel } = this.ui;
    const run = this.run;
    if (!run) {
      status.textContent = this.state?.doc ? t('Ready') : '';
      statusIcon.className = 'codicon codicon-circle-outline';
      statusIcon.hidden = !this.state?.doc;
      cancel.hidden = true;
      return;
    }
    statusIcon.hidden = false;
    statusIcon.className = `codicon codicon-${STATUS_ICON[run.status]} dbx-s-${run.status}`;
    status.textContent = this.cancelling && run.status === 'running' ? t('Cancelling…') : describeRun(run, Date.now() - run.startedAt);
    cancel.hidden = run.status !== 'running';
    cancel.disabled = this.cancelling;
  }

  private updateFooter(): void {
    const { footerRows, footerPos, footerNote } = this.ui;
    const set = typeof this.tab === 'number' ? this.run?.sets[this.tab] : undefined;
    if (!set) {
      footerRows.textContent = '';
      footerPos.textContent = '';
      footerNote.textContent = '';
      return;
    }
    const shown = this.viewRows ?? set.rows;
    footerRows.textContent = this.viewRows !== undefined && this.viewRows !== set.rows ? t('{0} of {1} rows', fmt(this.viewRows), fmt(set.rows)) : `${fmt(set.rows)} ${t(set.rows === 1 ? 'row' : 'rows')}${set.done ? '' : '…'}`;
    footerRows.dataset.shown = String(shown);
    const active = this.grid?.activeCell();
    const parts: string[] = [];
    if (active) parts.push(t('Row {0}', fmt(active.row + 1)), this.views[active.col]?.name ?? '');
    if (this.selection) parts.push(t('{0} selected', fmt(this.selection.to - this.selection.from + 1)));
    footerPos.textContent = parts.filter(Boolean).join(' · ');
    const sort = this.shapeOf(set.id)?.sort ?? [];
    const notes = [set.truncated ? t('Not all rows are shown') : '', sort.length > 0 ? t('Sorted by {0}', sort.map((s) => `${this.views[Number(s.column)]?.name ?? ''} ${s.desc ? '↓' : '↑'}`).join(', ')) : ''];
    footerNote.textContent = notes.filter(Boolean).join(' · ');
  }

  private setMessage(text: string, kind: 'info' | 'error'): void {
    window.clearTimeout(this.messageTimer);
    const shown = t(text);
    this.ui.message.textContent = shown;
    this.ui.message.className = `dbx-message dbx-${kind}`;
    this.ui.message.title = shown;
    if (kind === 'info') this.messageTimer = window.setTimeout(() => this.clearMessage(), MESSAGE_MS);
  }

  private clearMessage(): void {
    window.clearTimeout(this.messageTimer);
    this.ui.message.textContent = '';
    this.ui.message.className = 'dbx-message';
    this.ui.message.title = '';
  }

  // ---- copy and the value panel ----

  /** A cell's whole value: windows cut long ones, so those are asked for again. */
  private async fullValue(row: number, col: number): Promise<string | null> {
    const { store } = this;
    const run = this.run;
    if (!store || !run || typeof this.tab !== 'number') throw new Error('There are no results');
    const release = await store.ensure(row, row);
    const raw = store.getCell(row, col);
    release();
    if (raw === undefined) throw new Error('The row could not be loaded');
    if (raw === null || !isTruncated(raw, this.state!.maxCellChars)) return raw;
    return (await this.call('cell', { run: run.id, set: this.tab, row, col, viewed: this.viewRows !== undefined })).value;
  }

  private async copy(withHeaders: boolean): Promise<void> {
    const { grid, store } = this;
    if (!grid || !store) return;
    const range = grid.selectedRows();
    const active = grid.activeCell();
    try {
      if (range) {
        const last = Math.min(range.to, range.from + MAX_COPY_ROWS - 1, store.rowCount - 1);
        if (last - range.from > WINDOW_ROWS) this.setMessage(t('Copying {0} rows…', fmt(last - range.from + 1)), 'info');
        const release = await store.ensure(range.from, last);
        const rows: (string | null)[][] = [];
        try {
          for (let r = range.from; r <= last; r++) rows.push(this.views.map((view, c) => this.copyValue(store.getCell(r, c), view)));
        } finally {
          release();
        }
        post({ type: 'copy', text: toTsv(rows, withHeaders ? this.views.map((view) => view.name) : undefined) });
        const total = range.to - range.from + 1;
        this.setMessage(last < range.to ? t('Copied the first {0} of {1} selected rows', fmt(last - range.from + 1), fmt(total)) : t('Copied {0} {1}', fmt(rows.length), t(rows.length === 1 ? 'row' : 'rows')), 'info');
      } else if (active) {
        const value = await this.fullValue(active.row, active.col);
        const view = this.views[active.col];
        const text = value === null ? '' : view.kind === 'boolean' ? view.format(value) : view.plain(value);
        post({ type: 'copy', text: withHeaders ? toTsv([[text]], [view.name]) : text });
        this.setMessage('Copied cell', 'info');
      }
    } catch (error) {
      this.setMessage(t('Could not copy: {0}', describe(error)), 'error');
    }
  }

  private copyValue(raw: string | null | undefined, view: ColumnView): string | null {
    if (raw === undefined || raw === null) return null;
    if (view.kind === 'boolean') return view.format(raw);
    const cap = this.state!.maxCellChars;
    return view.plain(raw.length > cap ? raw.slice(0, cap) : raw);
  }

  /** The panel's Hex/Text button: there for binary columns only, and it offers the other way of reading. */
  private syncPeekMode(view: ColumnView): void {
    const { peekMode } = this.ui;
    peekMode.hidden = view.binaryMode === undefined;
    const label = peekMode.querySelector('.dbx-tool-label');
    if (label) label.textContent = view.binaryMode === 'text' ? 'Show as hex' : 'Show as text';
    peekMode.title = view.binaryMode === 'text' ? 'Show this binary column as hexadecimal' : 'Show this binary column as text where it holds text';
  }

  /** Switches a binary column of the result on show between its text and its hexadecimal; remembered with the page. */
  private setBinaryMode(view: ColumnView, mode: BinaryMode): void {
    if (view.binaryMode === undefined || view.binaryMode === mode || typeof this.tab !== 'number') return;
    view.setBinaryMode(mode);
    const saved = (this.saved.binary ??= {});
    const key = `${this.tab}/${view.name}`;
    if (mode === 'hex') saved[key] = mode;
    else delete saved[key];
    this.grid?.refreshAll();
    if (this.peekOpen) void this.refreshPeek();
    this.persist();
  }

  togglePeek(open: boolean): void {
    if (open) this.openPeek();
    else this.closePeek();
  }

  async countRows(): Promise<void> {
    // The rows of a result are counted as they arrive: there is nothing to ask for.
  }

  private openPeek(): void {
    if (!this.grid) return;
    this.peekOpen = true;
    this.ui.peek.hidden = false;
    this.peekResizer.show();
    this.ui.peekButton.setAttribute('aria-pressed', 'true');
    void this.refreshPeek();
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
      const value = await this.fullValue(active.row, active.col);
      if (token !== this.peekToken) return;
      if (value === null) {
        ui.peekBody.textContent = t('NULL');
        ui.peekBody.classList.add('dbx-null');
      } else {
        const content = peekContent(value, view);
        ui.peekBody.textContent = content.text;
        ui.peekNote.textContent = content.note;
      }
    } catch (error) {
      if (token === this.peekToken) ui.peekBody.textContent = t('Could not read the value: {0}', describe(error));
    }
  }

  // ---- remembering where the user was ----

  private rememberPosition(): void {
    if (!this.state?.run) return;
    this.saved.doc = this.state.doc ?? undefined;
    this.saved.run = this.state.run.id;
    this.saved.tab = this.tab;
    this.saved.picked = this.picked;
    this.saved.top = this.grid?.topRow();
    this.persist();
  }

  private scheduleSave(): void {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.rememberPosition();
    }, SAVE_DELAY_MS);
  }

  private persist(): void {
    vscode.setState(this.saved);
  }

  // ---- the chart ----

  /** The settings of a chart belong to the columns it was made from. */
  private chartKey(): string {
    const set = typeof this.tab === 'number' ? this.run?.sets[this.tab] : undefined;
    return (set?.columns ?? []).map((c) => c.name).join('\u0001');
  }

  /** Shows the chart of the result on view in place of its grid, or the grid again. */
  private applyChart(): void {
    const set = typeof this.tab === 'number' ? this.run?.sets[this.tab] : undefined;
    const on = this.saved.chart === true && set !== undefined;
    this.ui.chartButton.setAttribute('aria-pressed', String(on));
    if (!on || !set) {
      this.chart.hide();
      if (set) this.ui.gridHost.hidden = false;
      return;
    }
    this.closePeek(false);
    this.ui.gridHost.hidden = true;
    void this.chart
      .show(set.columns.map((c) => ({ name: c.name, kind: c.kind })), this.viewRows ?? set.rows, set.done, this.saved.charts?.[this.chartKey()], this.state?.chartMaxRows)
      .catch((err) => this.setMessage(t('Could not read the rows for the chart: {0}', describe(err)), 'error'));
  }

  // ---- wiring ----

  private wire(): void {
    const { ui } = this;
    ui.cancel.addEventListener('click', () => {
      this.cancelling = true;
      this.updateStatus();
      post({ type: 'cancel' });
    });
    ui.copy.addEventListener('click', () => void this.copy(false));
    ui.chartButton.addEventListener('click', () => {
      this.saved.chart = !this.saved.chart;
      this.persist();
      this.applyChart();
    });
    ui.find.addEventListener('input', () => {
      window.clearTimeout(this.findTimer);
      this.findTimer = window.setTimeout(() => this.applyFind(), FIND_DELAY_MS);
    });
    ui.find.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        this.applyFind();
        this.grid?.focus();
        e.preventDefault();
      } else if (e.key === 'Escape') {
        if (ui.find.value !== '') {
          ui.find.value = '';
          this.applyFind();
        } else this.grid?.focus();
        e.preventDefault();
      }
    });
    ui.exportButton.addEventListener('click', () =>
      post({
        type: 'export',
        set: typeof this.tab === 'number' ? this.tab : undefined,
        ...(this.viewRows !== undefined ? { viewed: true, rows: this.viewRows } : {}),
      }),
    );
    ui.peekButton.addEventListener('click', () => (this.peekOpen ? this.closePeek() : this.openPeek()));
    ui.peekClose.addEventListener('click', () => this.closePeek());
    ui.peekMode.addEventListener('click', () => {
      const view = this.grid && this.views[this.grid.activeCell()?.col ?? -1];
      if (view?.binaryMode !== undefined) this.setBinaryMode(view, view.binaryMode === 'text' ? 'hex' : 'text');
    });
    ui.peekCopy.addEventListener('click', () => {
      const text = ui.peekBody.classList.contains('dbx-null') ? '' : (ui.peekBody.textContent ?? '');
      post({ type: 'copy', text });
      this.setMessage('Copied value', 'info');
    });
    ui.tabs.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const ids = [...this.tabEls.keys()];
      const index = this.tab === undefined ? 0 : ids.indexOf(this.tab);
      const next = ids[(index + (e.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length];
      if (next === undefined) return;
      e.preventDefault();
      this.picked = true;
      this.selectTab(next, false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !this.peekOpen || e.defaultPrevented) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      e.preventDefault();
      this.closePeek();
    });
    window.addEventListener('error', (e) => {
      if (!/^ResizeObserver loop/.test(e.message)) post({ type: 'log', message: t('Unhandled error: {0}', e.message) });
    });
    window.addEventListener('unhandledrejection', (e) => post({ type: 'log', message: t('Unhandled rejection: {0}', describe(e.reason)) }));
  }

  // ---- test surface ----

  /** Switches the chart on or off and waits for it to be drawn: what is on the page then. */
  async chartProbe(on: boolean): Promise<Record<string, unknown>> {
    this.saved.chart = on;
    this.applyChart();
    for (let i = 0; i < 100; i++) {
      const drawn = document.querySelector('.dbx-chart:not([hidden]) .dbx-chart-svg');
      if (!on || drawn) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    const root = document.querySelector('.dbx-chart');
    return {
      visible: root !== null && !(root as HTMLElement).hidden,
      gridHidden: this.ui.gridHost.hidden,
      marks: document.querySelectorAll('.dbx-chart .dbx-c-bar, .dbx-chart .dbx-c-line, .dbx-chart .dbx-c-slice, .dbx-chart .dbx-c-point').length,
      legend: [...document.querySelectorAll('.dbx-chart .dbx-c-legend-text')].map((n) => n.textContent),
      notes: [...document.querySelectorAll('.dbx-chart-note')].map((n) => n.textContent),
      label: document.querySelector('.dbx-chart-svg')?.getAttribute('aria-label') ?? null,
      pressed: this.ui.chartButton.getAttribute('aria-pressed'),
    };
  }

  probe(): Record<string, unknown> {
    const { grid, store, ui } = this;
    const run = this.run;
    const [first, last] = grid ? grid.visibleRange() : [-1, -1];
    const cells: string[][] = [];
    if (grid && store && first >= 0) {
      for (let r = first; r <= Math.min(last, first + 59); r++) {
        cells.push(this.views.map((view, c) => {
          const raw = store.getCell(r, c);
          return raw === undefined ? '…' : raw === null ? 'NULL' : view.format(raw);
        }));
      }
    }
    const heap = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
    const set = typeof this.tab === 'number' ? run?.sets[this.tab] : undefined;
    return {
      doc: this.state?.doc ?? null,
      title: ui.title.textContent,
      states: this.states,
      status: run?.status ?? null,
      statusText: ui.status.textContent,
      cancelVisible: !ui.cancel.hidden,
      cancelling: this.cancelling,
      tabs: [...ui.tabs.children].map((node) => {
        const button = node as HTMLButtonElement;
        const action = button.dataset.action ?? '';
        return { id: action === 'tab-messages' ? 'messages' : Number(action.slice(4)), label: button.textContent, selected: button.getAttribute('aria-selected') === 'true', failed: button.classList.contains('dbx-failed') };
      }),
      tab: this.tab ?? null,
      set: set ? { id: set.id, rows: set.rows, done: set.done, truncated: set.truncated ?? null } : null,
      columns: this.views.map((view) => view.name),
      types: this.views.map((view) => view.type),
      widths: grid?.columnWidths() ?? [],
      topRow: grid?.topRow() ?? 0,
      visible: [first, last],
      loading: grid?.hasLoadingCells() ?? false,
      drawn: grid?.isDrawn() ?? false,
      renders: grid?.drawState().renders ?? 0,
      pending: this.inflight,
      active: grid?.activeCell() ?? null,
      selected: this.selection,
      cells,
      messages: run?.messages.map((m) => `${m.severity}: ${m.text}`) ?? [],
      messagesShown: !ui.messages.hidden ? [...ui.messages.querySelectorAll('.dbx-m-line, .dbx-m-stmt')].map((n) => n.textContent ?? '') : [],
      statements: run?.statements.map((s) => ({ text: s.text, status: s.status })) ?? [],
      banner: ui.banner.hidden ? null : ui.banner.textContent,
      emptyText: ui.empty.hidden ? null : ui.empty.textContent,
      shape: { sort: this.currentSet() ? (this.shapeOf(this.currentSet()!.id)?.sort ?? []) : [], find: ui.find.value, rows: this.viewRows ?? null, findShown: !ui.find.hidden, findEnabled: !ui.find.disabled },
      footer: { rows: ui.footerRows.textContent, position: ui.footerPos.textContent, note: ui.footerNote.textContent, message: ui.message.textContent },
      peek: { open: this.peekOpen, title: ui.peekTitle.textContent, note: ui.peekNote.textContent, body: ui.peekBody.textContent, height: ui.peek.hidden ? 0 : Math.round(ui.peek.getBoundingClientRect().height) },
      nodes: document.getElementsByTagName('*').length,
      domCells: document.querySelectorAll('.dbx-cell').length,
      heapMB: heap === undefined ? null : Math.round(heap / 1e5) / 10,
      a11y: {
        grids: document.querySelectorAll('[role="grid"]').length,
        tabs: document.querySelectorAll('[role="tab"]').length,
        rowcount: grid?.root.getAttribute('aria-rowcount') ?? null,
      },
    };
  }
}

new ResultsViewer(document.getElementById('app')!);
