// DDL commands: how they are registered. The code that does the work is not needed until one of them is used, so the commands
// registered here are small and load it (dist/ddl.js) on the first call, and activation does not pay for it.
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Node } from '../explorer/model.ts';
import { docKey } from '../sql/documents.ts';
import type * as Impl from './impl.ts';
import type { DdlDeps, ScriptKind } from './impl.ts';
import { showError } from '../ui/messages.ts';

/** Exposed to the integration tests; not a public API. */
export interface DdlApi {
  /** The real implementation, loading it if that has not happened yet. */
  load(): Impl.Implementation;
  readonly loaded: boolean;
  /** Keys of the editors that hold a definition to be applied. */
  readonly definitions: ReadonlySet<string>;
}

export type DdlShared = Omit<DdlDeps, 'definitions' | 'refreshContext'>;

const SCRIPTS: ScriptKind[] = ['create', 'drop', 'select', 'insert', 'update', 'delete', 'execute'];

class LazyDdl implements DdlApi, vscode.Disposable {
  readonly definitions = new Set<string>();
  private readonly shared: DdlShared;
  private readonly file: string;
  private implementation: Impl.Implementation | undefined;
  private broken = false;
  private readonly subscriptions: vscode.Disposable[];

  constructor(shared: DdlShared, extensionPath: string) {
    this.shared = shared;
    this.file = path.join(extensionPath, 'dist', 'ddl.js');
    this.subscriptions = [
      vscode.window.onDidChangeActiveTextEditor(() => this.refreshContext()),
      // a definition that is closed is not waiting to be applied any more
      vscode.workspace.onDidCloseTextDocument((doc) => {
        if (this.definitions.delete(docKey(doc))) this.refreshContext();
      }),
    ];
  }

  get loaded(): boolean {
    return this.implementation !== undefined;
  }

  load(): Impl.Implementation {
    if (!this.implementation) {
      const module = require(this.file) as typeof Impl;
      this.implementation = module.create({ ...this.shared, definitions: this.definitions, refreshContext: () => this.refreshContext() });
    }
    return this.implementation;
  }

  /** What a command does, once the code is there; a package that lacks the file says so once, not at every click. */
  async run(action: (implementation: Impl.Implementation) => Promise<void>): Promise<void> {
    if (this.broken) return;
    let implementation: Impl.Implementation;
    try {
      implementation = this.load();
    } catch (err) {
      this.broken = true;
      const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
      this.shared.log.error(`DDL support could not be loaded from ${this.file}: ${text}`);
      void showError('DBX could not load its DDL support. See the DBX output for details.');
      return;
    }
    await action(implementation);
  }

  refreshContext(): void {
    const doc = vscode.window.activeTextEditor?.document;
    void vscode.commands.executeCommand('setContext', 'dbx.definitionEditor', doc !== undefined && this.definitions.has(docKey(doc)));
  }

  dispose(): void {
    for (const subscription of this.subscriptions) subscription.dispose();
  }
}

export function registerDdl(shared: DdlShared, extensionPath: string): { api: DdlApi; disposables: vscode.Disposable[] } {
  const lazy = new LazyDdl(shared, extensionPath);
  const disposables: vscode.Disposable[] = [
    lazy,
    ...SCRIPTS.map((what) => vscode.commands.registerCommand(`dbx.script.${what}`, (node?: Node) => lazy.run((i) => i.script(what, node)))),
    vscode.commands.registerCommand('dbx.definition.open', (node?: Node) => lazy.run((i) => i.openDefinition(node))),
    vscode.commands.registerCommand('dbx.definition.apply', () => lazy.run((i) => i.applyDefinition())),
    vscode.commands.registerCommand('dbx.table.design', (node?: Node) => lazy.run((i) => i.designTable(node).then(() => undefined))),
    vscode.commands.registerCommand('dbx.table.new', (node?: Node) => lazy.run((i) => i.newTable(node).then(() => undefined))),
  ];
  return { api: lazy, disposables };
}
