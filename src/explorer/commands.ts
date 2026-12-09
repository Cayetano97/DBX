import * as vscode from 'vscode';
import { CancelledError, type ConnectionManager } from '../core/connectionManager.ts';
import { parseConnectionUrl } from '../core/connectionUrl.ts';
import { CANCELLED, untilCancelled } from '../core/untilCancelled.ts';
import type { ConnectionStore, SshSecret } from '../core/connectionStore.ts';
import type { MetadataStore } from '../core/metadataStore.ts';
import type { Pin, PinStore } from '../core/pinStore.ts';
import { ENGINE_LABEL, SECURITY, type ConnectionProfile } from '../core/profiles.ts';
import { WorkerError } from '../core/workerClient.ts';
import { plain } from '../ui/plain.ts';
import { QuickInputPrompter } from '../ui/quickInputPrompter.ts';
import { runConnectionWizard } from '../ui/wizard.ts';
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
}

const connOf = (node?: Node): string | undefined => (node && 'conn' in node ? node.conn : undefined);

// Same server, certificate check relaxed: what the "Trust Certificate" button saves.
function trusting(profile: ConnectionProfile): ConnectionProfile {
  if (SECURITY[profile.engine] === 'ssl') return { ...profile, ssl: 'no-verify' };
  return SECURITY[profile.engine] === 'encrypt' ? { ...profile, trustServerCertificate: true } : profile;
}

export function registerExplorerCommands(deps: CommandDeps): vscode.Disposable[] {
  const { store, manager, metadata, pins, explorer, redis, mongo } = deps;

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
      profiles.map((profile) => ({ label: profile.name, description: `${ENGINE_LABEL[profile.engine]} · ${profile.engine === 'sqlite' ? profile.database : profile.host}`, profile })),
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
        const tested = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Testing connection to ${candidate.name}…`, cancellable: true }, (_progress, token) => untilCancelled(manager.test(candidate, secret, via), token));
        if (tested === CANCELLED) return 'cancelled';
        break;
      } catch (err) {
        // Escape at the SSH password or passphrase is an answer, not a failure to report.
        if (err instanceof CancelledError) return 'cancelled';
        const message = err instanceof Error ? err.message : String(err);
        const certificate = err instanceof WorkerError && err.kind === 'certificate';
        const actions = ['Edit', 'Save Anyway', ...(certificate ? ['Trust Certificate'] : [])];
        const choice = await showError(vscode.l10n.t('Could not connect to {0}', candidate.name), { modal: true, detail: message }, ...actions);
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

  async function addConnection(start?: { profile: ConnectionProfile; password: string }): Promise<void> {
    const prompter = new QuickInputPrompter();
    try {
      let draft: { profile: ConnectionProfile; password: string; sshSecret?: SshSecret } | undefined = start;
      for (;;) {
        const result = await runConnectionWizard(prompter, { draft, advanced: true, takenNames: store.list().map((p) => p.name) });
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

  // A connection string (the one a hosting panel or a .env file gives) becomes the wizard's answers, to check and name before saving.
  async function addFromUrl(): Promise<void> {
    const url = await showInput({
      title: 'Add connection from a connection string',
      prompt: 'postgresql://user:password@host:5432/database?sslmode=require (also mysql, mariadb, sqlserver, oracle, redis://, mongodb:// and sqlite: paths)',
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) => {
        if (value.trim() === '' || /^(rediss?|mongodb(\+srv)?):\/\//i.test(value.trim())) return undefined;
        const parsed = parseConnectionUrl(value);
        return parsed.ok ? undefined : parsed.error;
      },
    });
    if (!url || url.trim() === '') return;
    if (/^rediss?:\/\//i.test(url.trim())) return redis.addFromUrl(url);
    if (/^mongodb(\+srv)?:\/\//i.test(url.trim())) return mongo.addFromUrl(url);
    const parsed = parseConnectionUrl(url);
    if (!parsed.ok) return void showError(parsed.error);
    await addConnection({ profile: parsed.profile, password: parsed.password });
  }

  async function openConnectionsJson(): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: 'dbx.connections', edit: true } });
  }

  async function editConnection(node?: Node): Promise<void> {
    if (redis.owns(node)) return redis.edit(node);
    if (mongo.owns(node)) return mongo.edit(node);
    const existing = await pickConnection(node, 'Connection to edit');
    if (!existing) return;
    const prompter = new QuickInputPrompter();
    try {
      let draft: { profile: ConnectionProfile; password: string; sshSecret?: SshSecret } | undefined;
      for (;;) {
        const result = await runConnectionWizard(prompter, { existing, draft, advanced: true, takenNames: store.list().filter((p) => p.id !== existing.id).map((p) => p.name) });
        if (!result) return;
        prompter.dispose();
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
      databases = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Listing databases of ${profile.name}…` }, () => manager.databases(profile.id));
    } catch (err) {
      if (err instanceof CancelledError) return;
      await offerRecovery(profile, err);
      return;
    }
    if (databases.length <= 1) {
      void showInfo(profile.engine === 'sqlite' ? `${profile.name} is one database file.` : `${profile.name} has no other database to browse (${databases[0] ?? profile.database}).`);
      return;
    }
    const choice = await showPick(
      databases.map((database) => ({ label: database, description: database === profile.database ? 'current' : undefined })),
      { placeHolder: `Database to browse (now ${profile.database})` },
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
    const answer = await showWarning(vscode.l10n.t('Remove connection "{0}"?', profile.name), { modal: true, detail: 'The saved password is deleted too. Nothing changes in the database.' }, 'Remove');
    if (answer !== 'Remove') return;
    await manager.disconnect(profile.id);
    await store.remove(profile.id);
    await pins.clear(profile.id);
    metadata.invalidate(profile.id);
  }

  async function offerRecovery(profile: ConnectionProfile, err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    const kind = err instanceof WorkerError ? err.kind : 'other';
    const actions = kind === 'certificate' ? ['Trust Certificate and Retry', 'Edit Connection'] : kind === 'auth' ? ['Edit Connection'] : ['Retry', 'Edit Connection'];
    const choice = await showError(plain(vscode.l10n.t('Could not connect to {0}: {1}', profile.name, message)), ...actions);
    if (choice === 'Trust Certificate and Retry') {
      // It is saved in the connection, so it is asked with what it means: a button on a notification is clicked without reading,
      // and a certificate that fails is also what somebody in the middle of the connection looks like.
      const answer = await showWarning(
        vscode.l10n.t('Stop checking the certificate of {0}?', profile.host),
        {
          modal: true,
          detail: `${message}\n\nThe connection stays encrypted, but DBX will no longer check that it is this server that answers: whoever can get between you and it could read the password and the data. "${profile.name}" stays like that until you edit it.`,
        },
        'Trust Certificate',
      );
      if (answer !== 'Trust Certificate') return;
      await store.update(trusting(profile));
      await connect({ kind: 'connection', conn: profile.id });
    } else if (choice === 'Retry') await connect({ kind: 'connection', conn: profile.id });
    else if (choice === 'Edit Connection') await editConnection({ kind: 'connection', conn: profile.id });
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
    const answer = await showWarning(vscode.l10n.t('Unpin all {0} {1} of {2}?', node.count, vscode.l10n.t(node.count === 1 ? 'table or view' : 'tables and views'), profile.name), { modal: true, detail: 'Nothing changes in the database.' }, 'Unpin All');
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
    vscode.commands.registerCommand('dbx.explorer.refresh', (node?: Node) => explorer.invalidate(node)),
    vscode.commands.registerCommand('dbx.explorer.refreshAll', () => explorer.invalidate()),
    vscode.commands.registerCommand('dbx.explorer.copyName', copy(false)),
    vscode.commands.registerCommand('dbx.explorer.copyQualifiedName', copy(true)),
    vscode.commands.registerCommand('dbx.explorer.pin', pin),
    vscode.commands.registerCommand('dbx.explorer.unpin', unpin),
    vscode.commands.registerCommand('dbx.explorer.unpinAll', unpinAll),
  ];
}
