// Export, host side: one panel for each export being set up, opened from a node of the tree (a connection, a schema, a folder, a table, a
// view or a column) with what was clicked already chosen. The page lets the person widen or narrow that, pick the format and the file or
// folder; the host reads the catalog for it, then hands the worker the job. This is the part that is loaded when the first export is
// opened (dist/export.js, see index.ts).
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import type { MetadataStore } from '../core/metadataStore.ts';
import { csvSettings } from '../core/settings.ts';
import { splitObjects, type Node } from '../explorer/model.ts';
import type { PageThemes } from '../theme/pages.ts';
import { viewerHtml } from '../table/html.ts';
import { plain } from '../ui/plain.ts';
import type { ExportJobResult } from '../worker/protocol.ts';
import type { HostMessage, PageChoices, PageFormat, PageInit, PageMessage, PageProbe, PageRequest } from './protocol.ts';
import { checkRequest, FORMAT_EXTENSION, targetOf, toSpec } from './request.ts';
import { showError, showWarning, showInfo, showPick } from '../ui/messages.ts';

export interface ExportDeps {
  manager: ConnectionManager;
  store: ConnectionStore;
  metadata: MetadataStore;
  log: vscode.LogOutputChannel;
  extensionUri: vscode.Uri;
  themes: PageThemes;
  /** Remembers what the person chose last time. */
  state: vscode.Memento;
}

/** What asks the person something; the integration tests replace them so that nothing waits for a click. */
export interface ExportHooks {
  confirm(title: string, detail: string): Promise<boolean>;
  /** Where to write: a file (named after `current` to begin with) or a folder. Nothing when the person gave up. */
  browse(layout: 'file' | 'folder', format: PageFormat, current: string): Promise<string | undefined>;
}

export interface Implementation {
  /** Opens the export of what a node of the tree stands for (of a connection chosen from a list when there is no node). */
  open(node: Node | undefined): Promise<ExportSession | undefined>;
  readonly sessions: ReadonlySet<ExportSession>;
  readonly hooks: ExportHooks;
}

export const EXPORT_VIEW_TYPE = 'dbx.export';

const FOLDER_KEY = 'dbx.export.folder';
const CHOICES_KEY = 'dbx.export.choices';
const DEFAULT_CHOICES: PageChoices = { format: 'csv', header: true, nullText: '', layout: 'folder', parallel: 4 };

let nextJob = 1;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const count = (n: number): string => n.toLocaleString('en');

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/** What an export that ended says, in a line. */
export function summarize(result: ExportJobResult): string {
  const seconds = result.ms < 1000 ? `${Math.round(result.ms)} ms` : `${(result.ms / 1000).toFixed(1)} s`;
  const files = `${count(result.files.length)} ${result.files.length === 1 ? 'file' : 'files'}`;
  const rows = result.rows > 0 ? `${count(result.rows)} ${result.rows === 1 ? 'row' : 'rows'} in ` : '';
  const failed = result.errors.length > 0 ? `, ${count(result.errors.length)} failed` : '';
  return `${result.cancelled ? vscode.l10n.t('Stopped: ') : vscode.l10n.t('Exported ')}${rows}${files} (${formatBytes(result.bytes)}) in ${seconds}${failed}.`;
}

/** One export being set up, or running. */
export class ExportSession implements vscode.Disposable {
  readonly conn: string;
  readonly panel: vscode.WebviewPanel;
  /** What the page has been asked to run, until it ends. */
  running: Promise<ExportJobResult | undefined> | undefined;
  /** How the last export ended. */
  last: ExportJobResult | undefined;
  private job: number | undefined;
  private closed = false;
  private pageReady = false;
  private readonly init: () => Promise<PageInit>;
  private readonly deps: ExportDeps;
  private readonly hooks: ExportHooks;
  private readonly listeners: vscode.Disposable[];

  constructor(deps: ExportDeps, hooks: ExportHooks, panel: vscode.WebviewPanel, conn: string, init: () => Promise<PageInit>, onClose: (session: ExportSession) => void) {
    this.deps = deps;
    this.hooks = hooks;
    this.panel = panel;
    this.conn = conn;
    this.init = init;
    this.listeners = [
      panel.webview.onDidReceiveMessage((m: PageMessage) => void this.receive(m)),
      deps.manager.onJobEvent((e) => {
        if (e.job === this.job) this.post({ type: 'progress', rows: e.rows, bytes: e.bytes, done: e.done, total: e.total, current: e.current });
      }),
      panel.onDidDispose(() => {
        this.closed = true;
        this.dispose();
        onClose(this);
      }),
    ];
  }

  private post(m: HostMessage): void {
    if (this.pageReady && !this.closed) void this.panel.webview.postMessage(m);
  }

  async receive(m: PageMessage): Promise<void> {
    try {
      switch (m.type) {
        case 'ready':
          this.pageReady = true;
          this.post({ type: 'init', init: await this.init() });
          break;
        case 'objects':
          try {
            const split = splitObjects(await this.deps.metadata.objects(this.conn, m.schema));
            this.post({ type: 'objects', schema: m.schema, objects: [...split.tables, ...split.views].map((o) => ({ name: o.name, kind: o.kind, rows: o.estimatedRows })) });
          } catch (err) {
            this.post({ type: 'objects', schema: m.schema, objects: [], error: message(err) });
          }
          break;
        case 'columns':
          try {
            const columns = await this.deps.metadata.columns(this.conn, m.schema, m.table);
            this.post({ type: 'columns', schema: m.schema, table: m.table, columns: columns.map((c) => ({ name: c.name, type: c.type })) });
          } catch (err) {
            this.post({ type: 'columns', schema: m.schema, table: m.table, columns: [], error: message(err) });
          }
          break;
        case 'browse':
          this.post({ type: 'picked', path: await this.hooks.browse(m.layout, m.format, m.current) });
          break;
        case 'run':
          await this.run(m.request);
          break;
        case 'cancel':
          if (this.job !== undefined) await this.deps.manager.cancelExportJob(this.job);
          break;
        case 'probed':
          this.probing?.(m.probe);
          break;
        case 'reveal':
          await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(m.path));
          break;
        case 'open':
          await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(m.path));
          break;
      }
    } catch (err) {
      this.deps.log.warn(`The export page could not handle ${m.type}: ${message(err)}`);
      this.post({ type: 'failed', message: message(err) });
    }
  }

  private probing: ((probe: PageProbe) => void) | undefined;

  /** Asks the real page what it shows and has chosen (the integration tests do): nothing when it does not answer in time. */
  async probe(timeoutMs = 5000): Promise<PageProbe | undefined> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (this.pageReady) {
        const answer = await new Promise<PageProbe | undefined>((resolve) => {
          const timer = setTimeout(() => resolve(undefined), 1000);
          this.probing = (probe) => {
            clearTimeout(timer);
            resolve(probe);
          };
          this.post({ type: 'probe' });
        });
        if (answer) return answer;
      } else await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return undefined;
  }

  /** What the page is given when it starts: what was clicked, already chosen, and what it can offer (the tests look at it). */
  pageInit(): Promise<PageInit> {
    return this.init();
  }

  /** Runs the export the page asked for. Resolves with how it ended, or nothing when it did not start (it was refused, or the person did not confirm). */
  run(request: PageRequest): Promise<ExportJobResult | undefined> {
    if (this.running) return this.running;
    const running = this.start(request).finally(() => {
      this.running = undefined;
      this.job = undefined;
    });
    this.running = running;
    return running;
  }

  private async start(request: PageRequest): Promise<ExportJobResult | undefined> {
    const refusal = checkRequest(request);
    if (refusal) {
      this.post({ type: 'failed', message: vscode.l10n.t(refusal) });
      return undefined;
    }
    if (!path.isAbsolute(request.path.trim())) {
      this.post({ type: 'failed', message: vscode.l10n.t('Write the whole path, starting from the drive or the root (Browse… finds it).') });
      return undefined;
    }
    const target = request.path.trim();
    if (!(await this.confirmOverwrite(request.layout, target))) {
      this.post({ type: 'failed', message: vscode.l10n.t('Nothing was written.') });
      return undefined;
    }
    await this.remember(request, target);
    const job = nextJob++;
    this.job = job;
    try {
      const result = await this.deps.manager.exportJob(this.conn, job, toSpec(request, csvSettings().newline));
      this.last = result;
      this.post({ type: 'done', result });
      if (this.closed) this.announce(result);
      return result;
    } catch (err) {
      this.post({ type: 'failed', message: plain(message(err)) });
      if (this.closed) void showError(plain(vscode.l10n.t('Export failed: {0}', message(err))));
      throw err;
    }
  }

  /** Said when the page is gone by the time the export ends. */
  private announce(result: ExportJobResult): void {
    const first = result.files[0]?.path;
    void showInfo(summarize(result), ...(first ? ['Show in Folder'] : [])).then((choice) => {
      if (choice === 'Show in Folder' && first) void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(first));
    });
  }

  private async confirmOverwrite(layout: 'file' | 'folder', target: string): Promise<boolean> {
    try {
      const stats = await fs.stat(target);
      if (layout === 'file') {
        if (stats.isDirectory()) throw new Error(vscode.l10n.t('{0} is a folder: choose a file name.', target));
        return this.hooks.confirm(vscode.l10n.t('Replace {0}?', path.basename(target)), vscode.l10n.t('{0} already exists.', target));
      }
      if (!stats.isDirectory()) throw new Error(vscode.l10n.t('{0} is a file: choose a folder.', target));
      const entries = await fs.readdir(target);
      return entries.length === 0 || this.hooks.confirm(vscode.l10n.t('Write in {0}?', path.basename(target)), vscode.l10n.t('The folder already has {0} {1}. Files with the same names are replaced.', count(entries.length), vscode.l10n.t(entries.length === 1 ? 'item' : 'items')));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw err;
    }
  }

  private async remember(request: PageRequest, target: string): Promise<void> {
    // (for a folder too: the next export starts beside it)
    const folder = path.dirname(target);
    const choices: PageChoices = { format: request.format, header: request.header, nullText: request.nullText, layout: request.layout, parallel: request.parallel ?? DEFAULT_CHOICES.parallel };
    await this.deps.state.update(FOLDER_KEY, folder);
    await this.deps.state.update(CHOICES_KEY, choices);
  }

  dispose(): void {
    for (const listener of this.listeners) listener.dispose();
    // an export that is running is let to finish: the person is told when it does
  }
}

/** The folder the page starts in. */
function startFolder(state: vscode.Memento): string {
  return state.get<string>(FOLDER_KEY) ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
}

export function create(deps: ExportDeps): Implementation {
  const sessions = new Set<ExportSession>();
  const hooks: ExportHooks = {
    async confirm(title, detail) {
      return (await showWarning(title, { modal: true, detail }, 'Continue')) === 'Continue';
    },
    async browse(layout, format, current) {
      const start = current.trim() === '' ? startFolder(deps.state) : current;
      if (layout === 'folder') {
        const picked = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: vscode.l10n.t('Export here'), title: vscode.l10n.t('Choose the folder to write the files in'), defaultUri: vscode.Uri.file(start) });
        return picked?.[0]?.fsPath;
      }
      const extension = FORMAT_EXTENSION[format];
      const filters: Record<string, string[]> = format === 'sql' ? { [vscode.l10n.t('SQL files')]: ['sql'] } : format.startsWith('csv') ? { [vscode.l10n.t('CSV files')]: ['csv'] } : format === 'tsv' ? { [vscode.l10n.t('Tab-separated files')]: ['tsv', 'tab'] } : { [vscode.l10n.t('JSON files')]: ['json', 'ndjson', 'jsonl'] };
      const picked = await vscode.window.showSaveDialog({ title: vscode.l10n.t('Export to a file'), saveLabel: vscode.l10n.t('Export'), defaultUri: vscode.Uri.file(current.trim() === '' ? path.join(start, `export.${extension}`) : current), filters: { ...filters, [vscode.l10n.t('All files')]: ['*'] } });
      return picked?.fsPath;
    },
  };

  async function pickConnection(): Promise<string | undefined> {
    const profiles = deps.store.list();
    if (profiles.length === 0) {
      void showInfo('Add a connection first.');
      return undefined;
    }
    if (profiles.length === 1) return profiles[0].id;
    const picked = await showPick(
      profiles.map((p) => ({ label: p.name, description: p.engine, id: p.id })),
      { title: vscode.l10n.t('Export'), placeHolder: vscode.l10n.t('Which connection?') },
    );
    return picked?.id;
  }

  async function open(node: Node | undefined): Promise<ExportSession | undefined> {
    const where = node ? targetOf(node) : undefined;
    if (node && !where) {
      void showInfo('Choose a connection, a schema, a table, a view or a column to export.');
      return undefined;
    }
    const conn = where?.conn ?? (await pickConnection());
    if (!conn) return undefined;
    const profile = deps.store.get(conn);
    if (!profile) return undefined;
    const target = where?.target ?? ({ scope: 'database' } as const);

    const root = vscode.Uri.joinPath(deps.extensionUri, 'dist', 'webview');
    const title = target.scope === 'database' ? `Export ${profile.name}` : target.scope === 'schema' ? `Export ${target.schema}` : `Export ${target.object}`;
    const panel = vscode.window.createWebviewPanel(EXPORT_VIEW_TYPE, title, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [root], retainContextWhenHidden: true });
    panel.iconPath = { light: vscode.Uri.joinPath(deps.extensionUri, 'media', 'table-light.svg'), dark: vscode.Uri.joinPath(deps.extensionUri, 'media', 'table-dark.svg') };
    deps.themes.bindPanel(panel, (themeCss) => viewerHtml(panel.webview, root, 'export', 'DBX export', themeCss));

    const init = async (): Promise<PageInit> => {
      let schemas: string[];
      try {
        schemas = (await deps.manager.schemas(conn)).map((s) => s.name);
      } catch (err) {
        deps.log.warn(`The export page could not list the schemas of ${profile.name}: ${message(err)}`);
        schemas = [];
      }
      const settings = csvSettings();
      const stored = deps.state.get<Partial<PageChoices>>(CHOICES_KEY) ?? {};
      return {
        connName: profile.name,
        engine: profile.engine,
        schemas,
        target,
        folder: startFolder(deps.state),
        separator: path.sep,
        last: { ...DEFAULT_CHOICES, header: settings.header, nullText: settings.nullText, ...stored },
        defaults: { header: settings.header, nullText: settings.nullText },
        label: target.scope === 'database' ? (profile.engine === 'sqlite' ? path.basename(profile.database).replace(/\.[^.]+$/, '') || profile.name : profile.database || profile.name) : target.scope === 'schema' ? target.schema : target.object,
      };
    };
    const session = new ExportSession(deps, hooks, panel, conn, init, (closed) => sessions.delete(closed));
    sessions.add(session);
    return session;
  }

  return { open, sessions, hooks };
}
