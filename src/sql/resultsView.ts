// The results view: a webview in the bottom panel that shows the run of the SQL editor you are in. The run itself (its
// events, its rows in the worker) belongs to the editor's session; this only draws it, and the page can be thrown away
// and rebuilt at any time (the panel was hidden) because it is given the whole picture again when it asks.
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import { chartMaxRows, limitsOf } from '../core/settings.ts';
import type { PageThemes } from '../theme/pages.ts';
import type { QueryEvent, RunSummary } from '../worker/protocol.ts';
import { viewerHtml } from '../table/html.ts';
import type { FromResults, ResultsCallMessage, ResultsState, ToResults } from './protocol.ts';
import type { DocSession, ResultsSink } from './service.ts';
import { showError, showInfo } from '../ui/messages.ts';

export interface ResultsViewDeps {
  extensionUri: vscode.Uri;
  manager: ConnectionManager;
  store: ConnectionStore;
  log: vscode.LogOutputChannel;
  themes: PageThemes;
  /** Stops the run of the editor with this key. */
  cancel(key: string): Promise<void>;
  /** Writes a result set of the run shown to a file (asks what and where); with `viewedRows`, the rows and order the page shows. */
  exportSet(session: DocSession | undefined, set: number | undefined, viewedRows?: number): Promise<void>;
}

interface TestWaiter {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class ResultsView implements vscode.WebviewViewProvider, ResultsSink {
  static readonly viewType = 'dbx.results';
  private readonly deps: ResultsViewDeps;
  private view: vscode.WebviewView | undefined;
  private shown: DocSession | undefined;
  /** The run the page was last given in full: showing the same one again changes nothing (events keep it up to date). */
  private shownRun: number | undefined;
  /** The page in the view has said it is ready to talk (and has not been thrown away since). */
  private pageReady = false;
  private readonly tests = new Map<number, TestWaiter>();
  private nextTest = 1;

  constructor(deps: ResultsViewDeps) {
    this.deps = deps;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    const root = vscode.Uri.joinPath(this.deps.extensionUri, 'dist', 'webview');
    view.webview.options = { enableScripts: true, localResourceRoots: [root] };
    this.deps.themes.bindView(view, (themeCss) => viewerHtml(view.webview, root, 'results-viewer', 'DBX query results', themeCss, true));
    this.view = view;
    this.pageReady = false;
    view.webview.onDidReceiveMessage((message: FromResults) => void this.onMessage(message));
    view.onDidChangeVisibility(() => {
      // Hidden, the page is gone; shown again, it loads afresh and asks for its state.
      if (!view.visible) this.pageReady = false;
    });
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined;
      this.pageReady = false;
      for (const waiter of this.tests.values()) waiter.reject(new Error(vscode.l10n.t('The results view was closed')));
      this.tests.clear();
    });
  }

  // ---- what the service tells it ----

  show(session: DocSession | undefined, options: { reveal?: boolean; editor?: { key: string; title: string; conn?: string } } = {}): void {
    const same = session !== undefined && session === this.shown && session.run !== undefined && session.run.id === this.shownRun;
    this.shown = session;
    this.shownRun = session?.run?.id;
    if (!same) this.post({ type: 'state', state: this.state(session, options.editor) });
    if (options.reveal) void this.reveal();
  }

  event(key: string, run: number, event: QueryEvent): void {
    if (this.shown?.key === key) this.post({ type: 'event', doc: key, run, event });
  }

  end(key: string, run: number, summary: RunSummary): void {
    if (this.shown?.key === key) this.post({ type: 'end', doc: key, run, summary });
  }

  /** Shows the panel without taking the keyboard from the editor. */
  async reveal(): Promise<void> {
    if (this.view) {
      this.view.show(true);
      return;
    }
    const editor = vscode.window.activeTextEditor;
    await vscode.commands.executeCommand(`${ResultsView.viewType}.focus`);
    if (editor) await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, selection: editor.selection });
  }

  // ---- tests ----

  /** Resolves once a page is there and has asked for its state. */
  async whenReady(timeoutMs = 20_000): Promise<void> {
    const started = Date.now();
    while (!this.pageReady) {
      if (Date.now() - started > timeoutMs) throw new Error(vscode.l10n.t('The results view did not come up'));
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Runs a scripted operation inside the page (integration tests and benchmarks). */
  async test(op: string, args?: Record<string, unknown>, timeoutMs = 120_000): Promise<unknown> {
    await this.whenReady();
    const id = this.nextTest++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.tests.delete(id);
        reject(new Error(`The results view did not answer "${op}" in ${timeoutMs} ms`));
      }, timeoutMs);
      this.tests.set(id, {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.post({ type: 'test', id, op, args });
    });
  }

  // ---- internals ----

  private state(session: DocSession | undefined, editor?: { key: string; title: string; conn?: string }): ResultsState {
    const conn = session?.conn ?? editor?.conn;
    const profile = conn ? this.deps.store.get(conn) : undefined;
    return {
      doc: session?.key ?? editor?.key ?? null,
      title: session ? path.posix.basename(session.uri.path) || session.uri.path : (editor?.title ?? ''),
      connection: profile?.name,
      engine: profile?.engine,
      run: session?.run,
      maxCellChars: limitsOf(profile?.limits).maxCellChars,
      chartMaxRows: chartMaxRows(),
      ...(profile?.environment ? { environment: profile.environment } : {}),
    };
  }

  private post(message: ToResults): void {
    if (this.view && this.pageReady) void this.view.webview.postMessage(message);
  }

  private async onMessage(m: FromResults): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.pageReady = true;
        this.shownRun = this.shown?.run?.id;
        this.post({ type: 'state', state: this.state(this.shown) });
        break;
      case 'cancel':
        if (this.shown) await this.deps.cancel(this.shown.key);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(m.text);
        break;
      case 'export':
        await this.deps.exportSet(this.shown, m.set, m.viewed ? m.rows : undefined);
        break;
      case 'save':
        await this.saveImage(m.kind, m.data, m.name);
        break;
      case 'log':
        this.deps.log.warn(`[results] ${m.message}`);
        break;
      case 'call':
        await this.call(m);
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

  /** Writes a chart image where the person says. */
  private async saveImage(kind: 'svg' | 'png', data: string, name: string): Promise<void> {
    const folder = this.shown ? (vscode.workspace.getWorkspaceFolder(this.shown.uri)?.uri ?? vscode.Uri.file(path.dirname(this.shown.uri.fsPath))) : undefined;
    const target = await vscode.window.showSaveDialog({ title: vscode.l10n.t('Save the chart'), defaultUri: folder ? vscode.Uri.joinPath(folder, name) : undefined, filters: kind === 'svg' ? { [vscode.l10n.t('SVG image')]: ['svg'] } : { [vscode.l10n.t('PNG image')]: ['png'] } });
    if (!target) return;
    try {
      await vscode.workspace.fs.writeFile(target, kind === 'svg' ? Buffer.from(data, 'utf8') : Buffer.from(data, 'base64'));
      const answer = await showInfo(vscode.l10n.t('Saved {0}.', path.basename(target.fsPath)), 'Open');
      if (answer === 'Open') await vscode.commands.executeCommand('vscode.open', target);
    } catch (err) {
      void showError(vscode.l10n.t('Could not save the image: {0}', err instanceof Error ? err.message : String(err)));
    }
  }

  private async call(m: ResultsCallMessage): Promise<void> {
    const session = this.shown;
    try {
      if (!session || session.queryId === undefined || session.run?.id !== m.run) throw new Error(vscode.l10n.t('These results are no longer available.'));
      const { manager } = this.deps;
      let result: unknown;
      switch (m.call) {
        case 'window':
          result = { buffer: (await manager.queryWindow(session.queryId, m.set, m.start, m.count, m.viewed)).buffer };
          break;
        case 'cell':
          result = { value: await manager.queryCell(session.queryId, m.set, m.row, m.col, m.viewed) };
          break;
        case 'view':
          result = { rows: await manager.queryView(session.queryId, m.set, m.sort, m.find) };
          break;
        case 'rows':
          result = { rows: await manager.queryRows(session.queryId, m.set, m.start, Math.min(m.count, 10_000), m.viewed) };
          break;
      }
      this.post({ type: 'reply', id: m.id, ok: true, result });
    } catch (err) {
      this.post({ type: 'reply', id: m.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
}
