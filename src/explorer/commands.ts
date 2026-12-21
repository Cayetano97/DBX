import { tr } from '../shared/translate.ts';
import * as vscode from 'vscode';
import { CancelledError, type ConnectionManager } from '../core/connectionManager.ts';
import { parseConnectionUrl } from '../core/connectionUrl.ts';
import { CANCELLED, untilCancelled } from '../core/untilCancelled.ts';
import type { ConnectionEntry, ConnectionStore, SshSecret } from '../core/connectionStore.ts';
import { GROUP_SEPARATOR, groupName, normalizeGroup, parentGroup, validateGroupName } from '../core/groups.ts';
import type { MetadataStore } from '../core/metadataStore.ts';
import type { Pin, PinStore } from '../core/pinStore.ts';
import { ENGINE_LABEL, SECURITY, sameTarget, uniqueName, type ConnectionProfile } from '../core/profiles.ts';
import { engineIcon } from '../core/engineIcons.ts';
import { WorkerError } from '../core/workerClient.ts';
import type { EngineKind, ErrorKind } from '../worker/protocol.ts';
import { plain } from '../ui/plain.ts';
import { QuickInputPrompter } from '../ui/quickInputPrompter.ts';
import { editParts, runConnectionWizard } from '../ui/wizard.ts';
import type { MongoHandlers } from '../mongo/commands.ts';
import type { RedisHandlers } from '../redis/commands.ts';
import { qualifiedName, type Node } from './model.ts';
import { VIEW_ID, type ExplorerProvider } from './provider.ts';
import { showError, showWarning, showInfo, showPick, showInput } from '../ui/messages.ts';

export interface CommandDeps {
  store: ConnectionStore;
  manager: ConnectionManager;
  metadata: MetadataStore;
  pins: PinStore;
  explorer: ExplorerProvider;
  /** Redis connections live in the same tree: these take over what is asked of one. */
  redis: RedisHandlers;
  /** So do MongoDB connections. */
  mongo: MongoHandlers;
  /**
   * What is selected in the tree now: a keybinding or the palette gets no node. A command run from the tree gets the clicked node
   * and, because the view is `canSelectMany`, the whole selection as its second argument.
   */
  selected: () => readonly Node[];
}

/** What to tell the person about a failure, besides what the server said. Keys of the l10n bundle. */
const ERROR_HINT: Partial<Record<ErrorKind, string>> = {
  auth: 'Check the user and password of this connection.',
  network: 'Check that the server is reachable.',
  timeout: 'The server did not answer in time.',
  certificate: 'The server certificate was not trusted. Edit the connection to trust it.',
};

const connOf = (node?: Node): string | undefined => (node && 'conn' in node ? node.conn : undefined);

/** The row of a server, of whichever kind. */
const isServerRow = (node: Node | undefined): node is Extract<Node, { kind: 'connection' | 'redisConn' | 'mongoConn' }> => node !== undefined && (node.kind === 'connection' || node.kind === 'redisConn' || node.kind === 'mongoConn');

// Same server, certificate check relaxed: what the "Trust Certificate" button saves.
function trusting(profile: ConnectionProfile): ConnectionProfile {
  if (SECURITY[profile.engine] === 'ssl') return { ...profile, ssl: 'no-verify' };
  return SECURITY[profile.engine] === 'encrypt' ? { ...profile, trustServerCertificate: true } : profile;
}

export function registerExplorerCommands(deps: CommandDeps): vscode.Disposable[] {
  const { store, manager, metadata, pins, explorer, redis, mongo, selected } = deps;

  async function pickConnection(node: Node | undefined, placeHolder: string): Promise<ConnectionProfile | undefined> {
    const id = connOf(node);
    const direct = id ? store.get(id) : undefined;
    if (direct) return direct;
    const profiles = store.list();
    if (profiles.length === 0) {
      const action = await showInfo('There are no connections yet.', 'Add Connection');
      if (action) await vscode.commands.executeCommand('dbx.connection.add');
      return undefined;
    }
    const choice = await showPick(
      profiles.map((profile) => ({
        label: profile.name,
        description: `${ENGINE_LABEL[profile.engine]} · ${profile.engine === 'sqlite' ? profile.database : profile.host}`,
        iconPath: engineIcon(profile.engine, manager.state(profile.id).kind === 'connected' ? 'connected' : 'disconnected', profile.color),
        profile,
      })),
      { placeHolder },
    );
    return choice?.profile;
  }

  /** Tests the profile and saves it; when the test fails the user decides what happens next. */
  async function testAndSave(profile: ConnectionProfile, password: string | undefined, editing: boolean, tunnel?: SshSecret): Promise<'saved' | 'edit' | 'cancelled'> {
    const secret = password ?? (await store.getPassword(profile.id)) ?? '';
    let candidate = profile;
    const via = tunnel ?? (profile.ssh ? await store.getSshSecret(profile.id) : undefined);
    for (;;) {
      try {
        const tested = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: tr('Testing connection to {0}…', candidate.name), cancellable: true }, (_progress, token) => untilCancelled(manager.test(candidate, secret, via), token));
        if (tested === CANCELLED) return 'cancelled';
        break;
      } catch (err) {
        // Escape at the SSH password or passphrase is an answer, not a failure to report.
        if (err instanceof CancelledError) return 'cancelled';
        const message = err instanceof Error ? err.message : String(err);
        const certificate = err instanceof WorkerError && err.kind === 'certificate';
        const actions = ['Edit', 'Save Anyway', ...(certificate ? ['Trust Certificate'] : [])];
        const choice = await showError(tr('Could not connect to {0}', candidate.name), { modal: true, detail: message }, ...actions);
        if (choice === 'Trust Certificate') {
          candidate = trusting(candidate);
          continue;
        }
        if (choice === 'Edit') return 'edit';
        if (choice !== 'Save Anyway') return 'cancelled';
        break;
      }
    }
    if (editing) await store.update(candidate, password, tunnel);
    else await store.add(candidate, secret, tunnel);
    // A corrected password does not change the profile, so the old failure has to be cleared by hand.
    manager.reset(candidate.id);
    return 'saved';
  }

  async function addSqlConnection(start?: { profile: ConnectionProfile; password: string }, engine?: EngineKind): Promise<void> {
    const prompter = new QuickInputPrompter();
    try {
      let draft: { profile: ConnectionProfile; password: string; sshSecret?: SshSecret } | undefined = start;
      for (;;) {
        const result = await runConnectionWizard(prompter, { draft, advanced: true, ...(engine ? { chosenEngine: engine } : {}), takenNames: store.list().map((p) => p.name) });
        if (!result) return;
        prompter.dispose();
        const outcome = await testAndSave(result.profile, result.password, false, result.sshSecret);
        if (outcome !== 'edit') return;
        draft = { profile: result.profile, password: result.password ?? '', sshSecret: result.sshSecret };
      }
    } finally {
      prompter.dispose();
    }
  }

  // The one way in: pick what kind of connection this is, and that kind's own wizard asks the rest.
  // The wizards stay apart because their profiles do (a Redis database is a number, MongoDB has an auth database);
  // only the entry point is shared, so no kind hides behind another one's button.
  async function addConnection(): Promise<void> {
    type AddChoice = { label: string; iconPath: vscode.IconPath; engine: EngineKind } | { label: string; iconPath: vscode.IconPath; redis: true } | { label: string; iconPath: vscode.IconPath; mongo: true };
    const choice = await showPick<AddChoice>([
      ...(Object.keys(ENGINE_LABEL) as EngineKind[]).map((engine): AddChoice => ({ label: ENGINE_LABEL[engine], iconPath: engineIcon(engine, 'brand'), engine })),
      { label: 'Redis', iconPath: engineIcon('redis', 'brand'), redis: true },
      { label: 'MongoDB', iconPath: engineIcon('mongodb', 'brand'), mongo: true },
    ], { placeHolder: tr('Database engine') });
    if (!choice) return;
    if ('redis' in choice) return redis.add();
    if ('mongo' in choice) return mongo.add();
    return addSqlConnection(undefined, choice.engine);
  }

  // A connection string (the one a hosting panel or a .env file gives) becomes the wizard's answers, to check and name before saving.
  async function addFromUrl(): Promise<void> {
    const url = await showInput({
      title: tr('Add connection from a connection string'),
      prompt: tr('postgresql://user:password@host:5432/database?sslmode=require (also mysql, mariadb, sqlserver, oracle, redis://, mongodb:// and sqlite: paths)'),
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) => {
        if (value.trim() === '' || /^(rediss?|mongodb(\+srv)?):\/\//i.test(value.trim())) return undefined;
        const parsed = parseConnectionUrl(value);
        return parsed.ok ? undefined : tr(parsed.error);
      },
    });
    if (!url || url.trim() === '') return;
    if (/^rediss?:\/\//i.test(url.trim())) return redis.addFromUrl(url);
    if (/^mongodb(\+srv)?:\/\//i.test(url.trim())) return mongo.addFromUrl(url);
    const parsed = parseConnectionUrl(url);
    if (!parsed.ok) return void showError(parsed.error);
    await addSqlConnection({ profile: parsed.profile, password: parsed.password });
  }

  async function openConnectionsJson(): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: 'dbx.connections', edit: true } });
  }

  async function editConnection(node?: Node): Promise<void> {
    if (redis.owns(node)) return redis.edit(node);
    if (mongo.owns(node)) return mongo.edit(node);
    const existing = await pickConnection(node, 'Connection to edit');
    if (!existing) return;
    // One thing to change is one question, not the eight of the wizard.
    const part = await showPick(
      editParts(existing.engine).map((p) => ({ label: p.label, description: p.description, part: p })),
      { placeHolder: tr('What do you want to change in {0}?', existing.name) },
    );
    if (!part) return;
    const prompter = new QuickInputPrompter();
    try {
      let draft: { profile: ConnectionProfile; password: string; sshSecret?: SshSecret } | undefined;
      for (;;) {
        const result = await runConnectionWizard(prompter, { existing, draft, advanced: true, ...(part.part.keys ? { only: part.part.keys } : {}), takenNames: store.list().filter((p) => p.id !== existing.id).map((p) => p.name) });
        if (!result) return;
        prompter.dispose();
        // What does not change how the server is reached (the name, the label, the color, the guards, the limits) is not worth a connection test.
        if (!draft && result.password === undefined && result.sshSecret === undefined && sameTarget(existing, result.profile)) {
          await store.update(result.profile);
          manager.reset(result.profile.id);
          return;
        }
        const outcome = await testAndSave(result.profile, result.password, true, result.sshSecret);
        if (outcome !== 'edit') return;
        draft = { profile: result.profile, password: result.password ?? '', sshSecret: result.sshSecret };
      }
    } finally {
      prompter.dispose();
    }
  }

  // A connection is bound to one database (the tree shows its schemas); this lists the server's and rebinds the connection.
  async function changeDatabase(node?: Node): Promise<void> {
    const profile = await pickConnection(node, 'Connection to change the database of');
    if (!profile) return;
    let databases: string[];
    try {
      databases = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: tr('Listing databases of {0}…', profile.name) }, () => manager.databases(profile.id));
    } catch (err) {
      if (err instanceof CancelledError) return;
      await offerRecovery(profile, err);
      return;
    }
    if (databases.length <= 1) {
      void showInfo(profile.engine === 'sqlite' ? tr('{0} is one database file.', profile.name) : tr('{0} has no other database to browse ({1}).', profile.name, databases[0] ?? profile.database));
      return;
    }
    const choice = await showPick(
      databases.map((database) => ({ label: database, description: database === profile.database ? 'current' : undefined })),
      { placeHolder: tr('Database to browse (now {0})', profile.database) },
    );
    if (!choice || choice.label === profile.database) return;
    await store.update({ ...profile, database: choice.label });
    await connect({ kind: 'connection', conn: profile.id });
  }

  async function removeConnection(node?: Node): Promise<void> {
    if (redis.owns(node)) return redis.remove(node);
    if (mongo.owns(node)) return mongo.remove(node);
    const profile = await pickConnection(node, 'Connection to remove');
    if (!profile) return;
    const answer = await showWarning(tr('Remove connection "{0}"?', profile.name), { modal: true, detail: 'The saved password is deleted too. Nothing changes in the database.' }, 'Remove');
    if (answer !== 'Remove') return;
    await manager.disconnect(profile.id);
    await store.remove(profile.id);
    await pins.clear(profile.id);
    metadata.invalidate(profile.id);
  }

  /** The connections a command is about: the ones selected (a menu hands them over), or the one it was run from. */
  const entriesOf = (node: Node | undefined, selection: unknown): ConnectionEntry[] => {
    const nodes = Array.isArray(selection) && selection.length > 0 ? (selection as Node[]) : node ? [node] : [];
    const ids = new Set(nodes.filter(isServerRow).map((n) => n.conn));
    return store.entries().filter((e) => ids.has(e.id));
  };

  /** The connections a command is about, or one the person picks from the list of every connection (the command was run from the palette). */
  async function pickEntries(node: Node | undefined, selection: unknown, placeHolder: string): Promise<ConnectionEntry[]> {
    const known = entriesOf(node, selection);
    if (known.length > 0) return known;
    const all = store.entries();
    if (all.length === 0) {
      const action = await showInfo('There are no connections yet.', 'Add Connection');
      if (action) await vscode.commands.executeCommand('dbx.connection.add');
      return [];
    }
    const choice = await showPick(
      all.map((e) => ({ label: e.name, description: e.group, entry: e })),
      { placeHolder },
    );
    return choice ? [choice.entry] : [];
  }

  /** Rename: a connection (what the Name question edits, without any other) or a folder. The id stays, so what is kept under it stays. */
  async function rename(node?: Node): Promise<void> {
    const target = node ?? selected()[0];
    if (target?.kind === 'group') return renameGroup(target.path);
    const [entry] = await pickEntries(target, undefined, 'Connection to rename');
    if (!entry) return;
    const others = new Set(store.names().filter((n) => n !== entry.name));
    const name = await showInput({
      title: tr('Rename {0}', entry.name),
      prompt: tr('Name shown in the DBX view'),
      value: entry.name,
      validateInput: (value) => (value.trim() === '' ? tr('Name is required') : others.has(value.trim()) ? tr('Another connection already uses this name') : undefined),
    });
    if (name === undefined || name.trim() === '' || name.trim() === entry.name) return;
    await store.rename(entry.id, name.trim());
  }

  async function renameGroup(path: string): Promise<void> {
    const entered = await showInput({
      title: tr('Rename group {0}', groupName(path)),
      prompt: tr('Name of the group'),
      value: groupName(path),
      validateInput: (value) => {
        const problem = validateGroupName(value);
        return problem ? tr(problem) : undefined;
      },
    });
    if (entered === undefined) return;
    const parent = parentGroup(path);
    const to = normalizeGroup(parent === undefined ? entered : parent + GROUP_SEPARATOR + entered);
    if (to === undefined || to === path) return;
    await store.renameGroup(path, to);
  }

  /** A folder that goes away leaves what was in it where it was: the connections and the folders inside move up one level. */
  async function removeGroup(node?: Node): Promise<void> {
    const target = node ?? selected()[0];
    if (target?.kind !== 'group') return;
    await store.renameGroup(target.path, parentGroup(target.path));
  }

  async function duplicate(node?: Node, selection?: unknown): Promise<void> {
    const entries = await pickEntries(node, selection, 'Connection to duplicate');
    for (const entry of entries) {
      const name = uniqueName(tr('{0} (copy)', entry.name), store.names());
      await store.duplicate(entry.id, name);
    }
  }

  async function moveToGroup(node?: Node, selection?: unknown): Promise<void> {
    const entries = await pickEntries(node, selection, 'Connection to put in a group');
    if (entries.length === 0) return;
    const NEW = Symbol('new');
    const NONE = Symbol('none');
    const choice = await showPick<vscode.QuickPickItem & { value: string | symbol }>(
      [
        { label: '$(new-folder) ' + tr('New group…'), value: NEW },
        ...(entries.some((e) => e.group) ? [{ label: '$(close) ' + tr('No group'), description: tr('Take it out of its group'), value: NONE }] : []),
        ...store.groups().map((path) => ({ label: path, description: entries.every((e) => e.group === path) ? tr('current') : undefined, value: path })),
      ],
      { placeHolder: entries.length === 1 ? tr('Group for {0}', entries[0].name) : tr('Group for {0} connections', entries.length) },
    );
    if (!choice) return;
    let group: string | undefined;
    if (choice.value === NEW) {
      const entered = await showInput({ title: tr('New group'), prompt: tr('Name of the group (use / to put it inside another: Clients/Acme)'), validateInput: (value) => (normalizeGroup(value) ? undefined : tr('A name is required')) });
      group = normalizeGroup(entered);
      if (group === undefined) return;
    } else if (choice.value !== NONE) group = choice.value as string;
    await store.setGroup(
      entries.map((e) => e.id),
      group,
    );
  }

  async function offerRecovery(profile: ConnectionProfile, err: unknown): Promise<void> {
    await recover(profile, err instanceof Error ? err.message : String(err), err instanceof WorkerError ? err.kind : 'other');
  }

  /** What to do about the reason a connection could not be opened: the way out depends on what went wrong. */
  async function recover(profile: ConnectionProfile, message: string, kind: ErrorKind): Promise<void> {
    const actions = kind === 'certificate' ? ['Trust Certificate and Retry', 'Edit Connection', 'Show Log'] : kind === 'auth' ? ['Re-enter Password', 'Edit Connection', 'Show Log'] : ['Retry', 'Edit Connection', 'Show Log'];
    const hint = ERROR_HINT[kind];
    const choice = await showError(plain(tr('Could not connect to {0}: {1}', profile.name, message)) + (hint ? '\n' + tr(hint) : ''), ...actions);
    if (choice === 'Trust Certificate and Retry') {
      // It is saved in the connection, so it is asked with what it means: a button on a notification is clicked without reading,
      // and a certificate that fails is also what somebody in the middle of the connection looks like.
      const answer = await showWarning(
        tr('Stop checking the certificate of {0}?', profile.host),
        {
          modal: true,
          detail: tr('{0}\n\nThe connection stays encrypted, but DBX will no longer check that it is this server that answers: whoever can get between you and it could read the password and the data. "{1}" stays like that until you edit it.', message, profile.name),
        },
        'Trust Certificate',
      );
      if (answer !== 'Trust Certificate') return;
      await store.update(trusting(profile));
      await connect({ kind: 'connection', conn: profile.id });
    } else if (choice === 'Retry') await connect({ kind: 'connection', conn: profile.id });
    else if (choice === 'Re-enter Password') await reenterPassword(profile);
    else if (choice === 'Show Log') await vscode.commands.executeCommand('dbx.log.show');
    else if (choice === 'Edit Connection') await editConnection({ kind: 'connection', conn: profile.id });
  }

  /** A wrong password is corrected with one question: the new one is tried first, and only kept if the server takes it. */
  async function reenterPassword(profile: ConnectionProfile): Promise<void> {
    const entered = await showInput({ title: tr('Connect to {0}', profile.name), prompt: tr('Password for {0}@{1} (leave empty if none)', profile.user, profile.host), password: true, ignoreFocusOut: true });
    if (entered === undefined) return;
    const via = profile.ssh ? await store.getSshSecret(profile.id) : undefined;
    try {
      const tested = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: tr('Testing connection to {0}…', profile.name), cancellable: true }, (_progress, token) => untilCancelled(manager.test(profile, entered, via), token));
      if (tested === CANCELLED) return;
    } catch (err) {
      if (err instanceof CancelledError) return;
      await offerRecovery(profile, err);
      return;
    }
    await store.setPassword(profile.id, entered);
    await connect({ kind: 'connection', conn: profile.id });
  }

  /** What a click on the red row of the tree offers: the way out of a failed connection, or a look at the message. */
  async function resolveError(node?: Node): Promise<void> {
    if (node?.kind !== 'message' || !node.conn) return;
    const profile = store.get(node.conn);
    const state = profile ? manager.state(profile.id) : undefined;
    if (profile && state?.kind === 'error') return recover(profile, state.message, state.errorKind);
    // The server was reached, and something it was asked failed: the message is all there is, so it can be read, kept and looked up in the log.
    const choice = await showError(plain(node.text), 'Refresh', 'Copy Message', 'Show Log');
    if (choice === 'Refresh') explorer.invalidate();
    else if (choice === 'Copy Message') await vscode.env.clipboard.writeText(node.text);
    else if (choice === 'Show Log') await vscode.commands.executeCommand('dbx.log.show');
  }

  async function connect(node?: Node): Promise<void> {
    if (redis.owns(node)) return redis.connect(node);
    if (mongo.owns(node)) return mongo.connect(node);
    const profile = await pickConnection(node, 'Connect to…');
    if (!profile) return;
    explorer.clearIdle(profile.id);
    manager.reset(profile.id);
    try {
      await vscode.window.withProgress({ location: { viewId: VIEW_ID } }, () => manager.connect(profile.id));
      explorer.invalidate({ kind: 'connection', conn: profile.id });
    } catch (err) {
      if (err instanceof CancelledError) return;
      await offerRecovery(profile, err);
    }
  }

  async function disconnect(node?: Node): Promise<void> {
    if (redis.owns(node)) return redis.disconnect(node);
    if (mongo.owns(node)) return mongo.disconnect(node);
    const profile = await pickConnection(node, 'Disconnect from…');
    if (!profile) return;
    explorer.markIdle(profile.id);
    await manager.disconnect(profile.id, true);
    metadata.invalidate(profile.id);
    explorer.refresh();
  }

  function nameOf(node: Node | undefined, qualified: boolean): string | undefined {
    if (!node) return undefined;
    const engine = store.get(connOf(node) ?? '')?.engine;
    switch (node.kind) {
      case 'connection':
        return store.get(node.conn)?.name;
      case 'schema':
        return qualified && engine ? qualifiedName(engine, node.schema) : node.schema;
      case 'object':
        return qualified && engine ? qualifiedName(engine, node.schema, node.name) : node.name;
      case 'column':
        return qualified && engine ? qualifiedName(engine, node.schema, node.object, node.column.name) : node.column.name;
      case 'routine':
        return qualified && engine ? qualifiedName(engine, node.schema, node.routine.name) : node.routine.name;
      case 'trigger':
        return qualified && engine ? qualifiedName(engine, node.schema, node.trigger.name) : node.trigger.name;
      case 'mongoConn':
        return store.getMongo(node.conn)?.name;
      case 'mongoDb':
        return node.db;
      case 'mongoColl':
        return node.coll;
      case 'redisConn':
        return store.getRedis(node.conn)?.name;
      case 'redisKey':
        return node.key;
      case 'redisFolder':
        return node.prefix;
      default:
        return undefined;
    }
  }

  const copy = (qualified: boolean) => async (node?: Node) => {
    const name = nameOf(node, qualified);
    if (name) await vscode.env.clipboard.writeText(name);
  };

  // The menus pass (node, selection[]); a command run from a button has only the node.
  const targets = (node: Node | undefined, selection: unknown): Node[] => {
    const nodes = Array.isArray(selection) && selection.length > 0 ? (selection as Node[]) : node ? [node] : [];
    return nodes.filter((n) => n.kind === 'object' || n.kind === 'missing');
  };

  const pinOf = (node: Node): Pin | undefined => {
    if (node.kind !== 'object' && node.kind !== 'missing') return undefined;
    const database = store.get(node.conn)?.database;
    return database === undefined ? undefined : { conn: node.conn, database, schema: node.schema, name: node.name };
  };

  const pin = async (node?: Node, selection?: unknown): Promise<void> => {
    const list = targets(node, selection).flatMap((n) => pinOf(n) ?? []);
    if (list.length > 0) await pins.add(list);
  };

  const unpin = async (node?: Node, selection?: unknown): Promise<void> => {
    const list = targets(node, selection).flatMap((n) => pinOf(n) ?? []);
    if (list.length > 0) await pins.remove(list);
  };

  const unpinAll = async (node?: Node): Promise<void> => {
    if (node?.kind !== 'pinned') return;
    const profile = store.get(node.conn);
    if (!profile) return;
    const answer = await showWarning(tr('Unpin all {0} {1} of {2}?', node.count, tr(node.count === 1 ? 'table or view' : 'tables and views'), profile.name), { modal: true, detail: 'Nothing changes in the database.' }, 'Unpin All');
    if (answer === 'Unpin All') await pins.clear(node.conn, profile.database);
  };

  return [
    vscode.commands.registerCommand('dbx.connection.add', () => addConnection()),
    vscode.commands.registerCommand('dbx.connection.addFromUrl', addFromUrl),
    vscode.commands.registerCommand('dbx.connection.editJson', openConnectionsJson),
    vscode.commands.registerCommand('dbx.connection.edit', editConnection),
    vscode.commands.registerCommand('dbx.connection.changeDatabase', changeDatabase),
    vscode.commands.registerCommand('dbx.connection.remove', removeConnection),
    vscode.commands.registerCommand('dbx.connection.connect', connect),
    vscode.commands.registerCommand('dbx.connection.disconnect', disconnect),
    vscode.commands.registerCommand('dbx.connection.resolveError', resolveError),
    vscode.commands.registerCommand('dbx.connection.rename', rename),
    vscode.commands.registerCommand('dbx.connection.duplicate', duplicate),
    vscode.commands.registerCommand('dbx.connection.moveToGroup', moveToGroup),
    vscode.commands.registerCommand('dbx.group.rename', rename),
    vscode.commands.registerCommand('dbx.group.remove', removeGroup),
    vscode.commands.registerCommand('dbx.explorer.refresh', (node?: Node) => explorer.invalidate(node)),
    vscode.commands.registerCommand('dbx.explorer.refreshAll', () => explorer.invalidate()),
    vscode.commands.registerCommand('dbx.explorer.copyName', copy(false)),
    vscode.commands.registerCommand('dbx.explorer.copyQualifiedName', copy(true)),
    vscode.commands.registerCommand('dbx.explorer.pin', pin),
    vscode.commands.registerCommand('dbx.explorer.unpin', unpin),
    vscode.commands.registerCommand('dbx.explorer.unpinAll', unpinAll),
  ];
}
