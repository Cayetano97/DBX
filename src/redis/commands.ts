// The Redis commands of DBX: add, edit, remove, connect and disconnect a Redis connection (the explorer's own commands hand Redis nodes over to the handlers
// here), open a key or a console, search keys, make a key, delete a key or everything under a prefix, read the server's INFO.
import * as vscode from 'vscode';
import { CancelledError } from '../core/connectionManager.ts';
import type { ConnectionStore, SshSecret } from '../core/connectionStore.ts';
import { CANCELLED, untilCancelled } from '../core/untilCancelled.ts';
import { isRedisNode } from '../explorer/model.ts';
import type { Node, RedisNode } from '../explorer/model.ts';
import type { PageThemes } from '../theme/pages.ts';
import { plain } from '../ui/plain.ts';
import { QuickInputPrompter } from '../ui/quickInputPrompter.ts';
import { runRedisWizard } from '../ui/redisWizard.ts';
import { applyOp, commandsOf } from './keyOps.ts';
import type { RedisManager } from './manager.ts';
import { DEFAULT_KEY_DELIMITER, parseRedisUrl, type RedisProfile } from './profile.ts';
import { prefixPattern } from './keyTree.ts';
import type { RedisTree } from './tree.ts';
import { allowWrite, ConsolePanel, KeyPanel, type ViewDeps } from './views.ts';
import { showError, showWarning, showInfo, showPick, showInput } from '../ui/messages.ts';

export interface RedisCommandDeps {
  store: ConnectionStore;
  redis: RedisManager;
  tree: RedisTree;
  themes: PageThemes;
  extensionUri: vscode.Uri;
  log: vscode.LogOutputChannel;
  state: vscode.Memento;
  /** Redraws the tree below a connection (and forgets what was read of it). */
  refresh(conn: string): void;
  markIdle(conn: string): void;
  clearIdle(conn: string): void;
}

/** What the explorer's connection commands do with a Redis connection. */
export interface RedisHandlers {
  owns(node: Node | undefined): boolean;
  connect(node: Node | undefined): Promise<void>;
  disconnect(node: Node | undefined): Promise<void>;
  edit(node: Node | undefined): Promise<void>;
  remove(node: Node | undefined): Promise<void>;
  add(): Promise<void>;
  addFromUrl(url: string): Promise<void>;
}

/** For the integration tests. */
export interface RedisApi {
  openKey(conn: string, db: number, key: string): Promise<KeyPanel>;
  keyPanels(): KeyPanel[];
  openConsole(conn: string, db: number): ConsolePanel;
}

const MAX_DELETE_SCAN = 1_000_000;

export function registerRedis(deps: RedisCommandDeps): { disposables: vscode.Disposable[]; handlers: RedisHandlers; api: RedisApi } {
  const { store, redis, tree } = deps;
  const viewDeps: ViewDeps = { redis, themes: deps.themes, extensionUri: deps.extensionUri, log: deps.log, state: deps.state, changed: (conn) => deps.refresh(conn) };
  const keyPanels = new Map<string, KeyPanel>();
  const consoles = new Map<string, ConsolePanel>();
  let preview: KeyPanel | undefined;

  const connOf = (node?: Node): string | undefined => (node && 'conn' in node ? node.conn : undefined);

  async function pickRedis(node: Node | undefined, placeHolder: string): Promise<RedisProfile | undefined> {
    const id = connOf(node);
    const direct = id ? store.getRedis(id) : undefined;
    if (direct) return direct;
    const all = store.listRedis();
    if (all.length === 0) {
      const action = await showInfo('There are no Redis connections yet.', 'Add Redis Connection');
      if (action) await vscode.commands.executeCommand('dbx.redis.add');
      return undefined;
    }
    return (await showPick(all.map((profile) => ({ label: profile.name, description: `${profile.host}:${profile.port}`, profile })), { placeHolder }))?.profile;
  }

  // ---- connections ----

  const trusting = (profile: RedisProfile): RedisProfile => ({ ...profile, ssl: 'no-verify' });

  /** Tests the profile and saves it; when the test fails the user decides what happens next. */
  async function testAndSave(profile: RedisProfile, password: string | undefined, editing: boolean, tunnel?: SshSecret): Promise<'saved' | 'edit' | 'cancelled'> {
    const secret = password ?? (await store.getPassword(profile.id)) ?? '';
    let candidate = profile;
    const via = tunnel ?? (profile.ssh ? await store.getSshSecret(profile.id) : undefined);
    for (;;) {
      try {
        const version = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Testing connection to {0}…', candidate.name), cancellable: true }, (_progress, token) => untilCancelled(redis.test(candidate, secret, via), token));
        if (version === CANCELLED) return 'cancelled';
        deps.log.info(`Test of ${candidate.name}: Redis ${version}`);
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
    if (editing) await store.updateRedis(candidate, password, tunnel);
    else await store.addRedis(candidate, secret, tunnel);
    redis.reset(candidate.id);
    return 'saved';
  }

  async function add(start?: { profile: RedisProfile; password: string }): Promise<void> {
    const prompter = new QuickInputPrompter();
    try {
      let draft: { profile: RedisProfile; password: string; sshSecret?: SshSecret } | undefined;
      for (;;) {
        const result = await runRedisWizard(prompter, { draft, start: draft ? undefined : start, takenNames: store.names() });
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

  async function addFromUrl(url: string): Promise<void> {
    const parsed = parseRedisUrl(url);
    if (!parsed.ok) return void showError(parsed.error);
    await add({ profile: parsed.profile, password: parsed.password });
  }

  async function edit(node?: Node): Promise<void> {
    const existing = await pickRedis(node, 'Redis connection to edit');
    if (!existing) return;
    const prompter = new QuickInputPrompter();
    try {
      let draft: { profile: RedisProfile; password: string; sshSecret?: SshSecret } | undefined;
      for (;;) {
        const result = await runRedisWizard(prompter, { existing, draft, takenNames: store.names().filter((n) => n !== existing.name) });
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

  async function remove(node?: Node): Promise<void> {
    const profile = await pickRedis(node, 'Redis connection to remove');
    if (!profile) return;
    const answer = await showWarning(vscode.l10n.t('Remove connection "{0}"?', profile.name), { modal: true, detail: 'The saved password is deleted too. Nothing changes on the server.' }, 'Remove');
    if (answer !== 'Remove') return;
    await redis.disconnect(profile.id);
    await store.remove(profile.id);
    for (const [key, panel] of keyPanels) if (key.startsWith(`${profile.id}\u0001`)) panel.panel.dispose();
    for (const [key, panel] of consoles) if (key.startsWith(`${profile.id}\u0001`)) panel.panel.dispose();
  }

  /** A wrong password is corrected with one question: the new one is tried first, and only kept if the server takes it. */
  async function reenterPassword(profile: RedisProfile): Promise<void> {
    const entered = await showInput({ title: vscode.l10n.t('Connect to {0}', profile.name), prompt: vscode.l10n.t('Password for {0}@{1} (leave empty if none)', profile.user || 'default', profile.host), password: true, ignoreFocusOut: true });
    if (entered === undefined) return;
    const via = profile.ssh ? await store.getSshSecret(profile.id) : undefined;
    try {
      const tested = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Testing connection to {0}…', profile.name), cancellable: true }, (_progress, token) => untilCancelled(redis.test(profile, entered, via), token));
      if (tested === CANCELLED) return;
    } catch (err) {
      if (err instanceof CancelledError) return;
      const message = err instanceof Error ? err.message : String(err);
      const kind = (err as { auth?: boolean; certificate?: boolean }) ?? {};
      const actions = kind.certificate ? ['Trust Certificate and Retry', 'Edit Connection', 'Show Log'] : ['Re-enter Password', 'Edit Connection', 'Show Log'];
      const choice = await showError(plain(vscode.l10n.t('Could not connect to {0}: {1}', profile.name, message)), ...actions);
      if (choice === 'Re-enter Password') await reenterPassword(profile);
      else if (choice === 'Edit Connection') await edit({ kind: 'redisConn', conn: profile.id });
      else if (choice === 'Show Log') await vscode.commands.executeCommand('dbx.log.show');
      return;
    }
    await store.setPassword(profile.id, entered);
    await connect({ kind: 'redisConn', conn: profile.id });
  }

  async function connect(node?: Node): Promise<void> {
    const profile = await pickRedis(node, 'Connect to…');
    if (!profile) return;
    deps.clearIdle(profile.id);
    redis.reset(profile.id);
    try {
      await vscode.window.withProgress({ location: { viewId: 'dbx.connections' } }, () => redis.connect(profile.id));
      deps.refresh(profile.id);
    } catch (err) {
      if (err instanceof CancelledError) return;
      const message = err instanceof Error ? err.message : String(err);
      const kind = (err as { auth?: boolean; certificate?: boolean }) ?? {};
      const actions = kind.certificate ? ['Trust Certificate and Retry', 'Edit Connection', 'Show Log'] : kind.auth ? ['Re-enter Password', 'Edit Connection', 'Show Log'] : ['Retry', 'Edit Connection', 'Show Log'];
      const choice = await showError(plain(vscode.l10n.t('Could not connect to {0}: {1}', profile.name, message)), ...actions);
      if (choice === 'Retry') await connect({ kind: 'redisConn', conn: profile.id });
      else if (choice === 'Re-enter Password') await reenterPassword(profile);
      else if (choice === 'Edit Connection') await edit({ kind: 'redisConn', conn: profile.id });
      else if (choice === 'Show Log') await vscode.commands.executeCommand('dbx.log.show');
      else if (choice === 'Trust Certificate and Retry') {
        const answer = await showWarning(
          vscode.l10n.t('Stop checking the certificate of {0}?', profile.host),
          { modal: true, detail: vscode.l10n.t('{0}\n\nThe connection stays encrypted, but DBX will no longer check that it is this server that answers: whoever can get between you and it could read the password and the data. "{1}" stays like that until you edit it.', message, profile.name) },
          'Trust Certificate',
        );
        if (answer !== 'Trust Certificate') return;
        await store.updateRedis(trusting(profile));
        await connect({ kind: 'redisConn', conn: profile.id });
      }
    }
  }

  async function disconnect(node?: Node): Promise<void> {
    const profile = await pickRedis(node, 'Disconnect from…');
    if (!profile) return;
    deps.markIdle(profile.id);
    await redis.disconnect(profile.id);
    deps.refresh(profile.id);
  }

  // ---- keys ----

  const keyNode = (node: Node | undefined): Extract<RedisNode, { kind: 'redisKey' }> | undefined => (node?.kind === 'redisKey' ? node : undefined);

  async function openKey(conn: string, db: number, key: string, asPreview: boolean): Promise<KeyPanel> {
    const id = `${conn}\u0001${db}\u0001${key}`;
    const open = keyPanels.get(id);
    if (open) {
      open.panel.reveal(undefined, asPreview);
      await open.load();
      return open;
    }
    if (asPreview && preview && keyPanels.get(preview.id) === preview && preview.preview) {
      const reused = preview;
      keyPanels.delete(reused.id);
      await reused.show(conn, db, key);
      keyPanels.set(reused.id, reused);
      reused.panel.reveal(undefined, true);
      return reused;
    }
    const panel: KeyPanel = new KeyPanel(viewDeps, conn, db, key, asPreview, () => {
      for (const [k, p] of keyPanels) if (p === panel) keyPanels.delete(k);
      if (preview === panel) preview = undefined;
    });
    keyPanels.set(panel.id, panel);
    if (asPreview) preview = panel;
    return panel;
  }

  async function openKeyCommand(node?: Node, options?: { preview?: boolean }): Promise<void> {
    const k = keyNode(node);
    if (!k) return;
    await openKey(k.conn, k.db, k.key, options?.preview === true);
  }

  function openConsole(conn: string, db: number): ConsolePanel {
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
    const profile = await pickRedis(node, 'Redis connection for the console');
    if (!profile) return;
    const db = node && 'db' in node && typeof node.db === 'number' ? node.db : profile.database;
    openConsole(profile.id, db);
  }

  /** The database and prefix a command that starts from a node works on. */
  const placeOf = (node?: Node): { conn: string; db: number; prefix: string } | undefined => {
    if (node?.kind === 'redisDb') return { conn: node.conn, db: node.db, prefix: '' };
    if (node?.kind === 'redisFolder') return { conn: node.conn, db: node.db, prefix: node.prefix };
    if (node?.kind === 'redisKey') return { conn: node.conn, db: node.db, prefix: '' };
    return undefined;
  };

  async function search(node?: Node): Promise<void> {
    const place = placeOf(node) ?? (await (async () => {
      const profile = await pickRedis(node, 'Redis connection to search');
      return profile ? { conn: profile.id, db: profile.database, prefix: '' } : undefined;
    })());
    if (!place) return;
    const typed = await showInput({
      title: vscode.l10n.t('Search keys in db{0}', place.db),
      prompt: vscode.l10n.t('A pattern: * any text, ? one character, [ab] one of them (a text with none of these is searched inside the key names)'),
      value: place.prefix ? prefixPattern(place.prefix) : '',
      ignoreFocusOut: true,
    });
    if (typed === undefined || typed.trim() === '') return;
    const pattern = /[*?[\]]/.test(typed) ? typed : `*${typed}*`;
    try {
      const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Searching {0}…', pattern) }, () => tree.search(place.conn, place.db, pattern));
      if (found.keys.length === 0) return void showInfo(vscode.l10n.t('No key matches {0}.', pattern));
      const described = await (await redis.session(place.conn)).describe(place.db, found.keys.slice(0, 1000));
      const pick = await showPick(described.map((k) => ({ label: k.key, description: k.type })), {
        title: vscode.l10n.t('{0}{1} {2} match {3}', found.keys.length, found.complete ? '' : '+', vscode.l10n.t(found.keys.length === 1 ? 'key' : 'keys'), pattern),
        placeHolder: vscode.l10n.t('Open a key'),
        matchOnDescription: true,
      });
      if (pick) await openKey(place.conn, place.db, pick.label, false);
    } catch (err) {
      void showError(plain(vscode.l10n.t('Search failed: {0}', err instanceof Error ? err.message : String(err))));
    }
  }

  async function newKey(node?: Node): Promise<void> {
    const place = placeOf(node);
    const profile = await pickRedis(node, 'Redis connection for the new key');
    if (!profile) return;
    const db = place?.db ?? profile.database;
    const type = await showPick(
      [
        { label: 'string', description: 'text, a number, JSON…' },
        { label: 'hash', description: 'fields with values' },
        { label: 'list', description: 'items in order' },
        { label: 'set', description: 'members, each once' },
        { label: 'zset', description: 'members with a score, ordered by it' },
        { label: 'stream', description: 'an append-only log of entries' },
      ],
      { placeHolder: vscode.l10n.t('Type of the new key') },
    );
    if (!type) return;
    const name = await showInput({
      title: vscode.l10n.t('New {0} in db{1}', type.label, db),
      prompt: vscode.l10n.t('Name of the key ({0} makes folders in the tree)', profile.keyDelimiter ?? DEFAULT_KEY_DELIMITER),
      value: place?.prefix ?? '',
      ignoreFocusOut: true,
      validateInput: (v) => (v === '' ? vscode.l10n.t('A key needs a name') : undefined),
    });
    if (name === undefined || name === '') return;
    const ask = (prompt: string, value = ''): Thenable<string | undefined> => showInput({ title: vscode.l10n.t('New {0}: {1}', type.label, name), prompt, value, ignoreFocusOut: true });
    let op: Parameters<typeof applyOp>[3];
    switch (type.label) {
      case 'string': {
        const v = await ask('Value');
        if (v === undefined) return;
        op = { op: 'setString', text: v };
        break;
      }
      case 'hash': {
        const f = await ask('First field');
        if (!f) return;
        const v = await ask(`Value of ${f}`);
        if (v === undefined) return;
        op = { op: 'hset', field: { text: f }, value: v };
        break;
      }
      case 'list': {
        const v = await ask('First item');
        if (v === undefined) return;
        op = { op: 'rpush', value: v };
        break;
      }
      case 'set': {
        const v = await ask('First member');
        if (v === undefined) return;
        op = { op: 'sadd', value: v };
        break;
      }
      case 'zset': {
        const m = await ask('First member');
        if (!m) return;
        const sc = await ask(`Score of ${m}`, '0');
        if (sc === undefined) return;
        op = { op: 'zadd', member: { text: m }, score: sc };
        break;
      }
      default: {
        const f = await ask('First entry, as name=value (more fields: name=value name2=value2)', 'field=value');
        if (!f) return;
        op = { op: 'xadd', fields: f.split(/\s+/).filter(Boolean).map((p) => ({ name: p.slice(0, Math.max(0, p.indexOf('='))) || p, value: p.includes('=') ? p.slice(p.indexOf('=') + 1) : '' })) };
      }
    }
    if (!(await allowWrite(profile, `Create the key "${name}"`, commandsOf(name, op).map((c) => String(c[0])).join(' ')))) return;
    try {
      const session = await redis.session(profile.id);
      if (Number(await session.call(db, ['EXISTS', name])) === 1) {
        const answer = await showWarning(vscode.l10n.t('A key named "{0}" exists.', name), { modal: true, detail: 'Writing to it changes it: a string is replaced, the other types get one more row.' }, 'Continue');
        if (answer !== 'Continue') return;
      }
      await applyOp(session, db, name, op, false);
      deps.refresh(profile.id);
      await openKey(profile.id, db, name, false);
    } catch (err) {
      void showError(plain(vscode.l10n.t('Could not create the key: {0}', err instanceof Error ? err.message : String(err))));
    }
  }

  async function deleteNode(node?: Node): Promise<void> {
    if (!isRedisNode(node) || node.kind === 'redisConn') return;
    const profile = store.getRedis(node.conn);
    if (!profile) return;
    const session = await redis.session(node.conn);
    if (node.kind === 'redisKey') {
      if (!(await allowWrite(profile, `Delete the key "${node.key}"`, 'It cannot be undone.', true))) return;
      await session.del(node.db, [node.key]);
      deps.refresh(node.conn);
      return;
    }
    const prefix = node.kind === 'redisFolder' ? node.prefix : '';
    const pattern = prefix === '' ? '*' : prefixPattern(prefix);
    const { count, exact } = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Counting the keys…') }, () => session.count(node.db, pattern, MAX_DELETE_SCAN));
    if (count === 0) return void showInfo('There are no keys to delete.');
    const counted = exact ? count.toLocaleString('en') : vscode.l10n.t('at least {0}', count.toLocaleString('en'));
    const what = prefix === '' ? vscode.l10n.t('all {0} keys of db{1}', counted, node.db) : vscode.l10n.t('the {0} keys that start with "{1}"', counted, prefix);
    if (!(await allowWrite(profile, vscode.l10n.t('Delete {0}', what), 'It cannot be undone.', true))) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Deleting {0}…', what), cancellable: true }, async (progress, token) => {
      let last = 0;
      const result = await session.deletePattern(node.db, pattern, () => token.isCancellationRequested, (deleted) => {
        progress.report({ increment: ((deleted - last) / Math.max(1, count)) * 100, message: vscode.l10n.t('{0} deleted', deleted.toLocaleString('en')) });
        last = deleted;
      });
      void showInfo(vscode.l10n.t('{0} {1} deleted{2}.', result.deleted.toLocaleString('en'), vscode.l10n.t(result.deleted === 1 ? 'key was' : 'keys were'), result.cancelled ? vscode.l10n.t(' before it was stopped') : ''));
    });
    deps.refresh(node.conn);
  }

  async function serverInfo(node?: Node): Promise<void> {
    const profile = await pickRedis(node, 'Redis connection');
    if (!profile) return;
    try {
      const session = await redis.session(profile.id);
      const text = await session.info();
      const doc = await vscode.workspace.openTextDocument({ content: `# ${profile.name}: INFO\n${text}`, language: 'ini' });
      await vscode.window.showTextDocument(doc, { preview: true });
    } catch (err) {
      void showError(plain(vscode.l10n.t('Could not read INFO: {0}', err instanceof Error ? err.message : String(err))));
    }
  }

  const handlers: RedisHandlers = {
    owns: (node) => {
      const id = connOf(node);
      return id !== undefined && store.getRedis(id) !== undefined;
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
      openKey: (conn, db, key) => openKey(conn, db, key, false),
      keyPanels: () => [...keyPanels.values()],
      openConsole,
    },
    disposables: [
      { dispose: () => [...keyPanels.values(), ...consoles.values()].forEach((p) => p.panel.dispose()) },
      vscode.commands.registerCommand('dbx.redis.add', () => add()),
      vscode.commands.registerCommand('dbx.redis.openKey', openKeyCommand),
      vscode.commands.registerCommand('dbx.redis.openConsole', openConsoleCommand),
      vscode.commands.registerCommand('dbx.redis.search', search),
      vscode.commands.registerCommand('dbx.redis.newKey', newKey),
      vscode.commands.registerCommand('dbx.redis.delete', deleteNode),
      vscode.commands.registerCommand('dbx.redis.info', serverInfo),
    ],
  };
}
