// The MCP server inside the extension: off until the person turns it on, on 127.0.0.1 behind a token, and it can only read the connections the
// person names. This file is the part that needs VS Code: settings, the token in the keychain, the commands that hand out the setup, and the status bar.
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import { createBackend } from './backend.ts';
import { createHandler, type McpConnection, type McpOptions } from './core.ts';
import { startMcpHttp, type McpHttp } from './http.ts';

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
const allowedNames = (): string[] => (config().get<unknown[]>('connections', []) ?? []).filter((v): v is string => typeof v === 'string');

class McpService implements vscode.Disposable {
  private readonly deps: McpDeps;
  private server: McpHttp | undefined;
  private starting: Promise<void> | undefined;
  private readonly item: vscode.StatusBarItem;

  constructor(deps: McpDeps) {
    this.deps = deps;
    this.item = vscode.window.createStatusBarItem('dbx.mcp', vscode.StatusBarAlignment.Right, 50);
    this.item.name = 'DBX MCP server';
    this.item.command = 'dbx.mcp.menu';
  }

  /** The connections the person allowed, by name or id, as they are now. */
  allowed(): McpConnection[] {
    const names = new Set(allowedNames());
    return this.deps.store
      .list()
      .filter((p) => names.has(p.name) || names.has(p.id))
      .map((p) => ({ id: p.id, name: p.name, engine: p.engine, database: p.database, ...(p.environment ? { environment: p.environment } : {}) }));
  }

  get running(): number | undefined {
    return this.server?.port;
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

  /** Makes the server match the settings: running when it is enabled, stopped when it is not. */
  sync(restart = false): Promise<void> {
    this.starting = (this.starting ?? Promise.resolve()).then(() => this.apply(restart)).catch((err) => this.deps.log.error(`MCP: ${err instanceof Error ? err.message : String(err)}`));
    return this.starting;
  }

  private async apply(restart: boolean): Promise<void> {
    const wanted = enabled();
    if (this.server && (!wanted || restart || this.server.port !== port())) {
      await this.server.close();
      this.server = undefined;
      this.deps.log.info('MCP server stopped');
    }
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
        void vscode.window.showErrorMessage(/EADDRINUSE/.test(message) ? `DBX MCP: port ${port()} is in use. Choose another in dbx.mcp.port.` : `DBX MCP could not start: ${message}`);
      }
    }
    this.refresh();
  }

  refresh(): void {
    if (!this.server) return void this.item.hide();
    const n = this.allowed().length;
    this.item.text = `$(plug) MCP${n === 0 ? ' (no connections)' : ` · ${n}`}`;
    this.item.tooltip = new vscode.MarkdownString(
      n === 0
        ? `DBX MCP server is on (127.0.0.1:${this.server.port}) but shares **no connections**: choose which with *DBX: MCP: Choose Connections*.`
        : `DBX MCP server is on (127.0.0.1:${this.server.port}), read-only, for: ${this.allowed().map((c) => c.name).join(', ')}.`,
    );
    this.item.backgroundColor = n === 0 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.item.show();
  }

  dispose(): void {
    void this.server?.close();
    this.item.dispose();
  }
}

/** Exposed to the integration tests; not a public API. */
export interface McpApi {
  /** The port the server listens on, or nothing when it is off. */
  running(): number | undefined;
  token(): Promise<string>;
}

export function registerMcp(deps: McpDeps): { api: McpApi; disposables: vscode.Disposable[] } {
  const service = new McpService(deps);
  const url = (): string => `http://127.0.0.1:${service.running ?? port()}/mcp`;

  async function ensureOn(): Promise<boolean> {
    if (service.running !== undefined) return true;
    const answer = await vscode.window.showInformationMessage('The DBX MCP server is off.', 'Turn On');
    if (answer !== 'Turn On') return false;
    await config().update('enabled', true, vscode.ConfigurationTarget.Global);
    await service.sync();
    return service.running !== undefined;
  }

  async function warnNoConnections(): Promise<void> {
    if (service.allowed().length > 0) return;
    const answer = await vscode.window.showWarningMessage('No connection is shared yet: a client could connect but would see nothing.', 'Choose Connections');
    if (answer === 'Choose Connections') await chooseConnections();
  }

  async function copy(text: string, what: string): Promise<void> {
    await vscode.env.clipboard.writeText(text);
    void vscode.window.showInformationMessage(`${what} copied. It holds the token: keep it out of repositories and chats.`);
  }

  async function chooseConnections(): Promise<void> {
    const profiles = deps.store.list();
    if (profiles.length === 0) return void vscode.window.showInformationMessage('There are no connections yet.');
    const names = new Set(allowedNames());
    const picked = await vscode.window.showQuickPick(
      profiles.map((p) => ({ label: p.name, description: [p.engine, p.environment].filter(Boolean).join(' · '), detail: p.environment === 'production' || p.environment === 'prod' ? 'Production: what a query returns goes to the model.' : undefined, picked: names.has(p.name) || names.has(p.id) })),
      { canPickMany: true, title: 'Connections the MCP server may read', placeHolder: 'Everything a query returns is sent to the model, so share only what you are happy to show it' },
    );
    if (!picked) return;
    await config().update('connections', picked.map((p) => p.label), vscode.ConfigurationTarget.Global);
    service.refresh();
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
        await copy(`claude mcp add --transport http dbx ${url()} --header "Authorization: Bearer ${await service.token()}"`, 'The command');
      },
    ],
    [
      'dbx.mcp.copyConfig',
      async () => {
        if (!(await ensureOn())) return;
        await warnNoConnections();
        // the token stays out of the file: the client reads it from an environment variable
        await copy(JSON.stringify({ mcpServers: { dbx: { type: 'http', url: url(), headers: { Authorization: 'Bearer ${DBX_MCP_TOKEN}' } } } }, null, 2), 'The .mcp.json entry (set the DBX_MCP_TOKEN variable to the token: copy it with DBX: MCP: Copy Token)');
      },
    ],
    [
      'dbx.mcp.copyToken',
      async () => {
        if (!(await ensureOn())) return;
        await copy(await service.token(), 'The token');
      },
    ],
    [
      'dbx.mcp.regenerateToken',
      async () => {
        const answer = await vscode.window.showWarningMessage('Make a new token?', { modal: true, detail: 'Every client that uses the old one stops working until it is given the new one.' }, 'Make New Token');
        if (answer === 'Make New Token') await service.regenerate();
      },
    ],
    [
      'dbx.mcp.menu',
      async () => {
        const items: (vscode.QuickPickItem & { id: string })[] = [
          { label: '$(copy) Copy the command for Claude Code', id: 'dbx.mcp.copyClaudeCommand' },
          { label: '$(json) Copy a .mcp.json entry', id: 'dbx.mcp.copyConfig' },
          { label: '$(key) Copy the token', id: 'dbx.mcp.copyToken' },
          { label: '$(database) Choose connections', id: 'dbx.mcp.chooseConnections' },
          { label: '$(refresh) New token', id: 'dbx.mcp.regenerateToken' },
          { label: '$(debug-stop) Turn off', id: 'dbx.mcp.disable' },
        ];
        const pick = await vscode.window.showQuickPick(items, { placeHolder: service.running === undefined ? 'The MCP server is off' : `MCP server on ${url()}` });
        if (pick) await vscode.commands.executeCommand(pick.id);
      },
    ],
  ];

  void service.sync();
  const disposables = [
    service,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('dbx.mcp.enabled') || e.affectsConfiguration('dbx.mcp.port') || e.affectsConfiguration('dbx.mcp.maxRows') || e.affectsConfiguration('dbx.mcp.defaultRows') || e.affectsConfiguration('dbx.mcp.timeoutSeconds')) void service.sync(true);
      else if (e.affectsConfiguration('dbx.mcp.connections')) service.refresh();
    }),
    deps.store.onDidChange(() => service.refresh()),
    ...commands.map(([id, run]) => vscode.commands.registerCommand(id, run)),
  ];
  return { api: { running: () => service.running, token: () => service.token() }, disposables };
}
