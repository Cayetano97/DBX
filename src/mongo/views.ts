// The host side of the MongoDB pages: a tab for a collection (a page of documents at a time, changed one at a time by `_id`) and a tab for a console (run
// through consoleRun.ts). This is where the connection's safety settings are enforced, because the page is only a page: a read-only connection refuses
// every change and a connection that asks before changing things asks here, in a modal question, before anything is sent.
import * as vscode from 'vscode';
import { allowWrite, guardedLabel } from '../ui/allowWrite.ts';
import { plain } from '../ui/plain.ts';
import { viewerHtml } from '../table/html.ts';
import type { PageThemes } from '../theme/pages.ts';
import type { ConsoleEntry, FromConsole, ToConsole } from '../redis/protocol.ts';
import { runMongoText, type ConsoleState, type RunPolicy } from './consoleRun.ts';
import { diffDocument, toCell, toShell, typeOf } from './format.ts';
import type { MongoManager } from './manager.ts';
import { DEFAULT_PAGE_SIZE } from './profile.ts';
import type { CollInit, DocRow, FromColl, IndexRow, Query, ToColl } from './protocol.ts';
import type { Json } from './shell.ts';
import { parseDocument, parseDocuments, parseOptionalDocument } from './shell.ts';
import { showWarning } from '../ui/messages.ts';

export interface ViewDeps {
  mongo: MongoManager;
  themes: PageThemes;
  extensionUri: vscode.Uri;
  log: vscode.LogOutputChannel;
  state: vscode.Memento;
  /** Something was added or deleted: the tree of this connection is out of date. */
  changed(conn: string): void;
}

const rootOf = (deps: ViewDeps): vscode.Uri => vscode.Uri.joinPath(deps.extensionUri, 'dist', 'webview');

const EMPTY_QUERY: Query = { filter: '', sort: '', projection: '', skip: 0 };

const isObject = (v: unknown): v is { [key: string]: Json } => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A document as the page shows it. */
export function rowOf(doc: Json): DocRow {
  const o = isObject(doc) ? doc : { value: doc };
  const id = (o._id ?? null) as Json;
  return {
    id,
    idText: toShell(id, 0),
    text: toShell(doc, 2),
    fields: Object.entries(o).map(([k, v]) => ({ k, v: toCell(v), t: typeOf(v) })),
  };
}

const sameJson = (a: Json | undefined, b: Json | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);

// ---- a collection ----

export class CollPanel {
  readonly panel: vscode.WebviewPanel;
  private conn: string;
  private db: string;
  coll: string;
  /** Opened by a click on the tree and not changed since: the next click may replace it. */
  preview: boolean;
  private query: Query = { ...EMPTY_QUERY };
  private ready = false;
  private loading = 0;
  private readonly deps: ViewDeps;
  readonly onClosed: () => void;

  constructor(deps: ViewDeps, conn: string, db: string, coll: string, preview: boolean, onClosed: () => void) {
    this.deps = deps;
    this.conn = conn;
    this.db = db;
    this.coll = coll;
    this.preview = preview;
    this.onClosed = onClosed;
    const root = rootOf(deps);
    this.panel = vscode.window.createWebviewPanel('dbx.mongoCollection', this.titleOf(), { viewColumn: vscode.ViewColumn.Active, preserveFocus: preview }, { enableScripts: true, localResourceRoots: [root], retainContextWhenHidden: true });
    deps.themes.bindPanel(this.panel, (themeCss) => viewerHtml(this.panel.webview, root, 'mongo-coll', 'DBX MongoDB collection', themeCss));
    this.panel.webview.onDidReceiveMessage((m: FromColl) => void this.handle(m));
    this.panel.onDidDispose(() => this.onClosed());
  }

  get id(): string {
    return `${this.conn}\u0001${this.db}\u0001${this.coll}`;
  }

  /** Shows another collection in this tab (the preview tab is reused by the clicks that follow). */
  async show(conn: string, db: string, coll: string): Promise<void> {
    this.conn = conn;
    this.db = db;
    this.coll = coll;
    this.query = { ...EMPTY_QUERY };
    this.panel.title = this.titleOf();
    await this.init();
  }

  private titleOf(): string {
    return `${this.db}.${this.coll}`;
  }

  private post(message: ToColl): void {
    void this.panel.webview.postMessage(message);
  }

  private profile() {
    return this.deps.mongo.profile(this.conn);
  }

  private async handle(m: FromColl): Promise<void> {
    try {
      switch (m.type) {
        case 'ready':
          this.ready = true;
          await this.init();
          break;
        case 'query':
          this.query = m.query;
          await this.load();
          break;
        case 'refresh':
          await this.load();
          break;
        case 'save':
          await this.save(m.id, m.original, m.edited);
          break;
        case 'insert':
          await this.insert(m.text, false);
          break;
        case 'duplicate':
          await this.insert(m.text, true);
          break;
        case 'delete':
          await this.remove(m.id, m.idText);
          break;
        case 'copy':
          await vscode.env.clipboard.writeText(m.text);
          void vscode.window.setStatusBarMessage(vscode.l10n.t('$(check) {0} was copied', vscode.l10n.t(m.what)), 2500);
          break;
        case 'indexes':
          await this.indexes();
          break;
        case 'createIndex':
          await this.createIndex(m.keys, m.options);
          break;
        case 'dropIndex':
          await this.dropIndex(m.name);
          break;
        case 'console':
          await vscode.commands.executeCommand('dbx.mongo.openConsole', { kind: 'mongoDb', conn: this.conn, db: this.db, size: 0 });
          break;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.log.warn(`MongoDB ${this.db}.${this.coll}: ${message}`);
      this.post({ type: 'error', message });
    }
  }

  /** Sends what the page needs to start, then the first page. */
  async init(): Promise<void> {
    if (!this.ready) return;
    const profile = this.profile();
    if (!profile) return;
    let isView = false;
    let version = '';
    try {
      const session = await this.deps.mongo.session(this.conn);
      version = session.info.version;
      isView = (await session.listCollections(this.db, false)).find((c) => c.name === this.coll)?.type === 'view';
    } catch (err) {
      this.post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    }
    const init: CollInit = {
      connection: profile.name,
      ...(profile.environment ? { environment: profile.environment } : {}),
      db: this.db,
      coll: this.coll,
      readOnly: profile.readOnly === true,
      isView,
      pageSize: profile.pageSize ?? DEFAULT_PAGE_SIZE,
      version,
    };
    this.post({ type: 'init', init });
    await this.load();
  }

  async load(): Promise<void> {
    if (!this.ready) return;
    const profile = this.profile();
    if (!profile) return;
    const filter = parseDocument(this.query.filter, 'filter');
    if (!filter.ok) return this.post({ type: 'error', message: vscode.l10n.t('Filter: {0}', filter.error) });
    const sort = parseOptionalDocument(this.query.sort, 'sort');
    if (!sort.ok) return this.post({ type: 'error', message: vscode.l10n.t('Sort: {0}', sort.error) });
    const projection = parseOptionalDocument(this.query.projection, 'projection');
    if (!projection.ok) return this.post({ type: 'error', message: vscode.l10n.t('Projection: {0}', projection.error) });
    const token = ++this.loading;
    const query = this.query;
    this.post({ type: 'busy', busy: true });
    try {
      const session = await this.deps.mongo.session(this.conn);
      const started = performance.now();
      const { docs, more } = await session.find(this.db, this.coll, {
        filter: filter.value,
        ...(sort.value ? { sort: sort.value } : {}),
        ...(projection.value ? { projection: projection.value } : {}),
        skip: query.skip,
        limit: profile.pageSize ?? DEFAULT_PAGE_SIZE,
      });
      if (token !== this.loading) return;
      this.post({ type: 'page', docs: docs.map(rowOf), more, query, ms: Math.round(performance.now() - started) });
      // the count can take long on a big collection with a filter: the page does not wait for it
      void session
        .count(this.db, this.coll, filter.value)
        .then((c) => {
          if (token === this.loading) this.post({ type: 'count', count: c.count, estimated: c.estimated, query });
        })
        .catch(() => undefined);
    } catch (err) {
      if (token === this.loading) this.post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      if (token === this.loading) this.post({ type: 'busy', busy: false });
    }
  }

  /** A change was made here: the tab is no longer a preview that the next click replaces. */
  private touched(): void {
    this.preview = false;
  }

  private async save(id: Json, originalText: string, editedText: string): Promise<void> {
    const profile = this.profile();
    if (!profile) return;
    const original = parseDocument(originalText);
    const edited = parseDocument(editedText);
    if (!original.ok || !edited.ok) return this.post({ type: 'error', message: !edited.ok ? edited.error : (original as { error: string }).error });
    if (!sameJson(original.value._id, edited.value._id)) return this.post({ type: 'error', message: vscode.l10n.t('The _id of a document cannot be changed. To give it another _id, duplicate it and delete this one.') });
    const changes = diffDocument(original.value, edited.value);
    const count = Object.keys(changes.set).length + changes.unset.length;
    if (count === 0) return this.post({ type: 'notice', message: 'Nothing was changed.' });
    const names = [...Object.keys(changes.set), ...changes.unset.map((k) => `${k} (removed)`)];
    if (!(await allowWrite(profile, 'Change a document', `${this.db}.${this.coll} · _id ${toShell(id, 0)}\n${names.join(', ')}`))) return;
    const session = await this.deps.mongo.session(this.conn);
    if (!(await session.update(this.db, this.coll, id, changes.set, changes.unset))) return this.post({ type: 'error', message: vscode.l10n.t('The document is not there any more.') });
    this.touched();
    this.post({ type: 'saved', id });
    this.post({ type: 'notice', message: vscode.l10n.t('Saved: {0}', names.join(', ')) });
    await this.load();
  }

  private async insert(text: string, duplicate: boolean): Promise<void> {
    const profile = this.profile();
    if (!profile) return;
    const parsed = parseDocuments(text);
    if (!parsed.ok) return this.post({ type: 'error', message: parsed.error });
    const docs = parsed.value.map((d) => {
      if (!duplicate) return d;
      const { _id: _dropped, ...rest } = d;
      return rest;
    });
    if (!(await allowWrite(profile, docs.length === 1 ? (duplicate ? 'Duplicate a document' : 'Insert a document') : `Insert ${docs.length} documents`, `${this.db}.${this.coll}`))) return;
    const session = await this.deps.mongo.session(this.conn);
    for (const d of docs) await session.insert(this.db, this.coll, d);
    this.touched();
    this.post({ type: 'saved', id: null });
    this.post({ type: 'notice', message: docs.length === 1 ? vscode.l10n.t('The document was inserted.') : vscode.l10n.t('{0} documents were inserted.', docs.length) });
    this.deps.changed(this.conn);
    await this.load();
  }

  private async remove(id: Json, idText: string): Promise<void> {
    const profile = this.profile();
    if (!profile) return;
    if (!(await allowWrite(profile, 'Delete a document', `${this.db}.${this.coll} · _id ${idText}\nIt cannot be undone.`, true))) return;
    const session = await this.deps.mongo.session(this.conn);
    if (!(await session.remove(this.db, this.coll, id))) this.post({ type: 'error', message: vscode.l10n.t('The document is not there any more.') });
    this.touched();
    this.deps.changed(this.conn);
    await this.load();
  }

  private async indexes(): Promise<void> {
    const session = await this.deps.mongo.session(this.conn);
    const list = await session.indexes(this.db, this.coll).catch(() => []);
    const rows: IndexRow[] = list.map((i) => ({ name: i.name, keys: toShell(i.key, 0), unique: i.unique, sparse: i.sparse, ...(i.ttl !== undefined ? { ttl: i.ttl } : {}), partial: i.partial }));
    this.post({ type: 'indexes', indexes: rows });
  }

  private async createIndex(keysText: string, optionsText: string): Promise<void> {
    const profile = this.profile();
    if (!profile) return;
    const keys = parseDocument(keysText, 'keys');
    if (!keys.ok) return this.post({ type: 'error', message: vscode.l10n.t('Keys: {0}', keys.error) });
    if (Object.keys(keys.value).length === 0) return this.post({ type: 'error', message: vscode.l10n.t('An index needs at least one key, like { field: 1 }.') });
    const options = parseOptionalDocument(optionsText, 'options');
    if (!options.ok) return this.post({ type: 'error', message: vscode.l10n.t('Options: {0}', options.error) });
    if (!(await allowWrite(profile, vscode.l10n.t('Create an index'), `${this.db}.${this.coll} · ${toShell(keys.value, 0)}`))) return;
    const session = await this.deps.mongo.session(this.conn);
    const name = await session.createIndex(this.db, this.coll, keys.value, options.value);
    this.post({ type: 'notice', message: vscode.l10n.t('Index {0} was created.', name) });
    await this.indexes();
  }

  private async dropIndex(name: string): Promise<void> {
    const profile = this.profile();
    if (!profile) return;
    if (name === '_id_') return this.post({ type: 'error', message: vscode.l10n.t('The index on _id cannot be dropped.') });
    if (!(await allowWrite(profile, vscode.l10n.t('Drop the index {0}', name), `${this.db}.${this.coll}`, true))) return;
    const session = await this.deps.mongo.session(this.conn);
    await session.dropIndex(this.db, this.coll, name);
    this.post({ type: 'notice', message: vscode.l10n.t('Index {0} was dropped.', name) });
    await this.indexes();
  }
}

// ---- a console ----

const HISTORY_KEY = 'dbx.mongo.history';
const HISTORY_MAX = 200;

export class ConsolePanel {
  readonly panel: vscode.WebviewPanel;
  private readonly conn: string;
  private readonly state: ConsoleState;
  private readonly deps: ViewDeps;
  private cancelled = false;
  private running = false;
  private version = '';
  readonly onClosed: () => void;

  constructor(deps: ViewDeps, conn: string, db: string, onClosed: () => void) {
    this.deps = deps;
    this.conn = conn;
    this.state = { db };
    this.onClosed = onClosed;
    const name = deps.mongo.profile(conn)?.name ?? conn;
    const root = rootOf(deps);
    this.panel = vscode.window.createWebviewPanel('dbx.mongoConsole', `MongoDB: ${name}`, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [root], retainContextWhenHidden: true });
    // the page is the Redis console's: it types, shows and keeps the history, and this host decides what may run
    deps.themes.bindPanel(this.panel, (themeCss) => viewerHtml(this.panel.webview, root, 'redis-console', 'DBX MongoDB console', themeCss));
    this.panel.webview.onDidReceiveMessage((m: FromConsole) => void this.handle(m));
    this.panel.onDidDispose(() => this.onClosed());
  }

  /** The database the console works in now. */
  get db(): string {
    return this.state.db;
  }

  private post(message: ToConsole): void {
    void this.panel.webview.postMessage(message);
  }

  private history(): string[] {
    return this.deps.state.get<string[]>(HISTORY_KEY, []);
  }

  private label(): string {
    return `MongoDB ${this.version} · ${this.state.db || vscode.l10n.t('(no database: use <name>)')}`.replace('MongoDB  ·', 'MongoDB ·');
  }

  private async handle(m: FromConsole): Promise<void> {
    switch (m.type) {
      case 'ready': {
        const profile = this.deps.mongo.profile(this.conn);
        if (!profile) return;
        const base = { connection: profile.name, ...(profile.environment ? { environment: profile.environment } : {}), db: 0, readOnly: profile.readOnly === true, history: this.history(), placeholder: vscode.l10n.t('db.users.find({ age: { $gt: 30 } }).sort({ name: 1 }) · use shop · show collections   (Enter runs, Shift+Enter adds a line, Up and Down walk the history)') };
        try {
          const session = await this.deps.mongo.session(this.conn);
          this.version = session.info.version;
          this.post({ type: 'init', init: { ...base, version: this.version, label: this.label() } });
        } catch (err) {
          this.post({ type: 'init', init: { ...base, version: '', label: vscode.l10n.t('not connected') } });
          this.post({ type: 'result', entry: { id: 0, command: 'connect', text: vscode.l10n.t('Error: {0}', err instanceof Error ? err.message : String(err)), ok: false, ms: 0 } });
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
    const profile = this.deps.mongo.profile(this.conn);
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
        const title = kind === 'dangerous' ? vscode.l10n.t('Run a dangerous command on {0}?', guardedLabel(profile)) : vscode.l10n.t('Change data on {0}?', guardedLabel(profile));
        return (await showWarning(plain(title), { modal: true, detail: plain(what) }, 'Run')) !== undefined;
      },
    };
    let changed = false;
    const before = this.state.db;
    try {
      const session = await this.deps.mongo.session(this.conn);
      await runMongoText(
        session,
        this.state,
        text,
        policy,
        (entry: ConsoleEntry) => this.post({ type: 'result', entry }),
        () => (changed = true),
      );
    } catch (err) {
      this.post({ type: 'result', entry: { id: -1, command: text, text: vscode.l10n.t('Error: {0}', err instanceof Error ? err.message : String(err)), ok: false, ms: 0 } });
    } finally {
      this.running = false;
      this.post({ type: 'busy', busy: false });
      if (this.state.db !== before) this.post({ type: 'label', label: this.label() });
      if (changed) this.deps.changed(this.conn);
    }
  }
}
