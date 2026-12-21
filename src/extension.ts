import { mark, markActivated, markActivateStart, markEvaluated } from './spike/boot.ts';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ConnectionManager } from './core/connectionManager.ts';
import { HostKeyTrust } from './core/hostKeys.ts';
import { registerEr } from './er/index.ts';
import { registerImport } from './import/index.ts';
import { registerMcp, type McpApi } from './mcp/index.ts';
import { registerQueries } from './queries/index.ts';
import { registerMongo, type MongoApi } from './mongo/commands.ts';
import { MongoManager } from './mongo/manager.ts';
import { MongoTree } from './mongo/tree.ts';
import { registerRedis, type RedisApi } from './redis/commands.ts';
import { RedisManager } from './redis/manager.ts';
import { RedisTree } from './redis/tree.ts';
import { ConnectionStore } from './core/connectionStore.ts';
import { MetadataStore } from './core/metadataStore.ts';
import { PinStore } from './core/pinStore.ts';
import { cacheMs } from './core/settings.ts';
import { TableStates } from './table/viewState.ts';
import { registerSupportCommands } from './core/support.ts';
import { WorkerClient } from './core/workerClient.ts';
import { registerDdl, type DdlApi } from './ddl/index.ts';
import { registerExplorerCommands } from './explorer/commands.ts';
import { registerExport, type ExportApi } from './export/index.ts';
import { registerIntellisense, type IntellisenseApi } from './intellisense/index.ts';
import { ExplorerProvider, VIEW_ID } from './explorer/provider.ts';
import { registerSpike } from './spike/register.ts';
import { registerSql, type SqlApi } from './sql/index.ts';
import { registerTableViewer, type TableEditorProvider } from './table/provider.ts';
import { registerThemeCommands } from './theme/commands.ts';
import { registerSettingsPanel } from './settings/panel.ts';
import { ThemeService } from './theme/service.ts';
import { applyLanguage } from './core/language.ts';
import { initEngineIcons } from './core/engineIcons.ts';

/** Exposed to the integration tests; not a public API. */
export interface ExtensionApi {
  store: ConnectionStore;
  manager: ConnectionManager;
  metadata: MetadataStore;
  pins: PinStore;
  themes: ThemeService;
  explorer: ExplorerProvider;
  tables: TableEditorProvider;
  /** What the viewer remembers of each table (widths, columns, sort, filter, frozen columns); the integration tests clear it between sections. */
  tableStates: TableStates;
  sql: SqlApi;
  intellisense: IntellisenseApi;
  ddl: DdlApi;
  export: ExportApi;
  mcp: McpApi;
  redis: RedisApi;
  redisManager: RedisManager;
  mongo: MongoApi;
  mongoManager: MongoManager;
}

markEvaluated();

export function activate(context: vscode.ExtensionContext): ExtensionApi | undefined {
  markActivateStart();
  const initialLanguage = applyLanguage(context.extensionPath);
  initEngineIcons(context.extensionPath);
  const log = vscode.window.createOutputChannel('DBX', { log: true });
  const store = new ConnectionStore(context.secrets, log);
  const worker = new WorkerClient(path.join(context.extensionPath, 'dist', 'dataWorker.js'), (reason) => manager.workerExited(reason), path.join(context.globalStorageUri.fsPath, 'compile-cache'), initialLanguage.bundle);
  const manager = new ConnectionManager(store, worker, log, { hostKeys: new HostKeyTrust(context.globalState), file: path.join(context.extensionPath, 'dist', 'ssh.js') });
  const metadata = new MetadataStore(manager, { ttlMs: cacheMs(), onRefreshed: (ref) => explorer.refreshConnection(ref.conn) });
  mark('worker and manager');
  const pins = new PinStore(context.globalState);
  const themes = new ThemeService(context, log);
  const redisManager = new RedisManager(store, manager, log, path.join(context.extensionPath, 'dist', 'redis.js'));
  const redisTree = new RedisTree(store, redisManager);
  const mongoManager = new MongoManager(store, manager, log, path.join(context.extensionPath, 'dist', 'mongo.js'));
  const mongoTree = new MongoTree(store, mongoManager);
  const explorer = new ExplorerProvider(store, manager, metadata, pins, themes, redisTree, redisManager, mongoTree, mongoManager);
  const view = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: explorer, showCollapseAll: true, canSelectMany: true });
  mark('tree');
  const tableStates = new TableStates(context.globalState);
  const viewer = registerTableViewer(context.extensionUri, { manager, store, log, themes, states: tableStates });
  mark('table viewer');
  // Something that ran changed tables, views or columns: what is cached about the connection is out of date, and so is its tree.
  const schemaChanged = (conn: string): void => {
    metadata.invalidate(conn);
    explorer.refreshConnection(conn);
  };
  const sql = registerSql(context, { manager, store, log, themes, schemaChanged });

  mark('sql');
  const intellisense = registerIntellisense({ documents: sql.api.documents, manager, store, metadata, log }, context.extensionPath);

  mark('intellisense');
  const ddl = registerDdl({ manager, store, metadata, sql: sql.api, log, extensionUri: context.extensionUri, themes, schemaChanged }, context.extensionPath);

  mark('ddl');
  const exporter = registerExport({ manager, store, metadata, log, extensionUri: context.extensionUri, themes, state: context.globalState }, context.extensionPath);
  mark('export');
  const mcp = registerMcp({ context, store, manager, log });
  mark('mcp');
  const settings = registerSettingsPanel({
    extensionUri: context.extensionUri,
    store,
    themes,
    manager,
    redisManager,
    mongoManager,
    mcp: mcp.api,
    log,
    state: context.globalState,
    globalStorageUri: context.globalStorageUri,
    version: String((context.extension.packageJSON as { version?: string }).version ?? '0'),
  });
  mark('settings');
  const redis = registerRedis({
    store,
    redis: redisManager,
    tree: redisTree,
    themes,
    extensionUri: context.extensionUri,
    log,
    state: context.globalState,
    refresh: (conn) => explorer.invalidate({ kind: 'redisConn', conn }),
    markIdle: (conn) => explorer.markIdle(conn),
    clearIdle: (conn) => explorer.clearIdle(conn),
  });
  mark('redis');
  const mongo = registerMongo({
    store,
    mongo: mongoManager,
    tree: mongoTree,
    themes,
    extensionUri: context.extensionUri,
    log,
    state: context.globalState,
    refresh: (conn) => explorer.invalidate({ kind: 'mongoConn', conn }),
    markIdle: (conn) => explorer.markIdle(conn),
    clearIdle: (conn) => explorer.clearIdle(conn),
  });
  mark('mongo');
  context.subscriptions.push(
    log,
    store,
    store.onDidChange(() => {
      // a connection that is gone takes what its tables were left like with it
      const known = new Set(store.list().map((p) => p.id));
      for (const conn of tableStates.connections()) if (!known.has(conn)) tableStates.forget(conn);
    }),
    manager,
    redisManager,
    mongoManager,
    explorer,
    themes,
    view,
    { dispose: () => void worker.dispose() },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('dbx.explorer.cacheSeconds')) metadata.setTtl(cacheMs());
      if (e.affectsConfiguration('dbx.explorer.showSystemSchemas')) {
        for (const profile of store.list()) metadata.invalidate(profile.id);
        explorer.refresh();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('dbx.language')) return;
      const active = applyLanguage(context.extensionPath);
      worker.setLanguage(active.bundle);
      themes.refreshPages();
      explorer.refresh();
    }),
    ...registerExplorerCommands({ store, manager, metadata, pins, explorer, redis: redis.handlers, mongo: mongo.handlers, selected: () => view.selection }),
    // F2 renames a connection or a folder, and only those
    view.onDidChangeSelection((e) => {
      const [only] = e.selection;
      const renameable = e.selection.length === 1 && (only.kind === 'group' || only.kind === 'connection' || only.kind === 'redisConn' || only.kind === 'mongoConn');
      void vscode.commands.executeCommand('setContext', 'dbx.renameable', renameable);
    }),
    ...registerSupportCommands({ log, store, manager, redis: redisManager, mongo: mongoManager, extension: context.extension }),
    ...registerThemeCommands(themes),
    ...viewer.disposables,
    ...sql.disposables,
    ...intellisense.disposables,
    ...ddl.disposables,
    ...exporter.disposables,
    ...mcp.disposables,
    ...settings,
    ...redis.disposables,
    ...mongo.disposables,
    ...registerImport({ manager, store, sql: sql.api, log, schemaChanged }),
    ...registerEr({ store, metadata, log, themes, extensionUri: context.extensionUri }),
    ...registerQueries({ store, documents: sql.api.documents, globalStorage: context.globalStorageUri, log }),
    ...registerSpike(context),
  );
  markActivated();
  // What `activate` returns is handed to any other extension that asks for it (`getExtension(...).exports`), and these objects
  // read saved passwords and run SQL: only the integration tests get them.
  if (context.extensionMode !== vscode.ExtensionMode.Test) return undefined;
  return { store, manager, metadata, pins, themes, explorer, tables: viewer.provider, tableStates, sql: sql.api, intellisense: intellisense.api, ddl: ddl.api, export: exporter.api, mcp: mcp.api, redis: redis.api, redisManager, mongo: mongo.api, mongoManager };
}

export function deactivate(): void {}
