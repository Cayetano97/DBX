// "Show ER Diagram": a page beside the editor that draws a schema's tables with their foreign keys, or one table with its neighbours. This file asks
// what to draw, reads the catalog (load.ts), opens the page and answers it: open a table, save the picture, copy it as Mermaid, read again.
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionStore } from '../core/connectionStore.ts';
import type { ConnectionProfile } from '../core/profiles.ts';
import type { MetadataStore } from '../core/metadataStore.ts';
import type { Node } from '../explorer/model.ts';
import { viewerHtml } from '../table/html.ts';
import type { PageThemes } from '../theme/pages.ts';
import { loadErModel, tablesOf, type LoadOptions } from './load.ts';
import { tableId } from './model.ts';
import type { ErInit, FromEr, ToEr } from './protocol.ts';
import { showError, showInfo, showPick } from '../ui/messages.ts';

export interface ErDeps {
  store: ConnectionStore;
  metadata: MetadataStore;
  log: vscode.LogOutputChannel;
  themes: PageThemes;
  extensionUri: vscode.Uri;
}

/** More tables than this are not drawn at once without asking: the picture would be a carpet. */
const MANY = 200;

export function registerEr(deps: ErDeps): vscode.Disposable[] {
  const { store, metadata } = deps;
  const panels = new Set<vscode.WebviewPanel>();

  async function pickConnection(node?: Node): Promise<ConnectionProfile | undefined> {
    const id = node && 'conn' in node ? node.conn : undefined;
    const direct = id ? store.get(id) : undefined;
    if (direct) return direct;
    const profiles = store.list();
    if (profiles.length === 0) return void showInfo('There are no connections yet.');
    const pick = await showPick(profiles.map((p) => ({ label: p.name, description: p.engine, profile: p })), { placeHolder: vscode.l10n.t('Connection to draw') });
    return pick?.profile;
  }

  async function pickSchema(profile: ConnectionProfile, node?: Node): Promise<string | undefined> {
    if (node && 'schema' in node) return node.schema;
    const schemas = (await metadata.schemas(profile.id)).map((s) => s.name);
    if (schemas.length === 1) return schemas[0];
    const preferred = profile.engine === 'sqlite' ? 'main' : undefined;
    const pick = await showPick(
      schemas.map((s) => ({ label: s, description: s === preferred ? vscode.l10n.t('the database') : undefined })),
      { placeHolder: vscode.l10n.t('Schema to draw') },
    );
    return pick?.label;
  }

  async function open(node?: Node): Promise<void> {
    const profile = await pickConnection(node);
    if (!profile) return;
    let schema: string | undefined;
    try {
      schema = await pickSchema(profile, node);
    } catch (err) {
      return void showError(vscode.l10n.t('Could not list the schemas: {0}', err instanceof Error ? err.message : String(err)));
    }
    if (!schema) return;
    const focus = node?.kind === 'object' && node.objectKind === 'table' ? node.name : undefined;
    let options: LoadOptions = focus ? { focus, depth: 1 } : {};

    if (!focus) {
      // a schema with hundreds of tables is drawn on request: the most connected ones, or the ones that are picked
      const tables = await tablesOf(metadata, profile.id, schema).catch(() => []);
      if (tables.length > MANY) {
        const choice = await showPick(
          [
            { label: vscode.l10n.t('The {0} most connected tables', MANY), description: vscode.l10n.t('of {0}', tables.length), value: 'top' as const },
            { label: 'Choose the tables…', description: 'and see how they are tied', value: 'choose' as const },
          ],
          { placeHolder: vscode.l10n.t('{0} has {1} tables: a picture of all of them would not be readable', schema, tables.length) },
        );
        if (!choice) return;
        if (choice.value === 'choose') {
          const picked = await showPick(tables.map((t) => ({ label: t.name, description: t.estimatedRows === null ? undefined : vscode.l10n.t('~{0} rows', t.estimatedRows.toLocaleString('en')) })), { canPickMany: true, placeHolder: vscode.l10n.t('Tables to draw (their relations among themselves are drawn)'), matchOnDescription: true });
          if (!picked || picked.length === 0) return;
          options = { only: picked.map((p) => p.label) };
        } else options = { limit: MANY };
      }
    }
    await show(profile, schema, options, focus);
  }

  async function read(profile: ConnectionProfile, schema: string, options: LoadOptions, focus?: string): Promise<ErInit | undefined> {
    try {
      return await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Reading the tables of {0}…', schema), cancellable: true }, async (progress, token) => {
        let last = 0;
        const loaded = await loadErModel(metadata, profile.engine, profile.id, schema, {
          ...options,
          isCancelled: () => token.isCancellationRequested,
          progress: (done, total) => {
            progress.report({ increment: ((done - last) / Math.max(1, total)) * 100 });
            last = done;
          },
        });
        if (token.isCancellationRequested) return undefined;
        return { title: focus ? `${focus} (${schema})` : schema, connection: profile.name, environment: profile.environment, model: loaded.model, focus: focus ? tableId(schema, focus) : undefined, total: loaded.total };
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      deps.log.warn(`ER diagram of ${profile.name}/${schema} failed: ${message}`);
      void showError(vscode.l10n.t('Could not read the tables: {0}', message));
      return undefined;
    }
  }

  async function show(profile: ConnectionProfile, schema: string, firstOptions: LoadOptions, firstFocus?: string): Promise<void> {
    const init = await read(profile, schema, firstOptions, firstFocus);
    if (!init) return;
    if (init.model.tables.length === 0) return void showInfo(vscode.l10n.t('{0} has no tables to draw.', schema));
    const root = vscode.Uri.joinPath(deps.extensionUri, 'dist', 'webview');
    const panel = vscode.window.createWebviewPanel('dbx.er', `ER: ${init.title}`, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [root], retainContextWhenHidden: true });
    deps.themes.bindPanel(panel, (themeCss) => viewerHtml(panel.webview, root, 'er-viewer', 'DBX ER diagram', themeCss));
    panels.add(panel);
    panel.onDidDispose(() => panels.delete(panel));
    let current = init;
    let options = firstOptions;
    let focus = firstFocus;
    const post = (message: ToEr): void => void panel.webview.postMessage(message);
    const reload = async (next: LoadOptions, nextFocus?: string): Promise<void> => {
      post({ type: 'busy', busy: true });
      // what the catalog says may have changed: the cache is dropped first
      metadata.invalidate(profile.id);
      const fresh = await read(profile, schema, next, nextFocus);
      post({ type: 'busy', busy: false });
      if (!fresh) return;
      current = fresh;
      options = next;
      focus = nextFocus;
      post({ type: 'model', init: fresh });
    };
    panel.webview.onDidReceiveMessage(async (m: FromEr) => {
      switch (m.type) {
        case 'ready':
          post({ type: 'model', init: current });
          break;
        case 'open':
          await vscode.commands.executeCommand('dbx.table.open', { kind: 'object', conn: profile.id, schema: m.schema, name: m.name, objectKind: 'table', estimatedRows: null } satisfies Node);
          break;
        case 'copy':
          await vscode.env.clipboard.writeText(m.text);
          void vscode.window.setStatusBarMessage(vscode.l10n.t('$(check) {0} was copied', vscode.l10n.t(m.what)), 2500);
          break;
        case 'saveSvg': {
          const target = await vscode.window.showSaveDialog({ title: vscode.l10n.t('Save the diagram'), defaultUri: vscode.Uri.file(path.join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.env.USERPROFILE ?? process.env.HOME ?? '.', `${schema}-er.svg`)), filters: { [vscode.l10n.t('SVG image')]: ['svg'] } });
          if (target) {
            await vscode.workspace.fs.writeFile(target, Buffer.from(m.svg, 'utf8'));
            const answer = await showInfo(vscode.l10n.t('Saved {0}.', path.basename(target.fsPath)), 'Open');
            if (answer === 'Open') await vscode.commands.executeCommand('vscode.open', target);
          }
          break;
        }
        case 'refresh':
          await reload(options, focus);
          break;
        case 'all':
          await reload({ limit: MANY }, undefined);
          break;
        case 'log':
          deps.log.warn(`[er] ${m.message}`);
          break;
      }
    });
  }

  return [
    { dispose: () => [...panels].forEach((p) => p.dispose()) },
    vscode.commands.registerCommand('dbx.er.open', open),
  ];
}
