// The export command: how it is registered. The code that does the work (dist/export.js) is not needed until the first export is opened, so
// the command registered here is small and loads it on the first call, and activation does not pay for it.
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Node } from '../explorer/model.ts';
import type * as Impl from './impl.ts';
import type { ExportDeps } from './impl.ts';
import { showError } from '../ui/messages.ts';

/** Exposed to the integration tests; not a public API. */
export interface ExportApi {
  /** The real implementation, loading it if that has not happened yet. */
  load(): Impl.Implementation;
  readonly loaded: boolean;
}

export type ExportShared = ExportDeps;

class LazyExport implements ExportApi {
  private readonly shared: ExportShared;
  private readonly file: string;
  private implementation: Impl.Implementation | undefined;
  private broken = false;

  constructor(shared: ExportShared, extensionPath: string) {
    this.shared = shared;
    this.file = path.join(extensionPath, 'dist', 'export.js');
  }

  get loaded(): boolean {
    return this.implementation !== undefined;
  }

  load(): Impl.Implementation {
    if (!this.implementation) {
      const module = require(this.file) as typeof Impl;
      this.implementation = module.create(this.shared);
    }
    return this.implementation;
  }

  async open(node: Node | undefined): Promise<void> {
    if (this.broken) return;
    let implementation: Impl.Implementation;
    try {
      implementation = this.load();
    } catch (err) {
      this.broken = true;
      const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
      this.shared.log.error(`Export could not be loaded from ${this.file}: ${text}`);
      void showError('DBX could not load its export support. See the DBX output for details.');
      return;
    }
    await implementation.open(node);
  }
}

export function registerExport(shared: ExportShared, extensionPath: string): { api: ExportApi; disposables: vscode.Disposable[] } {
  const lazy = new LazyExport(shared, extensionPath);
  return { api: lazy, disposables: [vscode.commands.registerCommand('dbx.export.open', (node?: Node) => lazy.open(node))] };
}
