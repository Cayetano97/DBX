// The commands that help when something goes wrong: open the log, and copy what a bug report needs.
import * as os from 'node:os';
import * as vscode from 'vscode';
import type { MongoManager } from '../mongo/manager.ts';
import type { RedisManager } from '../redis/manager.ts';
import { showInfo } from '../ui/messages.ts';
import type { ConnectionManager } from './connectionManager.ts';
import type { ConnectionStore } from './connectionStore.ts';
import { buildDiagnostics } from './diagnostics.ts';

export interface SupportDeps {
  log: vscode.LogOutputChannel;
  store: ConnectionStore;
  manager: ConnectionManager;
  redis: RedisManager;
  mongo: MongoManager;
  extension: vscode.Extension<unknown>;
}

/** The `dbx.*` settings the person set (in their user or workspace settings), by name. */
function changedSettings(extension: vscode.Extension<unknown>): Record<string, unknown> {
  const properties = (extension.packageJSON as { contributes?: { configuration?: { properties?: Record<string, unknown> } } }).contributes?.configuration?.properties ?? {};
  const config = vscode.workspace.getConfiguration();
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(properties)) {
    const set = config.inspect(name);
    const value = set?.workspaceFolderValue ?? set?.workspaceValue ?? set?.globalValue;
    if (value !== undefined) out[name] = value;
  }
  return out;
}

export function diagnosticsText(deps: SupportDeps): string {
  const { store, manager, redis, mongo, extension } = deps;
  const connections = [
    ...store.list().map((p) => {
      const state = manager.state(p.id);
      return { engine: p.engine, state: state.kind, serverVersion: state.kind === 'connected' ? state.serverVersion : undefined };
    }),
    ...store.listRedis().map((p) => {
      const state = redis.state(p.id);
      return { engine: 'redis', state: state.kind, serverVersion: state.kind === 'connected' ? state.serverVersion : undefined };
    }),
    ...store.listMongo().map((p) => {
      const state = mongo.state(p.id);
      return { engine: 'mongodb', state: state.kind, serverVersion: state.kind === 'connected' ? state.serverVersion : undefined };
    }),
  ];
  return buildDiagnostics({
    extensionVersion: String((extension.packageJSON as { version?: string }).version ?? 'unknown'),
    vscodeVersion: vscode.version,
    platform: os.platform(),
    arch: os.arch(),
    node: process.versions.node,
    language: vscode.env.language,
    remote: vscode.env.remoteName ?? '',
    connections,
    settings: changedSettings(extension),
  });
}

export function registerSupportCommands(deps: SupportDeps): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('dbx.log.show', () => deps.log.show(true)),
    vscode.commands.registerCommand('dbx.diagnostics.copy', async () => {
      await vscode.env.clipboard.writeText(diagnosticsText(deps));
      void showInfo('The diagnostics are copied. They name no connection, host, user or database: paste them into the report.');
    }),
  ];
}
