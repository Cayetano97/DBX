// The host side of the Redis pages: a tab for a key (read a page at a time, changed through keyOps.ts) and a tab for a console (run through consoleRun.ts).
// This is where the connection's safety settings are enforced, because the page is only a page: a read-only connection refuses every change and a
// connection that asks before changing things asks here, in a modal question, before anything is sent.
import * as vscode from 'vscode';
import { allowWrite } from '../ui/allowWrite.ts';
import { plain } from '../ui/plain.ts';
import { viewerHtml } from '../table/html.ts';
import type { PageThemes } from '../theme/pages.ts';
import { formatTtl, parseTtl } from './format.ts';
import { applyOp, freeCopyName, readFirst, readHead, readPage, startPosition, type Position } from './keyOps.ts';
import { runText, type RunPolicy } from './consoleRun.ts';
import type { RedisManager } from './manager.ts';
import type { RedisProfile } from './profile.ts';
import type { ConsoleEntry, FromConsole, FromKey, KeyBody, KeyHead, ToConsole, ToKey } from './protocol.ts';
import { showWarning, showInput } from '../ui/messages.ts';

export interface ViewDeps {
  redis: RedisManager;
  themes: PageThemes;
  extensionUri: vscode.Uri;
  log: vscode.LogOutputChannel;
  state: vscode.Memento;
  /** Something was added, renamed or deleted: the tree of this connection is out of date. */
  changed(conn: string): void;
}

const label = (p: RedisProfile): string => (p.environment ? `${p.name} (${p.environment})` : p.name);

export { allowWrite };

const rootOf = (deps: ViewDeps): vscode.Uri => vscode.Uri.joinPath(deps.extensionUri, 'dist', 'webview');

// ---- a key ----

const DELETES = new Set(['hdel', 'ldel', 'srem', 'zrem', 'xdel']);

export class KeyPanel {
  readonly panel: vscode.WebviewPanel;
  private conn: string;
  private db: number;
  key: string;
  /** Opened by a click on the tree and not changed since: the next click may replace it. */
  preview: boolean;
  private head: KeyHead | undefined;
  private position: Position = startPosition();
  private ready = false;
  private loading = 0;
  private readonly deps: ViewDeps;
  readonly onClosed: () => void;

  constructor(deps: ViewDeps, conn: string, db: number, key: string, preview: boolean, onClosed: () => void) {
    this.deps = deps;
    this.conn = conn;
    this.db = db;
    this.key = key;
    this.preview = preview;
    this.onClosed = onClosed;
    const root = rootOf(deps);
    this.panel = vscode.window.createWebviewPanel('dbx.redisKey', this.titleOf(), { viewColumn: vscode.ViewColumn.Active, preserveFocus: preview }, { enableScripts: true, localResourceRoots: [root], retainContextWhenHidden: true });
    deps.themes.bindPanel(this.panel, (themeCss) => viewerHtml(this.panel.webview, root, 'redis-key', 'DBX Redis key', themeCss));
    this.panel.webview.onDidReceiveMessage((m: FromKey) => void this.handle(m));
    this.panel.onDidDispose(() => this.onClosed());
  }

  get id(): string {
    return `${this.conn}\u0001${this.db}\u0001${this.key}`;
  }

  /** Shows another key in this tab (the preview tab is reused by the clicks that follow). */
  async show(conn: string, db: number, key: string): Promise<void> {
    this.conn = conn;
    this.db = db;
    this.key = key;
    this.panel.title = this.titleOf();
    await this.load();
  }

  private titleOf(): string {
    return this.key.length > 40 ? `${this.key.slice(0, 39)}…` : this.key;
  }

  private post(message: ToKey): void {
    void this.panel.webview.postMessage(message);
  }

  private profile(): RedisProfile | undefined {
    return this.deps.redis.profile(this.conn);
  }

  private async handle(m: FromKey): Promise<void> {
    try {
      switch (m.type) {
        case 'ready':
          this.ready = true;
          await this.load();
          break;
        case 'refresh':
          await this.load();
          break;
        case 'more':
          await this.more();
          break;
        case 'op':
          await this.op(m.op);
          break;
        case 'ttl':
          await this.ttl(m.text);
          break;
        case 'rename':
          await this.rename();
          break;
        case 'duplicate':
          await this.duplicate();
          break;
        case 'delete':
          await this.delete();
          break;
        case 'copy':
          await vscode.env.clipboard.writeText(m.text);
          void vscode.window.setStatusBarMessage(vscode.l10n.t('$(check) {0} was copied', vscode.l10n.t(m.what)), 2500);
          break;
        case 'console':
          await vscode.commands.executeCommand('dbx.redis.openConsole', { kind: 'redisDb', conn: this.conn, db: this.db, keys: 0 });
          break;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.log.warn(`Redis key ${this.key}: ${message}`);
      this.post({ type: 'error', message });
    }
  }

  async load(): Promise<void> {
    if (!this.ready) return;
    const profile = this.profile();
    if (!profile) return;
    const token = ++this.loading;
    this.post({ type: 'busy', busy: true });
    try {
      const session = await this.deps.redis.session(this.conn);
      const head = await readHead(session, this.db, this.key);
      const first = await readFirst(session, this.db, head);
      if (token !== this.loading) return;
      this.head = head;
      this.position = first.position;
      this.post({ type: 'init', init: { connection: profile.name, ...(profile.environment ? { environment: profile.environment } : {}), db: this.db, readOnly: profile.readOnly === true, head, body: first.body } });
    } catch (err) {
      this.post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      if (token === this.loading) this.post({ type: 'busy', busy: false });
    }
  }

  private async more(): Promise<void> {
    if (!this.head) return;
    const session = await this.deps.redis.session(this.conn);
    const page = await readPage(session, this.db, this.head, this.position);
    this.position = page.position;
    this.post({ type: 'append', body: page.body satisfies KeyBody });
  }

  /** A change was made here: the tab is no longer a preview that the next click replaces. */
  private touched(): void {
    this.preview = false;
  }

  private async op(op: Parameters<typeof applyOp>[3]): Promise<void> {
    const profile = this.profile();
    if (!profile) return;
    const what = DELETES.has(op.op) ? 'Delete from the key' : op.op === 'setString' || op.op === 'lset' ? 'Change a value' : op.op === 'hset' || op.op === 'zadd' ? 'Change the key' : 'Add to the key';
    if (!(await allowWrite(profile, what, `${this.key} in db${this.db}`))) return;
    const session = await this.deps.redis.session(this.conn);
    await applyOp(session, this.db, this.key, op);
    this.touched();
    await this.load();
    this.deps.changed(this.conn);
  }

  private async ttl(text: string): Promise<void> {
    const profile = this.profile();
    if (!profile) return;
    const ms = text === '' ? undefined : parseTtl(text);
    if (text !== '' && ms === undefined) return this.post({ type: 'error', message: vscode.l10n.t('"{0}" is not a time. Use 90, 90s, 5m, 2h or 3d.', text) });
    if (!(await allowWrite(profile, ms === undefined ? 'Remove the expiry' : `Make the key expire in ${formatTtl(ms)}`, this.key))) return;
    const session = await this.deps.redis.session(this.conn);
    if (!(await session.setTtl(this.db, this.key, ms))) this.post({ type: 'error', message: vscode.l10n.t('The key is not there any more.') });
    this.touched();
    await this.load();
  }

  private async rename(): Promise<void> {
    const profile = this.profile();
    if (!profile) return;
    const to = await showInput({ title: vscode.l10n.t('Rename key'), prompt: vscode.l10n.t('New name for {0}', this.key), value: this.key, ignoreFocusOut: true, validateInput: (v) => (v === '' ? vscode.l10n.t('A key needs a name') : v === this.key ? vscode.l10n.t('That is the name it has') : undefined) });
    if (to === undefined) return;
    if (!(await allowWrite(profile, 'Rename a key', `${this.key} → ${to}`))) return;
    const session = await this.deps.redis.session(this.conn);
    if (!(await session.rename(this.db, this.key, to, false))) {
      const answer = await showWarning(vscode.l10n.t('A key named "{0}" exists.', to), { modal: true, detail: 'Renaming over it deletes it.' }, 'Replace It');
      if (answer !== 'Replace It') return;
      await session.rename(this.db, this.key, to, true);
    }
    this.touched();
    await this.show(this.conn, this.db, to);
    this.deps.changed(this.conn);
  }

  private async duplicate(): Promise<void> {
    const profile = this.profile();
    if (!profile) return;
    const session = await this.deps.redis.session(this.conn);
    const suggestion = await freeCopyName(session, this.db, this.key);
    const to = await showInput({ title: vscode.l10n.t('Duplicate key'), prompt: vscode.l10n.t('Name of the copy of {0}', this.key), value: suggestion, ignoreFocusOut: true, validateInput: (v) => (v === '' ? vscode.l10n.t('A key needs a name') : v === this.key ? vscode.l10n.t('Choose another name') : undefined) });
    if (to === undefined) return;
    if (!(await allowWrite(profile, 'Copy a key', `${this.key} → ${to}`))) return;
    if (!(await session.copy(this.db, this.key, to, false))) {
      const answer = await showWarning(vscode.l10n.t('A key named "{0}" exists.', to), { modal: true, detail: 'Copying over it replaces it.' }, 'Replace It');
      if (answer !== 'Replace It') return;
      await session.copy(this.db, this.key, to, true);
    }
    this.deps.changed(this.conn);
    await vscode.commands.executeCommand('dbx.redis.openKey', { kind: 'redisKey', conn: this.conn, db: this.db, key: to, label: to, type: this.head?.type ?? 'string', ttl: -1 });
  }

  private async delete(): Promise<void> {
    const profile = this.profile();
    if (!profile) return;
    if (!(await allowWrite(profile, `Delete the key "${this.key}"`, 'It cannot be undone.', true))) return;
    const session = await this.deps.redis.session(this.conn);
    await session.del(this.db, [this.key]);
    this.deps.changed(this.conn);
    await this.load();
  }
}

// ---- a console ----

const HISTORY_KEY = 'dbx.redis.history';
const HISTORY_MAX = 200;

export class ConsolePanel {
  readonly panel: vscode.WebviewPanel;
  private readonly conn: string;
  private readonly db: number;
  private readonly deps: ViewDeps;
  private cancelled = false;
  private running = false;
  readonly onClosed: () => void;

  constructor(deps: ViewDeps, conn: string, db: number, onClosed: () => void) {
    this.deps = deps;
    this.conn = conn;
    this.db = db;
    this.onClosed = onClosed;
    const name = deps.redis.profile(conn)?.name ?? conn;
    const root = rootOf(deps);
    this.panel = vscode.window.createWebviewPanel('dbx.redisConsole', `Redis: ${name} db${db}`, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [root], retainContextWhenHidden: true });
    deps.themes.bindPanel(this.panel, (themeCss) => viewerHtml(this.panel.webview, root, 'redis-console', 'DBX Redis console', themeCss));
    this.panel.webview.onDidReceiveMessage((m: FromConsole) => void this.handle(m));
    this.panel.onDidDispose(() => this.onClosed());
  }

  private post(message: ToConsole): void {
    void this.panel.webview.postMessage(message);
  }

  private history(): string[] {
    return this.deps.state.get<string[]>(HISTORY_KEY, []);
  }

  private async handle(m: FromConsole): Promise<void> {
    switch (m.type) {
      case 'ready': {
        const profile = this.deps.redis.profile(this.conn);
        if (!profile) return;
        try {
          const session = await this.deps.redis.session(this.conn);
          this.post({ type: 'init', init: { connection: profile.name, ...(profile.environment ? { environment: profile.environment } : {}), db: this.db, readOnly: profile.readOnly === true, version: session.version, history: this.history() } });
        } catch (err) {
          this.post({ type: 'init', init: { connection: profile.name, db: this.db, readOnly: profile.readOnly === true, version: '', history: this.history() } });
          this.post({ type: 'result', entry: { id: 0, command: 'connect', text: vscode.l10n.t('(error) {0}', err instanceof Error ? err.message : String(err)), ok: false, ms: 0 } });
        }
        break;
      }
      case 'cancel':
        this.cancelled = true;
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(m.text);
        void vscode.window.setStatusBarMessage(vscode.l10n.t('$(check) {0} was copied', vscode.l10n.t(m.what)), 2500);
        break;
      case 'run':
        await this.run(m.text);
        break;
    }
  }

  private async run(text: string): Promise<void> {
    if (this.running) return;
    const profile = this.deps.redis.profile(this.conn);
    if (!profile) return;
    this.running = true;
    this.cancelled = false;
    this.post({ type: 'busy', busy: true });
    const history = [...this.history().filter((h) => h !== text), text].slice(-HISTORY_MAX);
    void this.deps.state.update(HISTORY_KEY, history);
    const policy: RunPolicy = {
      readOnly: profile.readOnly === true,
      confirmWrites: profile.confirmWrites === true,
      isCancelled: () => this.cancelled,
      confirm: async (kind, what) => {
        const title = kind === 'dangerous' ? `Run a dangerous command on ${label(profile)}?` : kind === 'heavy' ? `Run a slow command on ${label(profile)}?` : `Change data on ${label(profile)}?`;
        return (await showWarning(plain(title), { modal: true, detail: plain(what) }, 'Run')) !== undefined;
      },
    };
    let changed = false;
    try {
      const session = await this.deps.redis.session(this.conn);
      await runText(session, this.db, text, policy, (entry: ConsoleEntry) => {
        if (entry.ok && !/^(get|mget|exists|type|ttl|pttl|scan|keys|dbsize|ping|info|hget|hgetall|lrange|smembers|zrange|xrange|llen|scard|zcard|hlen|strlen)\b/i.test(entry.command.trim())) changed = true;
        this.post({ type: 'result', entry });
      });
    } catch (err) {
      this.post({ type: 'result', entry: { id: -1, command: text, text: vscode.l10n.t('(error) {0}', err instanceof Error ? err.message : String(err)), ok: false, ms: 0 } });
    } finally {
      this.running = false;
      this.post({ type: 'busy', busy: false });
      if (changed) this.deps.changed(this.conn);
    }
  }
}
