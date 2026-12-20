import * as vscode from 'vscode';
import { CancelledError, isConnectionLost, type ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import { confirmWrite } from '../ui/confirmWrite.ts';
import { limitsOf } from '../core/settings.ts';
import { WorkerError } from '../core/workerClient.ts';
import { tagOf } from '../shared/environment.ts';
import { checkFilter, isPlain, NO_VIEW } from '../shared/view.ts';
import type { ErrorKind, ForeignKeyInfo, Positioning, ViewSpec } from '../worker/protocol.ts';
import type { Change, Entry } from './changes.ts';
import type { TableDocument } from './document.ts';
import { runExport, type ExportOutcome } from './exporter.ts';
import type { CallMessage, EditMessage, EditRules, TableInfo, ToHost, ToWebview } from './protocol.ts';
import { plain } from '../ui/plain.ts';
import type { TableTarget } from './uri.ts';
import { validateChanges, validateValue, type ColumnRules, type Problem } from './validate.ts';
import type { TableStates } from './viewState.ts';
import { showWarning } from '../ui/messages.ts';

export interface ControllerDeps {
  manager: ConnectionManager;
  store: ConnectionStore;
  log: vscode.LogOutputChannel;
  /** Tells VS Code the document changed: the tab turns dirty and Undo and Redo apply. */
  onEdit(event: vscode.CustomDocumentEditEvent<TableDocument>): void;
  /** What tables were left like when they were closed. */
  states: TableStates;
  /** Opens a table with a condition already on it. */
  openRelated(target: TableTarget, filter: string): Promise<void>;
}

/** The rows the page asks for first (the page's windows are this size and start at multiples of it). */
const FIRST_WINDOW_ROWS = 256;
/** A first window read ahead is only good for the page that is loading for it: a page that asks later gets the table as it is then. */
const FIRST_WINDOW_MAX_AGE_MS = 5_000;

/** More pending rows than this and the page, the backups and the transaction all get unwieldy: save first. */
export const MAX_PENDING_ROWS = 10_000;

interface Failure {
  message: string;
  kind: ErrorKind;
}

interface TestWaiter {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/**
 * One open table viewer: owns the database session behind a webview and answers its requests. The page itself can be
 * thrown away and rebuilt (the editor was hidden); the session and what the page needs to redraw live here, and the
 * pending edits live in the document.
 */
export class TableController implements vscode.Disposable {
  /** Resolves when the page first says it is ready to talk. */
  readonly pageReady: Promise<void>;
  /** Where the time of the first open goes (performance.now() stamps, `sessionMs` is a duration). */
  readonly timing = { created: performance.now(), ready: 0, sessionMs: 0, announced: 0, aheadHits: 0 };
  readonly document: TableDocument;
  private readonly deps: ControllerDeps;
  private readonly target: TableTarget;
  private readonly panel: vscode.WebviewPanel;
  private readonly subscriptions: vscode.Disposable[];
  private readonly tests = new Map<number, TestWaiter>();
  private markReady: () => void = () => {};
  /** The page has said it is there to be told things. */
  private ready = false;
  private nextTest = 1;
  private session: number | undefined;
  private info: TableInfo | undefined;
  private cap = 4096;
  private failure: Failure | undefined;
  private closedReason: string | undefined;
  private opening: Promise<void> | undefined;
  private reopening: Promise<boolean> | undefined;
  private saving: Promise<unknown> = Promise.resolve();
  private flushed: (() => void) | undefined;
  private generation = 0;
  private disposed = false;
  /** How the rows are sorted and which are kept: the person's, so it comes back whenever the table is opened again. */
  private view: ViewSpec = NO_VIEW;
  /** The first rows, read as soon as the session opened and not when the page asked: the page is still starting, and the query is not waiting for it. */
  private ahead: { session: number; at: number; reply: ReturnType<ConnectionManager['window']> } | undefined;
  /** Changes of view are handled one at a time, in the order they were asked for. */
  private viewing: Promise<unknown> = Promise.resolve();

  /** The foreign keys of the table, for the page to follow. */
  private foreignKeys: ForeignKeyInfo[] = [];

  /** `filter`: the table is opened showing only the rows that meet it (the rows a foreign key led to). */
  constructor(deps: ControllerDeps, document: TableDocument, panel: vscode.WebviewPanel, initial?: { filter?: string }) {
    this.deps = deps;
    this.document = document;
    this.target = document.target;
    this.panel = panel;
    // The table comes back sorted and filtered as it was left (if the server still accepts it: see `restoreView`).
    this.view = deps.states.get(this.target.conn, this.target.schema, this.target.table)?.view ?? NO_VIEW;
    if (initial?.filter) this.view = { sort: [], filter: initial.filter };
    document.controller = this;
    this.pageReady = new Promise((resolve) => (this.markReady = resolve));
    this.subscriptions = [
      panel.webview.onDidReceiveMessage((message: ToHost) => void this.onMessage(message)),
      deps.manager.onDidChangeState((conn) => this.onConnectionState(conn)),
      // Coming back to a table that closed while it was out of sight is an interaction too.
      panel.onDidChangeViewState((event) => {
        if (event.webviewPanel.visible) this.reopenIfClosed();
      }),
    ];
    // The table is opened while the page loads, not after it has: connecting and reading the catalog take about as long as the
    // page does to start, so the two go at once and the page is told when both are done.
    this.opening = this.open().finally(() => (this.opening = undefined));
  }

  get name(): string {
    return `${this.target.schema}.${this.target.table}`;
  }

  /** Whether this is the viewer of that table (of that connection). */
  matches(target: TableTarget): boolean {
    return target.conn === this.target.conn && target.schema === this.target.schema && target.table === this.target.table;
  }

  /** Shows only the rows that meet a condition (a foreign key was followed to this table, which was already open). */
  async applyFilter(text: string): Promise<void> {
    const view: ViewSpec = { sort: [], filter: text };
    // A hidden page has no webview to tell: apply the view here, and the page gets it when it is shown again and asks for init.
    if (!this.panel.visible) {
      const session = this.session;
      if (session === undefined) this.view = view;
      else await this.setView(session, view);
      return;
    }
    this.post({ type: 'applyFilter', text });
  }

  /** What a test needs to know without asking the page. */
  snapshot(): { open: boolean; failure: Failure | undefined; closedReason: string | undefined; info: TableInfo | undefined; view: ViewSpec } {
    return { open: this.session !== undefined, failure: this.failure, closedReason: this.closedReason, info: this.info, view: this.view };
  }

  goToRow(): void {
    this.post({ type: 'goto' });
  }

  /** Puts the cursor in the filter box of the page. */
  focusFilter(): void {
    this.post({ type: 'filter' });
  }

  /** Asks the page for the columns it shows, which it answers by asking for the export. */
  askExport(): void {
    this.post({ type: 'export' });
  }

  /** Runs a scripted operation inside the page (integration tests and benchmarks). */
  async test(op: string, args?: Record<string, unknown>, timeoutMs = 120_000): Promise<unknown> {
    await this.pageReady;
    const id = this.nextTest++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.tests.delete(id);
        reject(new Error(`The viewer did not answer "${op}" in ${timeoutMs} ms`));
      }, timeoutMs);
      this.tests.set(id, {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.post({ type: 'test', id, op, args });
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.document.controller === this) this.document.controller = undefined;
    for (const subscription of this.subscriptions) subscription.dispose();
    const session = this.session;
    this.session = undefined;
    if (session !== undefined) void this.deps.manager.closeSession(session);
    for (const waiter of this.tests.values()) waiter.reject(new Error(vscode.l10n.t('The viewer was closed')));
    this.tests.clear();
    this.flushed?.();
  }

  // ---- messages from the page ----

  private async onMessage(m: ToHost): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.timing.ready ||= performance.now();
        this.ready = true;
        this.markReady();
        await this.start(false);
        break;
      case 'refresh':
        await this.start(true);
        break;
      case 'reconnect':
        this.deps.manager.reset(this.target.conn);
        await this.start(true);
        break;
      case 'call':
        await this.handleCall(m);
        break;
      case 'edit':
        await this.handleEdit(m);
        break;
      case 'save':
        await this.run(() => vscode.commands.executeCommand('workbench.action.files.save'));
        break;
      case 'revert':
        await this.run(() => vscode.commands.executeCommand('workbench.action.files.revert'));
        break;
      case 'preview':
        await this.run(() => this.previewSql());
        break;
      case 'export':
        await this.run(() => this.exportCsv(m.columns));
        break;
      case 'flushed':
        this.flushed?.();
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(m.text);
        break;
      case 'remember':
        this.deps.states.set(this.target.conn, this.target.schema, this.target.table, m.state);
        break;
      case 'openRelated':
        await this.run(() => this.openRelated(m.schema, m.table, m.filter));
        break;
      case 'log':
        this.deps.log.warn(`[${this.name}] ${m.message}`);
        break;
      case 'test-result': {
        const waiter = this.tests.get(m.id);
        if (!waiter) break;
        this.tests.delete(m.id);
        if (m.ok) waiter.resolve(m.result);
        else waiter.reject(new Error(String(m.result)));
        break;
      }
    }
  }

  /** Follows a foreign key: only to a table that one of this table's keys joins, and only with a condition (not a statement). */
  private async openRelated(schema: string, table: string, filter: string): Promise<void> {
    const joined = this.foreignKeys.some((fk) => (fk.schema === schema && fk.table === table) || (fk.refSchema === schema && fk.refTable === table));
    const engine = this.info?.engine;
    if (!joined || !engine) throw new Error(vscode.l10n.t('{0}.{1} is not joined to this table by a foreign key.', schema, table));
    const problem = checkFilter(filter, engine);
    if (problem) throw new Error(problem);
    await this.deps.openRelated({ conn: this.target.conn, schema, table }, filter);
  }

  /** Something the user asked for from the page: its failure goes back to the page. */
  private async run(action: () => Thenable<unknown> | Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (err) {
      this.notice(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  /**
   * The link to the server died while the table sat open (the server restarted, the network dropped): opens the table again, which
   * connects again. One attempt at a time, whoever asks; false when the table could not be opened.
   */
  private reopen(): Promise<boolean> {
    const opening = this.opening ?? (this.opening = this.open().finally(() => (this.opening = undefined)));
    return (this.reopening ??= opening.then(() => this.session !== undefined).finally(() => (this.reopening = undefined)));
  }

  /** Whether a closed table may open itself again: the connection was not closed on purpose, and it did not fail for a reason that repeating will not change. */
  private mayReopen(): boolean {
    const { manager } = this.deps;
    const { conn } = this.target;
    return !this.disposed && !manager.wasClosedByUser(conn) && manager.state(conn).kind !== 'error';
  }

  private async handleCall(m: CallMessage, again = false): Promise<void> {
    const session = this.session;
    if (session === undefined) {
      // A table that is opening again after a lost link answers what was asked meanwhile, instead of saying it is closed.
      if (this.reopening && !again && (await this.reopening)) return this.handleCall(m, true);
      return this.fail(m.id, new Error(this.closedReason ?? 'The table is not open'));
    }
    const { manager } = this.deps;
    try {
      let result: unknown;
      switch (m.call) {
        case 'window': {
          const { buffer, strategy, positioning, queryMs } = await this.windowOf(session, m.start, m.count);
          result = { buffer, strategy, positioning, queryMs };
          break;
        }
        case 'view':
          result = { positioning: await this.setView(session, { sort: m.sort, filter: m.filter }) };
          break;
        case 'count':
          result = await manager.count(session, m.limit);
          break;
        case 'cell':
          result = { value: await manager.cell(session, m.key, m.column) };
          break;
      }
      this.post({ type: 'reply', id: m.id, ok: true, result });
    } catch (err) {
      const lost = isConnectionLost(err);
      // What was asked only reads, so it is safe to ask again once the table is open on a new link (nobody has to press Reconnect).
      if (lost && !again && this.mayReopen()) {
        if (session === this.session || this.reopening) {
          // The table comes back with the sort and filter that were asked for, which is what the page is about to show.
          if (m.call === 'view') this.view = { sort: m.sort, filter: m.filter };
          if (await this.reopen()) return this.handleCall(m, true);
        } else if (this.session !== undefined) {
          return this.handleCall(m, true); // another call found out first, and the table is already open again
        }
      }
      this.fail(m.id, err);
      if (lost && session === this.session) this.markClosed(vscode.l10n.t('The connection to the database was lost.'));
    }
  }

  /** The window the page asked for: the first rows come from the read made ahead when the session opened, if that is still what they are. */
  private async windowOf(session: number, start: number, count: number): ReturnType<ConnectionManager['window']> {
    const { ahead } = this;
    this.ahead = undefined;
    if (ahead && ahead.session === session && start === 0 && count === FIRST_WINDOW_ROWS && performance.now() - ahead.at < FIRST_WINDOW_MAX_AGE_MS) {
      try {
        const reply = await ahead.reply;
        this.timing.aheadHits++;
        return reply;
      } catch {
        // it will be read again, and fail there if it is going to
      }
    }
    return this.deps.manager.window(session, start, count);
  }

  /** Another sort or filter: the session switches to it, or says why not (and the one it had stays). One at a time, in order. */
  private setView(session: number, spec: ViewSpec): Promise<Positioning> {
    this.ahead = undefined;
    const run = this.viewing.then(async () => {
      if (session !== this.session) throw new Error(this.closedReason ?? 'The table was reopened');
      const positioning = await this.deps.manager.setView(session, spec);
      if (session === this.session) this.view = spec;
      return positioning;
    });
    this.viewing = run.catch(() => {});
    return run;
  }

  /** Writes the rows of the view that is on to a CSV file (asks how and where): the columns that are shown, in the order they are shown. */
  async exportCsv(columns: string[]): Promise<ExportOutcome | undefined> {
    const { info, session } = this;
    if (!info || session === undefined) throw new Error(this.closedReason ?? 'The table is not open.');
    const known = new Set(info.columns.map((c) => c.name));
    const shown = columns.filter((c) => known.has(c));
    if (shown.length === 0) throw new Error(vscode.l10n.t('There are no columns to export.'));
    return runExport({ manager: this.deps.manager, session, name: this.name, columns: shown, pending: this.document.changes.size });
  }

  private fail(id: number, err: unknown): void {
    this.post({ type: 'reply', id, ok: false, error: err instanceof Error ? err.message : String(err), kind: err instanceof WorkerError ? err.kind : 'other' });
  }

  // ---- editing ----

  private rules(): ColumnRules[] {
    const info = this.info!;
    return info.columns.map((c, i) => ({
      name: c.name,
      type: c.type,
      kind: c.kind,
      nullable: c.nullable,
      insertable: info.edit.columns[i].insertable,
      updatable: info.edit.columns[i].updatable,
      hasDefault: info.edit.columns[i].hasDefault,
      isKey: c.isKey,
    }));
  }

  private async handleEdit(m: EditMessage): Promise<void> {
    const { info } = this;
    const { changes } = this.document;
    if (!info || this.session === undefined) return this.notice(this.closedReason ?? 'The table is not open.', 'error');
    if (info.edit.readOnlyReason) return this.notice(info.edit.readOnlyReason, 'error');
    const { privileges } = info.edit;
    const rules = this.rules();
    const column = 'column' in m ? rules.find((c) => c.name === m.column) : undefined;
    if ('column' in m && !column) return this.notice(`The table has no column "${m.column}".`, 'error');
    switch (m.action) {
      case 'set': {
        if (!privileges.update) return this.notice(vscode.l10n.t('You do not have permission to update this table.'), 'error');
        if (!column!.updatable) return this.notice(`"${m.column}" cannot be changed: the database fills it in.`, 'error');
        const problem = validateValue(info.engine, column!, m.value);
        if (problem) return this.notice(problem, 'error');
        if (column!.isKey && !(await this.confirmKeyChange(m.column))) return;
        return this.record(changes.planEdit(m.key, m.column, m.original, m.value), 'Edit cell');
      }
      case 'setNew': {
        if (!column!.insertable) return this.notice(`"${m.column}" cannot be given a value: the database fills it in.`, 'error');
        const problem = validateValue(info.engine, column!, m.value);
        if (problem) return this.notice(problem, 'error');
        return this.record(changes.planEditNew(m.n, m.column, m.value), vscode.l10n.t('Edit new row'));
      }
      case 'delete':
        if (!privileges.delete) return this.notice(vscode.l10n.t('You do not have permission to delete rows from this table.'), 'error');
        return this.record(changes.planDelete(m.keys), m.keys.length === 1 ? vscode.l10n.t('Delete row') : vscode.l10n.t('Delete {0} rows', m.keys.length));
      case 'add': {
        if (!privileges.insert) return this.notice(vscode.l10n.t('You do not have permission to add rows to this table.'), 'error');
        const change = changes.planAdd();
        return this.record(change, 'Add row', Number(change.after[0].id));
      }
      case 'discard':
        return this.record(changes.planDiscard(m.targets), vscode.l10n.t('Discard changes'));
    }
  }

  /** Changing a key changes which row everything else refers to: ask once, with the facts. */
  private async confirmKeyChange(column: string): Promise<boolean> {
    const answer = await showWarning(
      vscode.l10n.t('Change the value of "{0}"?', column),
      { modal: true, detail: vscode.l10n.t('"{0}" identifies the row. Other tables that refer to it may stop matching, and rows that refer to the old value are not updated.', column) },
      'Change',
    );
    return answer === 'Change';
  }

  /** Records a user action: applies it, tells the page, and hands VS Code something to undo (and so, a dirty tab). */
  private record(change: Change | undefined, label: string, focus?: number): void {
    if (!change) return;
    const doc = this.document;
    doc.changes.set(change.after);
    if (doc.changes.size > MAX_PENDING_ROWS) {
      doc.changes.set(change.before);
      return this.notice(`That is more than ${MAX_PENDING_ROWS.toLocaleString('en')} pending rows. Save the changes you have first.`, 'error');
    }
    const touched = new Set(change.after.map((e) => `${e.kind}:${e.id}`));
    doc.problems = doc.problems.filter((p) => !touched.has(`${p.ref.kind}:${p.ref.id}`));
    this.sendChanges(change.after, focus);
    this.post({ type: 'problems', problems: doc.problems });
    const generation = doc.generation;
    this.deps.onEdit({
      document: doc,
      label,
      undo: () => this.replay(change.before, generation),
      redo: () => this.replay(change.after, generation),
    });
  }

  private replay(entries: Entry[], generation: number): void {
    if (!this.document.replay(entries, generation)) {
      this.notice(vscode.l10n.t('That change was already saved to the database. Edit the cell again to change it back.'), 'info');
    } else {
      this.post({ type: 'problems', problems: this.document.problems });
    }
  }

  sendChanges(entries: Entry[], focus?: number): void {
    this.post({ type: 'changes', entries, focus });
  }

  private notice(text: string, severity: 'info' | 'error'): void {
    this.post({ type: 'notice', text, severity });
  }

  /** Asks the page to hand over whatever is being typed; answers once it has (or at once if there is no page to ask). */
  private async flushEditor(): Promise<void> {
    if (this.disposed) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1500);
      this.flushed = () => (clearTimeout(timer), (this.flushed = undefined), resolve());
      void Promise.resolve(this.panel.webview.postMessage({ type: 'flush' } satisfies ToWebview)).then((delivered) => !delivered && this.flushed?.());
    });
  }

  /** Writes the pending changes in one transaction. Throws (so VS Code keeps the tab dirty and says why) if it cannot. */
  save(): Promise<void> {
    const result = this.saving.then(() => this.saveNow());
    this.saving = result.catch(() => {});
    return result;
  }

  private async saveNow(): Promise<void> {
    await this.flushEditor();
    const doc = this.document;
    const { info, session } = this;
    if (doc.changes.empty) return;
    if (!info || session === undefined) throw new Error(this.closedReason ?? vscode.l10n.t('The connection is closed. Reconnect, then save again.'));
    if (info.edit.readOnlyReason) throw new Error(info.edit.readOnlyReason);
    const problems = validateChanges(info.engine, this.rules(), doc.changes);
    if (problems.length > 0) {
      this.setProblems(problems);
      throw new Error(`${problems[0].message}${problems.length > 1 ? ' ' + vscode.l10n.t('(and {0} more)', problems.length - 1) : ''}`);
    }
    const { ops, refs } = doc.changes.toOps();
    const reshapes = doc.changes.reshapes(info.keyColumns);
    if (!(await confirmWrite(this.deps.store.get(this.target.conn), vscode.l10n.t('Save {0} {1} to {2}', ops.length, vscode.l10n.t(ops.length === 1 ? 'change' : 'changes'), this.name)))) throw new Error(vscode.l10n.t('Not saved: the changes are still pending.'));
    let result;
    try {
      result = await this.deps.manager.apply(session, ops);
    } catch (err) {
      if (isConnectionLost(err) && session === this.session) this.markClosed(vscode.l10n.t('The connection to the database was lost.'));
      throw err;
    }
    if (!result.ok) {
      this.setProblems(refs[result.at] ? [{ ref: refs[result.at], message: result.message }] : []);
      throw new Error(result.message);
    }
    doc.changes.clear();
    doc.problems = [];
    doc.generation++;
    this.deps.log.info(`Saved ${ops.length} change(s) to ${this.name}`);
    // New or removed rows and changed keys make every position the table was read by stale: start over, in the same place.
    if (reshapes) await this.start(true);
    else {
      // A sort or filter was worked out from the rows as they were: the edited ones may belong somewhere else now.
      if (!isPlain(this.view)) await this.refreshView(session);
      this.post({ type: 'saved' });
    }
  }

  /** Works the view that is on out again, from the table as it is now. If that fails the one that was on stays, and the person is told. */
  private async refreshView(session: number): Promise<void> {
    try {
      await this.setView(session, this.view);
    } catch (err) {
      void showWarning(plain(vscode.l10n.t('{0}: the sort and filter could not be applied again, so rows may not be where they belong until you refresh. {1}', this.name, err instanceof Error ? err.message : String(err))));
    }
  }

  /** Throws away the pending changes (the document was reverted). */
  revert(): void {
    const doc = this.document;
    const gone = doc.changes.all().map((e) => ({ kind: e.kind, id: e.id }) as Entry);
    doc.changes.clear();
    doc.problems = [];
    doc.generation++;
    this.sendChanges(gone);
    this.post({ type: 'problems', problems: [] });
  }

  private setProblems(problems: Problem[]): void {
    this.document.problems = problems;
    this.post({ type: 'problems', problems });
  }

  /** Opens what saving would run, as SQL, beside the viewer. Nothing is executed. */
  async previewSql(): Promise<void> {
    const { info, session } = this;
    const doc = this.document;
    if (!info || session === undefined) throw new Error(this.closedReason ?? 'The table is not open.');
    if (doc.changes.empty) {
      this.notice(vscode.l10n.t('There are no pending changes to preview.'), 'info');
      return;
    }
    await this.flushEditor();
    const sql = await this.deps.manager.previewWrite(session, doc.changes.toOps().ops);
    const preview = await vscode.workspace.openTextDocument({ language: 'sql', content: sql });
    await vscode.window.showTextDocument(preview, { viewColumn: vscode.ViewColumn.Beside, preview: true, preserveFocus: true });
  }

  // ---- the session ----

  /** `fresh` throws the current session away and opens another; otherwise the page just gets told where things stand. */
  private async start(fresh: boolean): Promise<void> {
    const pending = this.opening;
    if (pending) {
      await pending;
      // it told the page when it finished, which is all a page that only asked where things stand wanted
      if (!fresh) return;
    }
    if (!fresh && (this.info || this.failure)) {
      this.announce();
      return;
    }
    this.opening = this.open().finally(() => (this.opening = undefined));
    await this.opening;
  }

  private editRules(opened: Awaited<ReturnType<ConnectionManager['openTable']>>): EditRules {
    const { write } = opened;
    const profile = this.deps.store.get(this.target.conn);
    let readOnlyReason: string | undefined;
    if (profile?.readOnly) readOnlyReason = vscode.l10n.t('This connection is read-only.');
    else if (opened.objectKind !== 'table') readOnlyReason = vscode.l10n.t('Views and foreign tables are read-only.');
    else if (opened.keyKind === 'none') readOnlyReason = vscode.l10n.t('This table has no primary or unique key, so its rows cannot be told apart.');
    else if (write.blocked) readOnlyReason = write.blocked;
    else if (!write.privileges.insert && !write.privileges.update && !write.privileges.delete) readOnlyReason = vscode.l10n.t('You do not have permission to change this table.');
    return { readOnlyReason, privileges: write.privileges, columns: write.columns };
  }

  private async open(): Promise<void> {
    const generation = ++this.generation;
    const { manager, store, log } = this.deps;
    const { conn, schema, table } = this.target;
    const old = this.session;
    this.session = undefined;
    this.info = undefined;
    this.failure = undefined;
    this.closedReason = undefined;
    this.ahead = undefined;
    if (old !== undefined) await manager.closeSession(old);
    try {
      const profile = store.get(conn);
      if (!profile) throw new Error(vscode.l10n.t('The connection "{0}" is not in your settings any more.', conn));
      const cap = limitsOf(profile.limits).maxCellChars;
      const started = performance.now();
      // (the foreign keys are asked for while the table opens: the page is not kept waiting for a second round trip)
      const [opened, foreignKeys] = await Promise.all([manager.openTable(conn, schema, table, cap), manager.foreignKeys(conn, schema, table).catch((): ForeignKeyInfo[] => [])]);
      this.timing.sessionMs ||= performance.now() - started;
      if (this.disposed || generation !== this.generation) {
        void manager.closeSession(opened.session);
        return;
      }
      this.cap = cap;
      this.session = opened.session;
      this.info = {
        engine: profile.engine,
        connection: profile.name,
        tag: tagOf(profile),
        schema,
        name: table,
        objectKind: opened.objectKind,
        columns: opened.columns,
        keyColumns: opened.keyColumns,
        keyKind: opened.keyKind,
        estimatedRows: opened.estimatedRows,
        edit: this.editRules(opened),
        ...(foreignKeys.length > 0 ? { foreignKeys } : {}),
      };
      this.foreignKeys = foreignKeys;
      if (!isPlain(this.view)) await this.restoreView(opened.session, generation);
      if (!this.disposed && generation === this.generation && this.session === opened.session) {
        const reply = manager.window(opened.session, 0, FIRST_WINDOW_ROWS);
        reply.catch(() => {});
        this.ahead = { session: opened.session, at: performance.now(), reply };
      }
    } catch (err) {
      if (this.disposed || generation !== this.generation) return;
      const message = err instanceof CancelledError ? vscode.l10n.t('Connecting was cancelled.') : err instanceof Error ? err.message : String(err);
      log.warn(`Could not open ${schema}.${table}: ${message}`);
      this.failure = { message, kind: err instanceof WorkerError ? err.kind : 'other' };
    }
    this.announce();
  }

  /** A session just opened gets the sort and filter that were on (the table may have changed: if the server refuses them, the table is shown as it is). */
  private async restoreView(session: number, generation: number): Promise<void> {
    const wanted = this.view;
    try {
      await this.deps.manager.setView(session, wanted);
    } catch (err) {
      if (this.disposed || generation !== this.generation) return;
      this.view = NO_VIEW;
      const message = vscode.l10n.t('The sort and filter could not be applied again, so the table is shown as it is. {0}', err instanceof Error ? err.message : String(err));
      this.deps.log.warn(`[${this.name}] ${message}`);
      void showWarning(plain(vscode.l10n.t('{0}: {1}', this.name, message)));
    }
  }

  private announce(): void {
    // nobody to tell yet: the page asks when it is there (`ready`)
    if (!this.ready) return;
    if (this.failure) {
      this.post({ type: 'failed', message: this.failure.message, kind: this.failure.kind });
      return;
    }
    if (!this.info) return;
    this.timing.announced ||= performance.now();
    const { changes, problems } = this.document;
    const remembered = this.deps.states.get(this.target.conn, this.target.schema, this.target.table);
    this.post({ type: 'init', table: this.info, settings: { maxCellChars: this.cap }, view: this.view, changes: changes.all(), problems, ...(remembered ? { remembered } : {}) });
    if (this.closedReason !== undefined) this.post({ type: 'closed', reason: this.closedReason });
  }

  private markClosed(reason: string): void {
    const session = this.session;
    if (session === undefined) return;
    this.session = undefined;
    this.ahead = undefined;
    this.closedReason = reason;
    void this.deps.manager.closeSession(session);
    this.post({ type: 'closed', reason });
  }

  private onConnectionState(conn: string): void {
    if (conn !== this.target.conn) return;
    const state = this.deps.manager.state(conn);
    if (this.session === undefined) {
      // A closed table comes back when its connection does: something the person did (opening a table, expanding a node) just connected again.
      if (state.kind === 'connected') this.reopenIfClosed();
      return;
    }
    if (state.kind === 'disconnected') this.markClosed(vscode.l10n.t('The connection was closed.'));
    else if (state.kind === 'error') this.markClosed(state.message);
  }

  /** A table closed by a lost link opens again once the person looks at it, so that nobody has to press Reconnect. */
  private reopenIfClosed(): void {
    if (this.closedReason === undefined || this.opening || this.reopening || !this.panel.visible || !this.mayReopen()) return;
    void this.reopen();
  }

  private post(message: ToWebview): void {
    if (!this.disposed) void this.panel.webview.postMessage(message);
  }
}
