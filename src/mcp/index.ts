// The MCP server inside the extension: off until the person turns it on, on 127.0.0.1 behind a token, and it can only read the connections the
// person names. This file is the part that needs VS Code: settings, the token in the keychain, the commands that hand out the setup, and the status bar.
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import { allowedIds, migratedList, projectMcpConfig } from './allow.ts';
import { createBackend } from './backend.ts';
import { createHandler, type McpConnection, type McpOptions } from './core.ts';
import { startMcpHttp, type McpHttp } from './http.ts';
import { showError, showWarning, showInfo, showPick } from '../ui/messages.ts';

export interface McpDeps {
  context: vscode.ExtensionContext;
  store: ConnectionStore;
  manager: ConnectionManager;
  log: vscode.LogOutputChannel;
}

const TOKEN_KEY = 'dbx.mcp.token';
const config = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('dbx.mcp');

const enabled = (): boolean => config().get<boolean>('enabled', false);
const port = (): number => Math.min(65535, Math.max(1024, Math.floor(config().get<number>('port', 47865))));
const allowedEntries = (): string[] => (config().get<unknown[]>('connections', []) ?? []).filter((v): v is string => typeof v === 'string');

class McpService implements vscode.Disposable {
  private readonly deps: McpDeps;
  private server: McpHttp | undefined;
  private starting: Promise<void> | undefined;
  /** The port the server wanted but another process (another window of the editor, usually) already holds. */
  private busy: number | undefined;
  private readonly item: vscode.StatusBarItem;
  private readonly changed = new vscode.EventEmitter<void>();
  /** Fired whenever the status bar changes: who shows the server (the settings hub) follows it. */
  readonly onDidChange = this.changed.event;

  constructor(deps: McpDeps) {
    this.deps = deps;
    this.item = vscode.window.createStatusBarItem('dbx.mcp', vscode.StatusBarAlignment.Right, 50);
    this.item.name = 'DBX MCP server';
    this.item.command = 'dbx.mcp.menu';
  }

  /** The connections the person allowed, as they are now (the list is by id, so a rename does not take the access away). */
  allowed(): McpConnection[] {
    const ids = allowedIds(allowedEntries(), this.deps.store.list());
    return this.deps.store
      .list()
      .filter((p) => ids.has(p.id))
      .map((p) => ({ id: p.id, name: p.name, engine: p.engine, database: p.database, ...(p.environment ? { environment: p.environment } : {}) }));
  }

  get running(): number | undefined {
    return this.server?.port;
  }

  /** What a settings page needs to show the server: on or off, where, and for whom. Never the token. */
  status(): McpStatus {
    return {
      enabled: enabled(),
      port: port(),
      ...(this.server ? { running: this.server.port } : {}),
      ...(this.busy !== undefined ? { busy: this.busy } : {}),
      shared: this.allowed().map((c) => ({ id: c.id, name: c.name })),
    };
  }

  async token(): Promise<string> {
    const { secrets } = this.deps.context;
    let token = await secrets.get(TOKEN_KEY);
    if (!token) {
      token = randomBytes(32).toString('base64url');
      await secrets.store(TOKEN_KEY, token);
    }
    return token;
  }

  async regenerate(): Promise<void> {
    await this.deps.context.secrets.store(TOKEN_KEY, randomBytes(32).toString('base64url'));
    await this.sync(true);
  }

  /** Rewrites names in the list as ids, once: from then on a connection can be renamed without losing its access. */
  async migrate(): Promise<void> {
    const list = migratedList(allowedEntries(), this.deps.store.list());
    if (list) await config().update('connections', list, vscode.ConfigurationTarget.Global);
  }

  /**
   * Makes the server match the settings: running when it is enabled, stopped when it is not. `quiet` is for the start of a window:
   * a port another window already holds is then noted in the status bar instead of in a message nobody asked for.
   */
  sync(restart = false, quiet = false): Promise<void> {
    this.starting = (this.starting ?? Promise.resolve()).then(() => this.apply(restart, quiet)).catch((err) => this.deps.log.error(`MCP: ${err instanceof Error ? err.message : String(err)}`));
    return this.starting;
  }

  private async apply(restart: boolean, quiet: boolean): Promise<void> {
    const wanted = enabled();
    if (this.server && (!wanted || restart || this.server.port !== port())) {
      await this.server.close();
      this.server = undefined;
      this.deps.log.info('MCP server stopped');
    }
    this.busy = undefined;
    if (wanted && !this.server) {
      const options: McpOptions = {
        version: String((this.deps.context.extension.packageJSON as { version?: string }).version ?? '0'),
        maxRows: Math.min(5000, Math.max(1, Math.floor(config().get<number>('maxRows', 1000)))),
        defaultRows: Math.min(1000, Math.max(1, Math.floor(config().get<number>('defaultRows', 100)))),
        timeoutMs: Math.max(1, config().get<number>('timeoutSeconds', 30)) * 1000,
      };
      const backend = createBackend({ db: this.deps.manager, allowed: () => this.allowed(), audit: (line) => this.deps.log.info(`[mcp] ${line}`) });
      try {
        this.server = await startMcpHttp({ port: port(), token: await this.token(), handler: createHandler(backend, options), log: (line) => this.deps.log.warn(`[mcp] ${line}`) });
        this.deps.log.info(`MCP server listening on 127.0.0.1:${this.server.port} for ${this.allowed().length} connection(s)`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const inUse = /EADDRINUSE/.test(message);
        if (inUse) this.busy = port();
        this.deps.log.warn(`MCP could not start: ${message}`);
        if (!(inUse && quiet)) void showError(inUse ? vscode.l10n.t('DBX MCP: port {0} is in use. Choose another in dbx.mcp.port.', port()) : vscode.l10n.t('DBX MCP could not start: {0}', message));
      }
    }
    this.refresh();
  }

  refresh(): void {
    if (this.busy !== undefined) {
      this.item.text = `$(warning) ${vscode.l10n.t('MCP · port in use')}`;
      this.item.tooltip = new vscode.MarkdownString(vscode.l10n.t('The MCP server could not start: port {0} is held by another program, most likely another window of this editor that is already serving it. A client can use that one; or choose another port in `dbx.mcp.port`.', this.busy));
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      this.item.show();
      this.changed.fire();
      return;
    }
    if (!this.server) {
      this.item.hide();
      this.changed.fire();
      return;
    }
    const n = this.allowed().length;
    this.item.text = `$(plug) MCP${n === 0 ? ` ${vscode.l10n.t('(no connections)')}` : ` · ${n}`}`;
    this.item.tooltip = new vscode.MarkdownString(
      n === 0
        ? vscode.l10n.t('DBX MCP server is on (127.0.0.1:{0}) but shares **no connections**: choose which with *DBX: MCP: Choose Connections*.', this.server.port)
        : vscode.l10n.t('DBX MCP server is on (127.0.0.1:{0}), read-only, for: {1}.', this.server.port, this.allowed().map((c) => c.name).join(', ')),
    );
    this.item.backgroundColor = n === 0 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.item.show();
    this.changed.fire();
  }

  dispose(): void {
    void this.server?.close();
    this.item.dispose();
    this.changed.dispose();
  }
}

export interface McpStatus {
  enabled: boolean;
  port: number;
  running?: number;
  busy?: number;
  shared: readonly { id: string; name: string }[];
}

/** Exposed to the integration tests; not a public API. */
export interface McpApi {
  /** The port the server listens on, or nothing when it is off. */
  running(): number | undefined;
  token(): Promise<string>;
  /** The server's state for a settings page, without the token. */
  state(): McpStatus;
  /** Fired when the state changes (started, stopped, port busy, shared list changed). */
  onDidChange: vscode.Event<void>;
}

export function registerMcp(deps: McpDeps): { api: McpApi; disposables: vscode.Disposable[] } {
  const service = new McpService(deps);
  const url = (): string => `http://127.0.0.1:${service.running ?? port()}/mcp`;

  async function ensureOn(): Promise<boolean> {
    if (service.running !== undefined) return true;
    const answer = await showInfo('The DBX MCP server is off.', 'Turn On');
    if (answer !== 'Turn On') return false;
    await config().update('enabled', true, vscode.ConfigurationTarget.Global);
    await service.sync();
    return service.running !== undefined;
  }

  async function warnNoConnections(): Promise<void> {
    if (service.allowed().length > 0) return;
    const answer = await showWarning('No connection is shared yet: a client could connect but would see nothing.', 'Choose Connections');
    if (answer === 'Choose Connections') await chooseConnections();
  }

  async function copy(text: string, what: string): Promise<void> {
    await vscode.env.clipboard.writeText(text);
    void showInfo(vscode.l10n.t('{0} copied. It holds the token: keep it out of repositories and chats.', what));
  }

  async function chooseConnections(): Promise<void> {
    const profiles = deps.store.list();
    if (profiles.length === 0) return void showInfo('There are no connections yet.');
    const ids = allowedIds(allowedEntries(), profiles);
    const picked = await showPick(
      profiles.map((p) => ({ label: p.name, id: p.id, description: [p.engine, p.environment].filter(Boolean).join(' · '), detail: p.environment === 'production' || p.environment === 'prod' ? 'Production: what a query returns goes to the model.' : undefined, picked: ids.has(p.id) })),
      { canPickMany: true, title: vscode.l10n.t('Connections the MCP server may read'), placeHolder: vscode.l10n.t('Everything a query returns is sent to the model, so share only what you are happy to show it') },
    );
    if (!picked) return;
    await config().update('connections', picked.map((p: { id: string }) => p.id), vscode.ConfigurationTarget.Global);
    service.refresh();
  }

  async function writeProjectConfig(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return void showInfo('Open a folder first: the .mcp.json entry goes in its root.');
    if (!(await ensureOn())) return;
    const uri = vscode.Uri.joinPath(folder.uri, '.mcp.json');
    let existing: string | undefined;
    try {
      existing = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    } catch (err) {
      if ((err as { code?: string }).code !== 'FileNotFound') return void showError(vscode.l10n.t('DBX MCP: could not read the .mcp.json: {0}', err instanceof Error ? err.message : String(err)));
    }
    let merged: ReturnType<typeof projectMcpConfig>;
    try {
      merged = projectMcpConfig(existing, url());
    } catch (err) {
      return void showError(vscode.l10n.t(err instanceof Error ? err.message : String(err)));
    }
    if (!merged.changed) return void showInfo('The .mcp.json entry for DBX is already there.');
    try {
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(merged.text));
    } catch (err) {
      return void showError(vscode.l10n.t('DBX MCP: could not write the .mcp.json: {0}', err instanceof Error ? err.message : String(err)));
    }
    void showInfo('The .mcp.json entry for DBX was written in this project. Set DBX_MCP_TOKEN to the token (DBX: MCP: Copy Token): it is not stored in the file.');
  }

  const commands: [string, () => Promise<void> | void][] = [
    ['dbx.mcp.enable', async () => (await config().update('enabled', true, vscode.ConfigurationTarget.Global), service.sync(), warnNoConnections())],
    ['dbx.mcp.disable', async () => (await config().update('enabled', false, vscode.ConfigurationTarget.Global), service.sync())],
    ['dbx.mcp.chooseConnections', chooseConnections],
    [
      'dbx.mcp.copyClaudeCommand',
      async () => {
        if (!(await ensureOn())) return;
        await warnNoConnections();
        await copy(`claude mcp add --transport http dbx ${url()} --header "Authorization: Bearer ${await service.token()}"`, vscode.l10n.t('The command'));
      },
    ],
    [
      'dbx.mcp.copyClaudeUserCommand',
      async () => {
        if (!(await ensureOn())) return;
        await warnNoConnections();
        await copy(`claude mcp add --transport http --scope user dbx ${url()} --header "Authorization: Bearer ${await service.token()}"`, vscode.l10n.t('The command'));
      },
    ],
    [
      'dbx.mcp.copyClaudeProjectCommand',
      async () => {
        if (!(await ensureOn())) return;
        await warnNoConnections();
        // Project scope lands in a .mcp.json meant to be shared, so the token travels as an environment variable, never in the command.
        await copy(`claude mcp add --transport http --scope project dbx ${url()} --header 'Authorization: Bearer \${DBX_MCP_TOKEN}'`, vscode.l10n.t('The command for Claude Code in this project (set DBX_MCP_TOKEN to the token: copy it with DBX: MCP: Copy Token)'));
      },
    ],
    ['dbx.mcp.writeProjectConfig', writeProjectConfig],
    [
      'dbx.mcp.copyConfig',
      async () => {
        if (!(await ensureOn())) return;
        await warnNoConnections();
        // the token stays out of the file: the client reads it from an environment variable
        await copy(JSON.stringify({ mcpServers: { dbx: { type: 'http', url: url(), headers: { Authorization: 'Bearer ${DBX_MCP_TOKEN}' } } } }, null, 2), vscode.l10n.t('The .mcp.json entry (set the DBX_MCP_TOKEN variable to the token: copy it with DBX: MCP: Copy Token)'));
      },
    ],
    [
      'dbx.mcp.copyToken',
      async () => {
        if (!(await ensureOn())) return;
        await copy(await service.token(), vscode.l10n.t('The token'));
      },
    ],
    [
      'dbx.mcp.regenerateToken',
      async () => {
        const answer = await showWarning('Make a new token?', { modal: true, detail: 'Every client that uses the old one stops working until it is given the new one.' }, 'Make New Token');
        if (answer === 'Make New Token') await service.regenerate();
      },
    ],
    [
      'dbx.mcp.menu',
      async () => {
        // Off, there is one thing to offer: turning it on. Nothing of it runs, is stored or shows until then.
        const items: (vscode.QuickPickItem & { id: string })[] = !enabled()
          ? [{ label: '$(debug-start) Turn on', id: 'dbx.mcp.enable' }]
          : [
              { label: '$(copy) Copy the command for Claude Code', id: 'dbx.mcp.copyClaudeCommand' },
              { label: '$(copy) Copy the command for Claude Code in all projects', id: 'dbx.mcp.copyClaudeUserCommand' },
              { label: '$(copy) Copy the command for Claude Code in this project', id: 'dbx.mcp.copyClaudeProjectCommand' },
              { label: '$(json) Write a .mcp.json entry in this project', id: 'dbx.mcp.writeProjectConfig' },
              { label: '$(json) Copy a .mcp.json entry', id: 'dbx.mcp.copyConfig' },
              { label: '$(key) Copy the token', id: 'dbx.mcp.copyToken' },
              { label: '$(database) Choose connections', id: 'dbx.mcp.chooseConnections' },
              { label: '$(refresh) New token', id: 'dbx.mcp.regenerateToken' },
              { label: '$(debug-stop) Turn off', id: 'dbx.mcp.disable' },
            ];
        const pick = await showPick(items, { placeHolder: !enabled() ? 'The MCP server is off' : service.running === undefined ? 'The MCP server is on but not running' : vscode.l10n.t('MCP server on {0}', url()) });
        if (pick) await vscode.commands.executeCommand(pick.id);
      },
    ],
  ];

  // The editor's own MCP discovery: DBX declares itself like any other MCP server, and the editor holds the token in
  // memory, never in a file. Off means not offered; another window holding the port still serves this one.
  const mcpChanged = new vscode.EventEmitter<void>();
  const version = String((deps.context.extension.packageJSON as { version?: string }).version ?? '0');
  const definition = async (): Promise<vscode.McpHttpServerDefinition | undefined> => {
    if (!enabled()) return undefined;
    if (service.running === undefined && service.status().busy === undefined) await service.sync(false, true);
    if (service.running === undefined && service.status().busy === undefined) return undefined;
    return new vscode.McpHttpServerDefinition(vscode.l10n.t('DBX databases'), vscode.Uri.parse(url()), { Authorization: `Bearer ${await service.token()}` }, version);
  };
  const provider: vscode.McpServerDefinitionProvider = {
    onDidChangeMcpServerDefinitions: mcpChanged.event,
    provideMcpServerDefinitions: () => definition().then((d) => (d ? [d] : [])),
    resolveMcpServerDefinition: async (server) => {
      const fresh = await definition();
      if (!fresh || !(server instanceof vscode.McpHttpServerDefinition)) return fresh;
      server.uri = fresh.uri;
      server.headers = fresh.headers;
      return server;
    },
  };
  const unsubscribe = service.onDidChange(() => mcpChanged.fire());
  let providerDisposable: vscode.Disposable | undefined;
  try {
    providerDisposable = vscode.lm.registerMcpServerDefinitionProvider('dbx.mcp', provider);
  } catch (err) {
    deps.log.warn(`MCP: could not register with the editor's MCP discovery: ${err instanceof Error ? err.message : String(err)}`);
  }

  // A failure to rewrite the list is not a reason to keep the server off: the names it has still work, and the next store change tries again.
  const migrate = (): Promise<void> =>
    service.migrate().catch((err) => deps.log.warn(`MCP: could not turn the allowed connections into ids: ${err instanceof Error ? err.message : String(err)}`));

  // A window starts the server when it opens (the activation is at the end of the start-up), after the connections it shares are by id.
  void migrate().then(() => service.sync(false, true));
  const disposables = [
    service,
    mcpChanged,
    unsubscribe,
    ...(providerDisposable ? [providerDisposable] : []),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('dbx.mcp.enabled') || e.affectsConfiguration('dbx.mcp.port') || e.affectsConfiguration('dbx.mcp.maxRows') || e.affectsConfiguration('dbx.mcp.defaultRows') || e.affectsConfiguration('dbx.mcp.timeoutSeconds')) void service.sync(true);
      // (a name written in the list is turned into the id of its connection right away: renaming it later must not take the access away)
      else if (e.affectsConfiguration('dbx.mcp.connections')) void migrate().then(() => service.refresh());
    }),
    deps.store.onDidChange(() => void migrate().then(() => service.refresh())),
    ...commands.map(([id, run]) => vscode.commands.registerCommand(id, run)),
  ];
  return { api: { running: () => service.running, token: () => service.token(), state: () => service.status(), onDidChange: service.onDidChange }, disposables };
}
