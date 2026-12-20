// Saved queries: a view of a folder of .sql files (a folder of your choice, so it can be in a repository or synced), to keep the queries you
// come back to, group them in folders and open them on the connection they were saved with.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionStore } from '../core/connectionStore.ts';
import type { SqlDocuments } from '../sql/documents.ts';
import { fileNameFor, freeName, nameProblem, readHeader, titleOf, withHeader } from './header.ts';
import { retargetSavedQueries } from './retarget.ts';
import { showError, showWarning, showInfo, showPick, showInput } from '../ui/messages.ts';

export interface QueriesDeps {
  store: ConnectionStore;
  documents: SqlDocuments;
  globalStorage: vscode.Uri;
  log: vscode.LogOutputChannel;
}

interface Entry {
  uri: vscode.Uri;
  folder: boolean;
  /** The connection the file names, read when the tree item is drawn. */
  connection?: string;
}

const compare = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

class QueriesProvider implements vscode.TreeDataProvider<Entry>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Entry | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private watcher: vscode.FileSystemWatcher | undefined;
  private readonly deps: QueriesDeps;
  private rootUri: vscode.Uri | undefined;

  constructor(deps: QueriesDeps) {
    this.deps = deps;
  }

  /** Where the queries are kept: the setting, or a folder of the extension's own. */
  async root(): Promise<vscode.Uri> {
    const setting = vscode.workspace.getConfiguration('dbx').get<string>('savedQueries.folder', '').trim();
    const folder = setting === '' ? vscode.Uri.joinPath(this.deps.globalStorage, 'queries') : vscode.Uri.file(setting.replace(/^~(?=[\\/])/, process.env.USERPROFILE ?? process.env.HOME ?? '~'));
    if (this.rootUri?.fsPath !== folder.fsPath) {
      this.rootUri = folder;
      this.watcher?.dispose();
      this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*'));
      const refresh = (): void => this.changed.fire(undefined);
      this.watcher.onDidCreate(refresh);
      this.watcher.onDidDelete(refresh);
      this.watcher.onDidChange(refresh);
    }
    await fs.mkdir(folder.fsPath, { recursive: true });
    return folder;
  }

  refresh(): void {
    this.changed.fire(undefined);
  }

  async getChildren(entry?: Entry): Promise<Entry[]> {
    const dir = entry ? entry.uri : await this.root();
    let items: import('node:fs').Dirent[];
    try {
      items = await fs.readdir(dir.fsPath, { withFileTypes: true });
    } catch (err) {
      this.deps.log.warn(`Saved queries: cannot read ${dir.fsPath}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
    const out: Entry[] = [];
    for (const item of items) {
      if (item.name.startsWith('.')) continue;
      if (item.isDirectory()) out.push({ uri: vscode.Uri.joinPath(dir, item.name), folder: true });
      else if (item.isFile() && /\.sql$/i.test(item.name)) out.push({ uri: vscode.Uri.joinPath(dir, item.name), folder: false });
    }
    out.sort((a, b) => (a.folder !== b.folder ? (a.folder ? -1 : 1) : compare(path.basename(a.uri.fsPath), path.basename(b.uri.fsPath))));
    return out;
  }

  async getTreeItem(entry: Entry): Promise<vscode.TreeItem> {
    const name = path.basename(entry.uri.fsPath);
    if (entry.folder) {
      const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.Collapsed);
      item.contextValue = 'query.folder';
      item.resourceUri = entry.uri;
      item.iconPath = vscode.ThemeIcon.Folder;
      return item;
    }
    const item = new vscode.TreeItem(name.replace(/\.sql$/i, ''), vscode.TreeItemCollapsibleState.None);
    item.contextValue = 'query.file';
    item.resourceUri = entry.uri;
    item.iconPath = new vscode.ThemeIcon('file-code');
    item.command = { command: 'dbx.queries.open', title: vscode.l10n.t('Open'), arguments: [entry] };
    try {
      // only the first line is read: the connection is there
      const handle = await fs.open(entry.uri.fsPath, 'r');
      try {
        const buffer = Buffer.alloc(512);
        const { bytesRead } = await handle.read(buffer, 0, 512, 0);
        const connection = readHeader(buffer.subarray(0, bytesRead).toString('utf8')).connection;
        if (connection) {
          item.description = connection;
          item.tooltip = vscode.l10n.t('{0}\nOpens on {1}', entry.uri.fsPath, connection);
        } else item.tooltip = entry.uri.fsPath;
      } finally {
        await handle.close();
      }
    } catch {
      item.tooltip = entry.uri.fsPath;
    }
    return item;
  }

  dispose(): void {
    this.watcher?.dispose();
    this.changed.dispose();
  }
}

export function registerQueries(deps: QueriesDeps): vscode.Disposable[] {
  const provider = new QueriesProvider(deps);
  const view = vscode.window.createTreeView('dbx.queries', { treeDataProvider: provider, showCollapseAll: true });

  const uriOf = (arg: unknown): vscode.Uri | undefined => (arg && typeof arg === 'object' && 'uri' in arg ? (arg as Entry).uri : undefined);

  /** The folders a new query can go in: the root and every folder under it. */
  async function folders(root: vscode.Uri): Promise<{ label: string; uri: vscode.Uri }[]> {
    const out: { label: string; uri: vscode.Uri }[] = [{ label: '(top level)', uri: root }];
    const walk = async (dir: vscode.Uri, prefix: string): Promise<void> => {
      for (const item of (await fs.readdir(dir.fsPath, { withFileTypes: true }).catch(() => [])).sort((a, b) => compare(a.name, b.name))) {
        if (!item.isDirectory() || item.name.startsWith('.')) continue;
        const child = vscode.Uri.joinPath(dir, item.name);
        out.push({ label: `${prefix}${item.name}`, uri: child });
        await walk(child, `${prefix}${item.name}/`);
      }
    };
    await walk(root, '');
    return out;
  }

  async function open(arg?: Entry): Promise<void> {
    const uri = uriOf(arg);
    if (!uri) return;
    const doc = await vscode.workspace.openTextDocument(uri);
    const wanted = readHeader(doc.getText()).connection;
    if (wanted) {
      const profile = deps.store.list().find((p) => p.name === wanted || p.id === wanted);
      if (profile) deps.documents.bind(doc, profile.id);
      else void showWarning(vscode.l10n.t('The connection "{0}" of this query is not in your connections: choose one to run it.', wanted));
    }
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  async function save(arg?: Entry): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return void showInfo('Open the query you want to save in an editor first.');
    const text = editor.selection.isEmpty ? editor.document.getText() : editor.document.getText(editor.selection);
    if (text.trim() === '') return void showInfo('There is nothing to save.');
    const root = await provider.root();
    let target = uriOf(arg) && arg?.folder ? arg.uri : undefined;
    if (!target) {
      const choices = await folders(root);
      const picked = choices.length === 1 ? choices[0] : await showPick(choices, { placeHolder: vscode.l10n.t('Folder to save the query in') });
      if (!picked) return;
      target = picked.uri;
    }
    const name = await showInput({ title: vscode.l10n.t('Save query'), prompt: vscode.l10n.t('Name of the query'), value: titleOf(text), validateInput: (v) => { const problem = nameProblem(v); return problem === undefined ? undefined : vscode.l10n.t(problem); } });
    if (name === undefined) return;
    const existing = (await fs.readdir(target.fsPath).catch(() => [])) as string[];
    const file = freeName(fileNameFor(name), existing);
    const connection = deps.documents.connectionOf(editor.document)?.name;
    const dest = vscode.Uri.joinPath(target, file);
    await fs.writeFile(dest.fsPath, withHeader(text, connection), 'utf8');
    provider.refresh();
    const answer = await showInfo(vscode.l10n.t('Saved as {0}{1}.', file, connection ? vscode.l10n.t(' for {0}', connection) : ''), 'Open');
    if (answer === 'Open') await open({ uri: dest, folder: false });
  }

  async function newFolder(arg?: Entry): Promise<void> {
    const root = await provider.root();
    const parent = arg?.folder ? arg.uri : root;
    const name = await showInput({ title: vscode.l10n.t('New folder'), prompt: vscode.l10n.t('Name of the folder'), validateInput: (v) => { const problem = nameProblem(v); return problem === undefined ? undefined : vscode.l10n.t(problem); } });
    if (name === undefined) return;
    const dest = vscode.Uri.joinPath(parent, name.trim());
    try {
      await fs.mkdir(dest.fsPath);
    } catch (err) {
      return void showError(vscode.l10n.t('Could not create the folder: {0}', err instanceof Error ? err.message : String(err)));
    }
    provider.refresh();
  }

  async function rename(arg?: Entry): Promise<void> {
    const uri = uriOf(arg);
    if (!uri || !arg) return;
    const old = path.basename(uri.fsPath);
    const name = await showInput({ title: vscode.l10n.t('Rename'), prompt: vscode.l10n.t('New name'), value: arg.folder ? old : old.replace(/\.sql$/i, ''), validateInput: (v) => { const problem = nameProblem(v); return problem === undefined ? undefined : vscode.l10n.t(problem); } });
    if (name === undefined) return;
    const next = vscode.Uri.joinPath(vscode.Uri.file(path.dirname(uri.fsPath)), arg.folder ? name.trim() : fileNameFor(name));
    if (next.fsPath !== uri.fsPath) {
      try {
        await fs.access(next.fsPath);
        return void showError(vscode.l10n.t('There is already something called {0} there.', path.basename(next.fsPath)));
      } catch {
        // free
      }
      await fs.rename(uri.fsPath, next.fsPath);
    }
    provider.refresh();
  }

  async function remove(arg?: Entry): Promise<void> {
    const uri = uriOf(arg);
    if (!uri || !arg) return;
    const name = path.basename(uri.fsPath);
    const answer = await showWarning(vscode.l10n.t('Delete {0}?', arg.folder ? vscode.l10n.t('the folder "{0}" and everything in it', name) : vscode.l10n.t('"{0}"', name)), { modal: true, detail: 'It goes to the trash.' }, 'Delete');
    if (answer !== 'Delete') return;
    await vscode.workspace.fs.delete(uri, { recursive: true, useTrash: true });
    provider.refresh();
  }

  async function insert(arg?: Entry): Promise<void> {
    const uri = uriOf(arg);
    const editor = vscode.window.activeTextEditor;
    if (!uri || arg?.folder) return;
    if (!editor) return void showInfo('Open an editor to insert the query into.');
    const text = readHeader(Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8')).body;
    await editor.edit((edit) => edit.replace(editor.selection, text));
  }

  async function chooseFolder(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, title: vscode.l10n.t('Folder for saved queries') });
    if (!picked?.[0]) return;
    await vscode.workspace.getConfiguration('dbx').update('savedQueries.folder', picked[0].fsPath, vscode.ConfigurationTarget.Global);
    provider.refresh();
  }

  async function reveal(arg?: Entry): Promise<void> {
    await vscode.commands.executeCommand('revealFileInOS', uriOf(arg) ?? (await provider.root()));
  }

  /** A connection was renamed: the saved queries that name it by its old name follow. One scan at a time, in rename order. */
  let retargeting: Promise<void> = Promise.resolve();

  /** The header of a saved query that is open is edited in its buffer: its unsaved text is kept, not overwritten by a disk write. */
  async function retargetOpen(doc: vscode.TextDocument, from: string, to: string): Promise<void> {
    const text = doc.getText();
    const { connection, body } = readHeader(text);
    if (connection !== from) return;
    const wasDirty = doc.isDirty;
    const headerLength = text.length - body.length;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(headerLength)), withHeader('', to));
    if (!(await vscode.workspace.applyEdit(edit))) {
      deps.log.warn(`Saved queries: could not change the connection of ${doc.uri.fsPath}`);
      return;
    }
    // A clean tab is saved so it does not stay modified by a change the person did not make; a tab with unsaved work is left
    // to them: its header is already the new one and the rest of their text is untouched.
    if (!wasDirty) {
      try {
        await doc.save();
      } catch (err) {
        deps.log.warn(`Saved queries: could not save ${doc.uri.fsPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async function retarget(from: string, to: string): Promise<void> {
    const root = await provider.root();
    const open = vscode.workspace.textDocuments.filter((doc) => {
      const relative = path.relative(root.fsPath, doc.uri.fsPath);
      return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    });
    await retargetSavedQueries(root.fsPath, from, to, new Set(open.map((doc) => doc.uri.fsPath)), (file, err) => {
      deps.log.warn(`Saved queries: could not retarget ${file}: ${err instanceof Error ? err.message : String(err)}`);
    });
    for (const doc of open) await retargetOpen(doc, from, to);
    provider.refresh();
  }

  /** Only SQL connections have saved queries; a Redis or Mongo rename changes no header. */
  function queueRetarget(id: string, from: string, to: string): void {
    if (!deps.store.get(id)) return;
    retargeting = retargeting
      .then(() => retarget(from, to))
      .catch((err) => deps.log.warn(`Saved queries: could not follow the rename of ${from}: ${err instanceof Error ? err.message : String(err)}`));
  }

  return [
    provider,
    view,
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('dbx.savedQueries.folder') && provider.refresh()),
    deps.store.onDidRename(({ id, from, to }) => queueRetarget(id, from, to)),
    vscode.commands.registerCommand('dbx.queries.open', open),
    vscode.commands.registerCommand('dbx.queries.save', save),
    vscode.commands.registerCommand('dbx.queries.newFolder', newFolder),
    vscode.commands.registerCommand('dbx.queries.rename', rename),
    vscode.commands.registerCommand('dbx.queries.delete', remove),
    vscode.commands.registerCommand('dbx.queries.insert', insert),
    vscode.commands.registerCommand('dbx.queries.chooseFolder', chooseFolder),
    vscode.commands.registerCommand('dbx.queries.reveal', reveal),
    vscode.commands.registerCommand('dbx.queries.refresh', () => provider.refresh()),
  ];
}
