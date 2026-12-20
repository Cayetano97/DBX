// SQL editors: the commands, the pieces behind them and how they are put together.
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import type { ConnectionProfile } from '../core/profiles.ts';
import { sqlHistorySize } from '../core/settings.ts';
import type { PageThemes } from '../theme/pages.ts';
import { qualifiedName, type Node } from '../explorer/model.ts';
import type { EngineKind } from '../worker/protocol.ts';
import { dialectInfo } from './dialect.ts';
import { SqlDocuments, isSql } from './documents.ts';
import { ago, HistoryStore, type HistoryEntry } from './history.ts';
import { formatDuration } from './model.ts';
import { PlanPanels } from './explain.ts';
import { exportResultSet } from './exportResult.ts';
import { ResultsView } from './resultsView.ts';
import { QueryService, type DocSession } from './service.ts';
import { Transactions } from './transactions.ts';
import { summarize } from './split.ts';
import { showWarning, showInfo } from '../ui/messages.ts';

/** Exposed to the integration tests; not a public API. */
export interface SqlApi {
  documents: SqlDocuments;
  service: QueryService;
  view: ResultsView;
  history: HistoryStore;
  /** Opens a new query editor on a connection, with this text in it. */
  openQuery(conn: string | undefined, text: string): Promise<vscode.TextEditor>;
}

export interface SqlDeps {
  manager: ConnectionManager;
  store: ConnectionStore;
  log: vscode.LogOutputChannel;
  themes: PageThemes;
  schemaChanged?(conn: string): void;
}

const connOf = (node?: Node): string | undefined => (node && 'conn' in node ? node.conn : undefined);

/** What a new query starts with when it is opened from a table. */
function selectFrom(engine: EngineKind, schema: string, name: string): string {
  const from = qualifiedName(engine, schema, name);
  const limit = dialectInfo(engine).limit;
  if (limit === 'top') return `select top (1000) * from ${from};\n`;
  return limit === 'fetch' ? `select * from ${from} fetch first 1000 rows only;\n` : `select * from ${from} limit 1000;\n`;
}

const STATUS_ICON = { done: 'check', failed: 'error', cancelled: 'circle-slash' } as const;

interface HistoryItem extends vscode.QuickPickItem {
  entry: HistoryEntry;
}


export function registerSql(context: vscode.ExtensionContext, deps: SqlDeps): { api: SqlApi; disposables: vscode.Disposable[] } {
  const { store } = deps;
  const documents = new SqlDocuments(context.workspaceState, store);
  const history = new HistoryStore(context.globalState, sqlHistorySize);
  // The view and the service need each other: the view stops runs, the service draws on the view.
  const stop = (key: string): Promise<void> => service.cancel(key);
  const view = new ResultsView({ extensionUri: context.extensionUri, manager: deps.manager, store, log: deps.log, themes: deps.themes, cancel: stop, exportSet: (session, set, viewedRows) => exportResultSet({ manager: deps.manager, store, log: deps.log }, session, set, viewedRows) });
  /** The session and connection of the editor that has the focus, once it has run something. */
  const activeTx = (): { session: DocSession; profile: ConnectionProfile } | undefined => {
    const doc = vscode.window.activeTextEditor?.document;
    const profile = doc ? documents.connectionOf(doc) : undefined;
    const session = doc ? service.sessionFor(doc) : undefined;
    return session && profile ? { session, profile } : undefined;
  };
  const transactions = new Transactions({ manager: deps.manager, log: deps.log, active: activeTx });
  const service = new QueryService({ manager: deps.manager, store, documents, results: view, history, log: deps.log, schemaChanged: deps.schemaChanged, transactions });

  async function openQuery(conn: string | undefined, text: string): Promise<vscode.TextEditor> {
    const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: text });
    if (conn && store.get(conn)) documents.bind(doc, conn);
    return vscode.window.showTextDocument(doc, { preview: false });
  }

  async function newQuery(node?: Node): Promise<void> {
    const direct = connOf(node);
    const profile = direct ? store.get(direct) : await documents.pick('Connection for the new query');
    if (!profile) return;
    const text = node?.kind === 'object' ? selectFrom(profile.engine, node.schema, node.name) : '';
    const editor = await openQuery(profile.id, text);
    const end = editor.document.positionAt(text.length);
    editor.selection = new vscode.Selection(end, end);
  }

  async function runActive(mode: 'statement' | 'all'): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !(isSql(editor.document) || documents.connectionOf(editor.document))) {
      void showInfo('Open a SQL editor first (DBX: New Query).');
      return;
    }
    await service.run(editor, mode);
  }

  const plans = new PlanPanels({ manager: deps.manager, store, log: deps.log, themes: deps.themes, extensionUri: context.extensionUri });

  async function explainActive(analyze: boolean): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !(isSql(editor.document) || documents.connectionOf(editor.document))) {
      void showInfo('Open a SQL editor first (DBX: New Query).');
      return;
    }
    const profile = await documents.ensure(editor.document);
    if (!profile) return;
    const statement = service.statementOf(editor, profile.engine);
    if (!statement || statement.trim() === '') {
      void showInfo('Put the cursor in a statement (or select it) to explain it.');
      return;
    }
    await plans.explain(profile, statement, analyze);
  }

  async function endTransaction(how: 'commit' | 'rollback'): Promise<void> {
    const active = activeTx();
    if (!active) return void showInfo('Open a SQL editor with a connection first.');
    await (how === 'commit' ? transactions.commit(active.session, active.profile) : transactions.rollback(active.session, active.profile));
  }

  async function selectConnection(): Promise<void> {
    const doc = vscode.window.activeTextEditor?.document;
    if (!doc) return;
    const profile = await documents.pick('Connection for this editor', documents.connectionOf(doc)?.id);
    if (profile) documents.bind(doc, profile.id);
  }

  async function openEntry(entry: HistoryEntry): Promise<void> {
    await openQuery(store.get(entry.conn) ? entry.conn : undefined, entry.sql);
  }

  function showHistory(): void {
    if (history.all().length === 0) {
      void showInfo('Nothing has been run yet.');
      return;
    }
    const COPY_BUTTON: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('copy'), tooltip: vscode.l10n.t('Copy the SQL') };
    const REMOVE_BUTTON: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: vscode.l10n.t('Remove from the history') };
    const pick = vscode.window.createQuickPick<HistoryItem>();
    pick.title = vscode.l10n.t('DBX query history');
    pick.placeholder = vscode.l10n.t('Search what was run; Enter opens it in a new editor');
    pick.matchOnDescription = true;
    pick.matchOnDetail = true;
    const refresh = (): void => {
      const now = Date.now();
      pick.items = history.all().map((entry) => ({
        label: `$(${STATUS_ICON[entry.status]}) ${summarize(entry.sql, 90)}`,
        description: [entry.connName, formatDuration(entry.ms), entry.rows !== undefined ? `${entry.rows.toLocaleString('en')} ${vscode.l10n.t(entry.rows === 1 ? 'row' : 'rows')}` : undefined].filter(Boolean).join(' · '),
        detail: `${ago(entry.at, now)}${entry.error ? ` · ${entry.error.split('\n')[0]}` : ''} — ${entry.sql.replace(/\s+/g, ' ').slice(0, 200)}`,
        buttons: [COPY_BUTTON, REMOVE_BUTTON],
        entry,
      }));
    };
    refresh();
    pick.onDidAccept(() => {
      const item = pick.selectedItems[0];
      pick.hide();
      if (item) void openEntry(item.entry);
    });
    pick.onDidTriggerItemButton(async (e) => {
      if (e.button === COPY_BUTTON) await vscode.env.clipboard.writeText(e.item.entry.sql);
      else {
        await history.remove(e.item.entry.id);
        refresh();
      }
    });
    pick.onDidHide(() => pick.dispose());
    pick.show();
  }

  async function clearHistory(): Promise<void> {
    const answer = await showWarning('Clear the query history?', { modal: true, detail: 'Only the list is cleared; nothing changes in any database.' }, 'Clear');
    if (answer === 'Clear') await history.clear();
  }

  const disposables = [
    documents,
    service,
    transactions,
    plans,
    vscode.window.registerWebviewViewProvider(ResultsView.viewType, view),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('dbx.sql.historySize')) void history.trim();
    }),
    vscode.commands.registerCommand('dbx.sql.newQuery', newQuery),
    vscode.commands.registerCommand('dbx.sql.run', () => runActive('statement')),
    vscode.commands.registerCommand('dbx.sql.runAll', () => runActive('all')),
    vscode.commands.registerCommand('dbx.sql.cancel', () => service.cancel()),
    vscode.commands.registerCommand('dbx.sql.commit', () => endTransaction('commit')),
    vscode.commands.registerCommand('dbx.sql.rollback', () => endTransaction('rollback')),
    vscode.commands.registerCommand('dbx.sql.transaction', () => transactions.menu()),
    vscode.commands.registerCommand('dbx.sql.explain', () => explainActive(false)),
    vscode.commands.registerCommand('dbx.sql.explainAnalyze', () => explainActive(true)),
    vscode.commands.registerCommand('dbx.sql.exportResult', () => exportResultSet({ manager: deps.manager, store, log: deps.log }, service.activeSession(), undefined)),
    vscode.commands.registerCommand('dbx.sql.selectConnection', selectConnection),
    vscode.commands.registerCommand('dbx.sql.history', showHistory),
    vscode.commands.registerCommand('dbx.sql.clearHistory', clearHistory),
  ];
  return { api: { documents, service, view, history, openQuery }, disposables };
}
