// The MongoDB commands of DBX: add, edit, remove, connect and disconnect a MongoDB connection (the explorer's own commands hand MongoDB nodes over to the
// handlers here), open a collection or a console, make and drop collections and databases, read the statistics of the server's objects.
import * as vscode from 'vscode';
import { CancelledError } from '../core/connectionManager.ts';
import type { ConnectionStore, SshSecret } from '../core/connectionStore.ts';
import { CANCELLED, untilCancelled } from '../core/untilCancelled.ts';
import { isMongoNode } from '../explorer/model.ts';
import type { Node } from '../explorer/model.ts';
import type { PageThemes } from '../theme/pages.ts';
import { allowWrite } from '../ui/allowWrite.ts';
import { runMongoWizard } from '../ui/mongoWizard.ts';
import { plain } from '../ui/plain.ts';
import { QuickInputPrompter } from '../ui/quickInputPrompter.ts';
import { validDatabaseName } from './consoleRun.ts';
import { toShell } from './format.ts';
import type { MongoManager } from './manager.ts';
import { parseMongoUrl, type MongoProfile } from './profile.ts';
import type { MongoTree } from './tree.ts';
import { CollPanel, ConsolePanel, type ViewDeps } from './views.ts';
import { showError, showWarning, showInfo, showPick, showInput } from '../ui/messages.ts';

export interface MongoCommandDeps {
  store: ConnectionStore;
  mongo: MongoManager;
  tree: MongoTree;
  themes: PageThemes;
  extensionUri: vscode.Uri;
  log: vscode.LogOutputChannel;
  state: vscode.Memento;
  /** Redraws the tree below a connection (and forgets what was read of it). */
  refresh(conn: string): void;
  markIdle(conn: string): void;
  clearIdle(conn: string): void;
}

/** What the explorer's connection commands do with a MongoDB connection. */
export interface MongoHandlers {
  owns(node: Node | undefined): boolean;
  connect(node: Node | undefined): Promise<void>;
  disconnect(node: Node | undefined): Promise<void>;
  edit(node: Node | undefined): Promise<void>;
  remove(node: Node | undefined): Promise<void>;
  add(): Promise<void>;
  addFromUrl(url: string): Promise<void>;
}

/** For the integration tests. */
export interface MongoApi {
  openCollection(conn: string, db: string, coll: string): Promise<CollPanel>;
  collectionPanels(): CollPanel[];
  openConsole(conn: string, db: string): ConsolePanel;
}

export function registerMongo(deps: MongoCommandDeps): { disposables: vscode.Disposable[]; handlers: MongoHandlers; api: MongoApi } {
  const { store, mongo, tree } = deps;
  const viewDeps: ViewDeps = { mongo, themes: deps.themes, extensionUri: deps.extensionUri, log: deps.log, state: deps.state, changed: (conn) => deps.refresh(conn) };
  const panels = new Map<string, CollPanel>();
  const consoles = new Map<string, ConsolePanel>();
  let preview: CollPanel | undefined;

  const connOf = (node?: Node): string | undefined => (node && 'conn' in node ? node.conn : undefined);

  async function pickMongo(node: Node | undefined, placeHolder: string): Promise<MongoProfile | undefined> {
    const id = connOf(node);
    const direct = id ? store.getMongo(id) : undefined;
    if (direct) return direct;
    const all = store.listMongo();
    if (all.length === 0) {
      const action = await showInfo('There are no MongoDB connections yet.', 'Add MongoDB Connection');
      if (action) await vscode.commands.executeCommand('dbx.mongo.add');
      return undefined;
    }
    return (await showPick(all.map((profile) => ({ label: profile.name, description: profile.srv ? profile.host : profile.host.includes(',') ? profile.host : `${profile.host}:${profile.port}`, profile })), { placeHolder }))?.profile;
  }

  // ---- connections ----

  const trusting = (profile: MongoProfile): MongoProfile => ({ ...profile, ssl: 'no-verify' });

  /** Tests the profile and saves it; when the test fails the user decides what happens next. */
  async function testAndSave(profile: MongoProfile, password: string | undefined, editing: boolean, tunnel?: SshSecret): Promise<'saved' | 'edit' | 'cancelled'> {
    const secret = password ?? (await store.getPassword(profile.id)) ?? '';
    let candidate = profile;
    const via = tunnel ?? (profile.ssh ? await store.getSshSecret(profile.id) : undefined);
    for (;;) {
      try {
        const version = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Testing connection to {0}…', candidate.name), cancellable: true }, (_progress, token) => untilCancelled(mongo.test(candidate, secret, via), token));
        if (version === CANCELLED) return 'cancelled';
        deps.log.info(`Test of ${candidate.name}: MongoDB ${version}`);
        break;
      } catch (err) {
        // Escape at the SSH password or passphrase is an answer, not a failure to report.
        if (err instanceof CancelledError) return 'cancelled';
        const message = err instanceof Error ? err.message : String(err);
        const certificate = (err as { certificate?: boolean }).certificate === true;
        const choice = await showError(vscode.l10n.t('Could not connect to {0}', candidate.name), { modal: true, detail: message }, 'Edit', 'Save Anyway', ...(certificate ? ['Trust Certificate'] : []));
        if (choice === 'Trust Certificate') {
          candidate = trusting(candidate);
          continue;
        }
        if (choice === 'Edit') return 'edit';
        if (choice !== 'Save Anyway') return 'cancelled';
        break;
      }
    }
    if (editing) await store.updateMongo(candidate, password, tunnel);
    else await store.addMongo(candidate, secret, tunnel);
    mongo.reset(candidate.id);
    return 'saved';
  }

  async function wizard(options: { existing?: MongoProfile; start?: { profile: MongoProfile; password: string } }): Promise<void> {
    const prompter = new QuickInputPrompter();
    try {
      let draft: { profile: MongoProfile; password: string; sshSecret?: SshSecret } | undefined;
      for (;;) {
        const result = await runMongoWizard(prompter, {
          existing: options.existing,
          draft,
          start: draft ? undefined : options.start,
          takenNames: options.existing ? store.names().filter((n) => n !== options.existing?.name) : store.names(),
        });
        if (!result) return;
        prompter.dispose();
        const outcome = await testAndSave(result.profile, result.password, options.existing !== undefined, result.sshSecret);
        if (outcome !== 'edit') return;
        draft = { profile: result.profile, password: result.password ?? '', sshSecret: result.sshSecret };
      }
    } finally {
      prompter.dispose();
    }
  }

  const add = (start?: { profile: MongoProfile; password: string }): Promise<void> => wizard({ start });

  async function addFromUrl(url: string): Promise<void> {
    const parsed = parseMongoUrl(url);
    if (!parsed.ok) return void showError(parsed.error);
    await add({ profile: parsed.profile, password: parsed.password });
  }

  async function edit(node?: Node): Promise<void> {
    const existing = await pickMongo(node, 'MongoDB connection to edit');
    if (existing) await wizard({ existing });
  }

  async function remove(node?: Node): Promise<void> {
    const profile = await pickMongo(node, 'MongoDB connection to remove');
    if (!profile) return;
    const answer = await showWarning(vscode.l10n.t('Remove connection "{0}"?', profile.name), { modal: true, detail: 'The saved password is deleted too. Nothing changes on the server.' }, 'Remove');
    if (answer !== 'Remove') return;
    await mongo.disconnect(profile.id);
    await store.remove(profile.id);
    for (const [key, panel] of panels) if (key.startsWith(`${profile.id}\u0001`)) panel.panel.dispose();
    for (const [key, panel] of consoles) if (key.startsWith(`${profile.id}\u0001`)) panel.panel.dispose();
  }

  /** A wrong password is corrected with one question: the new one is tried first, and only kept if the server takes it. */
  async function reenterPassword(profile: MongoProfile): Promise<void> {
    const entered = await showInput({ title: vscode.l10n.t('Connect to {0}', profile.name), prompt: vscode.l10n.t('Password for {0}@{1} (leave empty if none)', profile.user || 'default', profile.host), password: true, ignoreFocusOut: true });
    if (entered === undefined) return;
    const via = profile.ssh ? await store.getSshSecret(profile.id) : undefined;
    try {
      const tested = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Testing connection to {0}…', profile.name), cancellable: true }, (_progress, token) => untilCancelled(mongo.test(profile, entered, via), token));
      if (tested === CANCELLED) return;
    } catch (err) {
      if (err instanceof CancelledError) return;
      const message = err instanceof Error ? err.message : String(err);
      const kind = (err as { auth?: boolean; certificate?: boolean }) ?? {};
      const actions = kind.certificate ? ['Trust Certificate and Retry', 'Edit Connection', 'Show Log'] : ['Re-enter Password', 'Edit Connection', 'Show Log'];
      const choice = await showError(plain(vscode.l10n.t('Could not connect to {0}: {1}', profile.name, message)), ...actions);
      if (choice === 'Re-enter Password') await reenterPassword(profile);
      else if (choice === 'Edit Connection') await edit({ kind: 'mongoConn', conn: profile.id });
      else if (choice === 'Show Log') await vscode.commands.executeCommand('dbx.log.show');
      return;
    }
    await store.setPassword(profile.id, entered);
    await connect({ kind: 'mongoConn', conn: profile.id });
  }

  async function connect(node?: Node): Promise<void> {
    const profile = await pickMongo(node, 'Connect to…');
    if (!profile) return;
    deps.clearIdle(profile.id);
    mongo.reset(profile.id);
    try {
      await vscode.window.withProgress({ location: { viewId: 'dbx.connections' } }, () => mongo.connect(profile.id));
      deps.refresh(profile.id);
    } catch (err) {
      if (err instanceof CancelledError) return;
      const message = err instanceof Error ? err.message : String(err);
      const kind = (err as { auth?: boolean; certificate?: boolean }) ?? {};
      const actions = kind.certificate ? ['Trust Certificate and Retry', 'Edit Connection', 'Show Log'] : kind.auth ? ['Re-enter Password', 'Edit Connection', 'Show Log'] : ['Retry', 'Edit Connection', 'Show Log'];
      const choice = await showError(plain(vscode.l10n.t('Could not connect to {0}: {1}', profile.name, message)), ...actions);
      if (choice === 'Retry') await connect({ kind: 'mongoConn', conn: profile.id });
      else if (choice === 'Re-enter Password') await reenterPassword(profile);
      else if (choice === 'Edit Connection') await edit({ kind: 'mongoConn', conn: profile.id });
      else if (choice === 'Show Log') await vscode.commands.executeCommand('dbx.log.show');
      else if (choice === 'Trust Certificate and Retry') {
        const answer = await showWarning(
          vscode.l10n.t('Stop checking the certificate of {0}?', profile.host),
          { modal: true, detail: vscode.l10n.t('{0}\n\nThe connection stays encrypted, but DBX will no longer check that it is this server that answers: whoever can get between you and it could read the password and the data. "{1}" stays like that until you edit it.', message, profile.name) },
          'Trust Certificate',
        );
        if (answer !== 'Trust Certificate') return;
        await store.updateMongo(trusting(profile));
        await connect({ kind: 'mongoConn', conn: profile.id });
      }
    }
  }

  async function disconnect(node?: Node): Promise<void> {
    const profile = await pickMongo(node, 'Disconnect from…');
    if (!profile) return;
    deps.markIdle(profile.id);
    await mongo.disconnect(profile.id);
    deps.refresh(profile.id);
  }

  // ---- collections ----

  const collNode = (node: Node | undefined): Extract<Node, { kind: 'mongoColl' }> | undefined => (node?.kind === 'mongoColl' ? node : undefined);

  async function openCollection(conn: string, db: string, coll: string, asPreview: boolean): Promise<CollPanel> {
    const id = `${conn}\u0001${db}\u0001${coll}`;
    const open = panels.get(id);
    if (open) {
      open.panel.reveal(undefined, asPreview);
      await open.load();
      return open;
    }
    if (asPreview && preview && panels.get(preview.id) === preview && preview.preview) {
      const reused = preview;
      panels.delete(reused.id);
      await reused.show(conn, db, coll);
      panels.set(reused.id, reused);
      reused.panel.reveal(undefined, true);
      return reused;
    }
    const panel: CollPanel = new CollPanel(viewDeps, conn, db, coll, asPreview, () => {
      for (const [k, p] of panels) if (p === panel) panels.delete(k);
      if (preview === panel) preview = undefined;
    });
    panels.set(panel.id, panel);
    if (asPreview) preview = panel;
    return panel;
  }

  async function openCollectionCommand(node?: Node, options?: { preview?: boolean }): Promise<void> {
    const c = collNode(node);
    if (!c) return;
    await openCollection(c.conn, c.db, c.coll, options?.preview === true);
  }

  function openConsole(conn: string, db: string): ConsolePanel {
    const id = `${conn}\u0001${db}`;
    const open = consoles.get(id);
    if (open) {
      open.panel.reveal();
      return open;
    }
    const panel: ConsolePanel = new ConsolePanel(viewDeps, conn, db, () => consoles.delete(id));
    consoles.set(id, panel);
    return panel;
  }

  async function openConsoleCommand(node?: Node): Promise<void> {
    const profile = await pickMongo(node, 'MongoDB connection for the console');
    if (!profile) return;
    const db = node && 'db' in node && typeof node.db === 'string' ? node.db : profile.database || 'test';
    openConsole(profile.id, db);
  }

  const dbOf = (node?: Node): { conn: string; db: string } | undefined => (node?.kind === 'mongoDb' || node?.kind === 'mongoColl' ? { conn: node.conn, db: node.db } : undefined);

  async function createCollection(node?: Node): Promise<void> {
    const place = dbOf(node);
    const profile = await pickMongo(node, 'MongoDB connection for the new collection');
    if (!profile) return;
    const db = place?.db ?? (profile.database || (await showInput({ title: vscode.l10n.t('Database for the new collection'), prompt: vscode.l10n.t('It is created with the collection if it does not exist'), ignoreFocusOut: true, validateInput: (v) => { const problem = validDatabaseName(v); return problem === undefined ? undefined : vscode.l10n.t(problem); } })));
    if (!db) return;
    const name = await showInput({
      title: vscode.l10n.t('New collection in {0}', db),
      prompt: vscode.l10n.t('Name of the collection'),
      ignoreFocusOut: true,
      validateInput: (v) => (v === '' ? vscode.l10n.t('A collection needs a name') : v.includes('$') || v.startsWith('system.') ? vscode.l10n.t('A collection name has no $ and does not start with system.') : undefined),
    });
    if (!name) return;
    if (!(await allowWrite(profile, `Create the collection "${name}"`, `in ${db}`))) return;
    try {
      const session = await mongo.session(profile.id);
      await session.createCollection(db, name);
      deps.refresh(profile.id);
      await openCollection(profile.id, db, name, false);
    } catch (err) {
      void showError(plain(vscode.l10n.t('Could not create the collection: {0}', err instanceof Error ? err.message : String(err))));
    }
  }

  async function drop(node?: Node): Promise<void> {
    if (!isMongoNode(node) || node.kind === 'mongoConn') return;
    const profile = store.getMongo(node.conn);
    if (!profile) return;
    try {
      const session = await mongo.session(node.conn);
      if (node.kind === 'mongoColl') {
        const what = node.type === 'view' ? 'view' : 'collection';
        if (!(await allowWrite(profile, `Drop the ${what} "${node.db}.${node.coll}"`, `${node.count === undefined ? '' : `About ${node.count.toLocaleString('en')} documents are deleted with it. `}It cannot be undone.`, true))) return;
        await session.dropCollection(node.db, node.coll);
        for (const [key, panel] of panels) if (key === `${node.conn}\u0001${node.db}\u0001${node.coll}`) panel.panel.dispose();
      } else {
        if (profile.readOnly) return void showWarning(vscode.l10n.t('{0} is read only: the database was not dropped.', profile.name));
        const typed = await showInput({ title: vscode.l10n.t('Drop the database {0}', node.db), prompt: vscode.l10n.t('Everything in {0} is deleted and it cannot be undone. Type the name of the database to confirm.', node.db), ignoreFocusOut: true, validateInput: (v) => (v === node.db || v === '' ? undefined : vscode.l10n.t('That is not the name of the database')) });
        if (typed !== node.db) return;
        await session.dropDatabase(node.db);
      }
      deps.refresh(node.conn);
    } catch (err) {
      void showError(plain(vscode.l10n.t('Could not drop it: {0}', err instanceof Error ? err.message : String(err))));
    }
  }

  async function info(node?: Node): Promise<void> {
    const profile = await pickMongo(node, 'MongoDB connection');
    if (!profile) return;
    try {
      const session = await mongo.session(profile.id);
      const target = node?.kind === 'mongoColl' ? { db: node.db, coll: node.coll } : node?.kind === 'mongoDb' ? { db: node.db, coll: undefined } : undefined;
      let body = '';
      if (target) body = toShell(await session.stats(target.db, target.coll));
      else {
        const status = await session.run('admin', { kind: 'db', method: 'serverStatus', args: [], chain: [], text: 'db.serverStatus()' }, { maxDocs: 1 });
        if (status.kind === 'value') body = toShell(status.value);
      }
      const title = target ? `${target.db}${target.coll ? `.${target.coll}` : ''}: ${target.coll ? 'collStats' : 'dbStats'}` : `${profile.name}: serverStatus`;
      const doc = await vscode.workspace.openTextDocument({ content: `// ${title}\n${body}\n`, language: 'javascript' });
      await vscode.window.showTextDocument(doc, { preview: true });
    } catch (err) {
      void showError(plain(vscode.l10n.t('Could not read the statistics: {0}', err instanceof Error ? err.message : String(err))));
    }
  }

  const handlers: MongoHandlers = {
    owns: (node) => {
      const id = connOf(node);
      return id !== undefined && store.getMongo(id) !== undefined;
    },
    connect,
    disconnect,
    edit,
    remove,
    add,
    addFromUrl,
  };

  return {
    handlers,
    api: {
      openCollection: (conn, db, coll) => openCollection(conn, db, coll, false),
      collectionPanels: () => [...panels.values()],
      openConsole,
    },
    disposables: [
      { dispose: () => [...panels.values(), ...consoles.values()].forEach((p) => p.panel.dispose()) },
      vscode.commands.registerCommand('dbx.mongo.add', () => add()),
      vscode.commands.registerCommand('dbx.mongo.openCollection', openCollectionCommand),
      vscode.commands.registerCommand('dbx.mongo.openConsole', openConsoleCommand),
      vscode.commands.registerCommand('dbx.mongo.createCollection', createCollection),
      vscode.commands.registerCommand('dbx.mongo.drop', drop),
      vscode.commands.registerCommand('dbx.mongo.info', info),
    ],
  };
}
