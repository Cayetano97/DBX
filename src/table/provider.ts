import { tr } from '../shared/translate.ts';
import * as vscode from 'vscode';
import type { Node } from '../explorer/model.ts';
import { AutoSaveWarning } from './autoSave.ts';
import type { Entry } from './changes.ts';
import { TableController } from './controller.ts';
import { TableDocument } from './document.ts';
import { viewerHtml } from './html.ts';
import { parseTablePath, tablePath, TABLE_SCHEME, VIEWER_TYPE, type TableTarget } from './uri.ts';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import type { PageThemes } from '../theme/pages.ts';
import { showInfo } from '../ui/messages.ts';
import type { TableStates } from './viewState.ts';

export interface ProviderDeps {
  manager: ConnectionManager;
  store: ConnectionStore;
  log: vscode.LogOutputChannel;
  themes: PageThemes;
  /** What tables were left like when they were closed. */
  states: TableStates;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Opens tables in the viewer: a custom editor whose "file" is just the table's address. Pending edits make the tab dirty;
 * saving writes them to the database in one transaction.
 */
export class TableEditorProvider implements vscode.CustomEditorProvider<TableDocument> {
  /** Every viewer that is open (tests reach in here). */
  readonly controllers = new Set<TableController>();
  readonly autoSaveWarning = new AutoSaveWarning();
  private readonly changed = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<TableDocument>>();
  readonly onDidChangeCustomDocument = this.changed.event;
  private readonly deps: ProviderDeps;
  private readonly extensionUri: vscode.Uri;
  private active: TableController | undefined;
  /** A condition to open a table with, by the address of its tab: set just before it is opened, taken when its viewer is made. */
  private readonly openingWith = new Map<string, string>();

  constructor(deps: ProviderDeps, extensionUri: vscode.Uri) {
    this.deps = deps;
    this.extensionUri = extensionUri;
  }

  async openCustomDocument(uri: vscode.Uri, openContext: vscode.CustomDocumentOpenContext): Promise<TableDocument> {
    // Only DBX's own addresses: a file of a folder opened "with" this viewer must not be read as a connection, a schema and a table.
    const target = uri.scheme === TABLE_SCHEME ? parseTablePath(uri.path) : undefined;
    if (!target) throw new Error(tr('Not a DBX table address: {0}', uri.toString()));
    const document = new TableDocument(uri, target);
    // VS Code is restoring unsaved work (a crash, or closing with hot exit): the pending changes come back from the backup.
    if (openContext.backupId) {
      try {
        const saved = JSON.parse(decoder.decode(await vscode.workspace.fs.readFile(vscode.Uri.parse(openContext.backupId)))) as { v?: number; entries?: Entry[] };
        if (saved.v === 1 && Array.isArray(saved.entries)) document.changes.load(saved.entries);
      } catch (err) {
        this.deps.log.warn(`Could not restore the pending changes of ${target.schema}.${target.table}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return document;
  }

  resolveCustomEditor(document: TableDocument, panel: vscode.WebviewPanel): void {
    const root = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
    panel.webview.options = { enableScripts: true, localResourceRoots: [root] };
    this.deps.themes.bindPanel(panel, (themeCss) => viewerHtml(panel.webview, root, 'table-viewer', 'DBX table viewer', themeCss));
    panel.iconPath = {
      light: vscode.Uri.joinPath(this.extensionUri, 'media', 'table-light.svg'),
      dark: vscode.Uri.joinPath(this.extensionUri, 'media', 'table-dark.svg'),
    };
    const onEdit = (event: vscode.CustomDocumentEditEvent<TableDocument>): void => {
      this.autoSaveWarning.onEdit();
      this.changed.fire(event);
    };
    const filter = this.openingWith.get(document.uri.toString());
    this.openingWith.delete(document.uri.toString());
    const controller = new TableController({ ...this.deps, onEdit, openRelated: (target, condition) => this.openFiltered(target, condition) }, document, panel, filter ? { filter } : undefined);
    this.controllers.add(controller);
    if (panel.active) this.active = controller;
    panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active) this.active = controller;
    });
    panel.onDidDispose(() => {
      this.controllers.delete(controller);
      if (this.active === controller) this.active = undefined;
      controller.dispose();
    });
  }

  async saveCustomDocument(document: TableDocument): Promise<void> {
    const { controller } = document;
    if (!controller) {
      if (document.changes.empty) return;
      throw new Error(tr('Open the table to save its changes.'));
    }
    await controller.save();
  }

  saveCustomDocumentAs(): Promise<void> {
    return Promise.reject(new Error(tr('A table cannot be saved as a file. Use Save to write the changes to the database.')));
  }

  revertCustomDocument(document: TableDocument): Promise<void> {
    if (document.controller) document.controller.revert();
    else {
      document.changes.clear();
      document.problems = [];
      document.generation++;
    }
    return Promise.resolve();
  }

  async backupCustomDocument(document: TableDocument, context: vscode.CustomDocumentBackupContext): Promise<vscode.CustomDocumentBackup> {
    await vscode.workspace.fs.writeFile(context.destination, encoder.encode(JSON.stringify({ v: 1, entries: document.changes.all() })));
    return {
      id: context.destination.toString(),
      delete: () => {
        void Promise.resolve(vscode.workspace.fs.delete(context.destination)).catch(() => {});
      },
    };
  }

  /** Opens a table with only the rows that meet a condition on it: its tab if it is open (and then it is shown), a new one if not. */
  async openFiltered(target: TableTarget, filter: string): Promise<void> {
    const uri = tableUri(target);
    const open = [...this.controllers].find((controller) => controller.matches(target));
    if (open) await open.applyFilter(filter);
    else this.openingWith.set(uri.toString(), filter);
    try {
      await vscode.commands.executeCommand('vscode.openWith', uri, VIEWER_TYPE, { preview: false });
    } finally {
      this.openingWith.delete(uri.toString());
    }
  }

  /** Command: opens the "go to row" box of the viewer that has focus. */
  goToRow(): void {
    this.active?.goToRow();
  }

  /** Command: puts the cursor in the filter box of the viewer that has focus. */
  filterRows(): void {
    this.active?.focusFilter();
  }

  /** Command: writes the rows of the viewer that has focus (as sorted, filtered and shown) to a CSV file. */
  exportCsv(): void {
    if (!this.active) {
      void showInfo('Open a table first.');
      return;
    }
    this.active.askExport();
  }

  /** Command: shows the SQL that saving the focused viewer would run. */
  async previewSql(): Promise<void> {
    if (!this.active) {
      void showInfo('Open a table first.');
      return;
    }
    await this.active.previewSql();
  }

  /** The viewer showing this table, if one is open (tests). */
  find(target: TableTarget): TableController | undefined {
    const name = `${target.schema}.${target.table}`;
    return [...this.controllers].find((controller) => controller.name === name);
  }
}

export function tableUri(target: TableTarget): vscode.Uri {
  return vscode.Uri.from({ scheme: TABLE_SCHEME, path: tablePath(target) });
}

/** What the tree passes along when its item is clicked (preview) or chosen from the context menu (pinned). */
export async function openTable(node: Node | undefined, preview: boolean): Promise<void> {
  if (!node || node.kind !== 'object') return;
  await vscode.commands.executeCommand('vscode.openWith', tableUri({ conn: node.conn, schema: node.schema, table: node.name }), VIEWER_TYPE, { preview });
}

export function registerTableViewer(extensionUri: vscode.Uri, deps: ProviderDeps): { provider: TableEditorProvider; disposables: vscode.Disposable[] } {
  const provider = new TableEditorProvider(deps, extensionUri);
  const disposables = [
    vscode.window.registerCustomEditorProvider(VIEWER_TYPE, provider, { webviewOptions: { retainContextWhenHidden: false }, supportsMultipleEditorsPerDocument: false }),
    // Menus pass (node, selection[]); the tree item passes (node, { preview: true }).
    vscode.commands.registerCommand('dbx.table.open', (node?: Node, extra?: unknown) => openTable(node, !Array.isArray(extra) && (extra as { preview?: boolean } | undefined)?.preview === true)),
    vscode.commands.registerCommand('dbx.table.goToRow', () => provider.goToRow()),
    vscode.commands.registerCommand('dbx.table.filter', () => provider.filterRows()),
    vscode.commands.registerCommand('dbx.table.exportCsv', () => provider.exportCsv()),
    vscode.commands.registerCommand('dbx.table.previewSql', () => provider.previewSql()),
  ];
  return { provider, disposables };
}
