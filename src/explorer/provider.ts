import { tr } from '../shared/translate.ts';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import type { MetadataStore } from '../core/metadataStore.ts';
import type { PinStore } from '../core/pinStore.ts';
import { childGroups, countWithin, groupName } from '../core/groups.ts';
import { ENGINE_LABEL, describeConnection, fileName } from '../core/profiles.ts';
import { engineIcon } from '../core/engineIcons.ts';
import type { IconName, ThemeService } from '../theme/service.ts';
import type { MongoManager } from '../mongo/manager.ts';
import type { MongoTree } from '../mongo/tree.ts';
import type { RedisManager } from '../redis/manager.ts';
import type { RedisTree } from '../redis/tree.ts';
import type { ObjectInfo } from '../worker/protocol.ts';
import {
  describeColumn,
  folderOf,
  isMongoNode,
  isRedisNode,
  formatCount,
  formatRows,
  naturalCompare,
  nodeId,
  pinnedNodes,
  splitObjects,
  splitRoutines,
  type ConnectionNode,
  type FolderKind,
  type FolderNode,
  type GroupNode,
  type Node,
  type ObjectNode,
  type PinnedNode,
  type SchemaNode,
} from './model.ts';

export const VIEW_ID = 'dbx.connections';

// The editor's own icons: what the tree shows unless a DBX color theme is on, which draws the same icons in its colors.
const ICON: Record<IconName, vscode.ThemeIcon> = {
  connection: new vscode.ThemeIcon('database'),
  connected: new vscode.ThemeIcon('database', new vscode.ThemeColor('charts.green')),
  failed: new vscode.ThemeIcon('error', new vscode.ThemeColor('errorForeground')),
  schema: new vscode.ThemeIcon('symbol-namespace'),
  folder: new vscode.ThemeIcon('folder'),
  table: new vscode.ThemeIcon('table'),
  foreign: new vscode.ThemeIcon('link'),
  view: new vscode.ThemeIcon('eye'),
  column: new vscode.ThemeIcon('symbol-field'),
  key: new vscode.ThemeIcon('key'),
  info: new vscode.ThemeIcon('info'),
  routine: new vscode.ThemeIcon('symbol-function'),
  procedure: new vscode.ThemeIcon('symbol-method'),
  aggregate: new vscode.ThemeIcon('symbol-operator'),
  trigger: new vscode.ThemeIcon('zap'),
  pinned: new vscode.ThemeIcon('pinned'),
};
const CONNECTING = new vscode.ThemeIcon('sync~spin');
const MISSING = new vscode.ThemeIcon('warning', new vscode.ThemeColor('editorWarning.foreground'));

const FOLDER_LABEL: Record<FolderKind, string> = { tables: 'Tables', views: 'Views', functions: 'Functions', procedures: 'Procedures', triggers: 'Triggers' };

/** Signatures are long and the tree is narrow. */
const abbreviate = (text: string, max = 48): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export class ExplorerProvider implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly store: ConnectionStore;
  private readonly manager: ConnectionManager;
  private readonly metadata: MetadataStore;
  private readonly pins: PinStore;
  private readonly themes: ThemeService;
  private readonly redis: RedisTree;
  private readonly mongo: MongoTree;
  private readonly connectionNodes = new Map<string, Node>();
  // Connections the user closed on purpose: expanding or refreshing the tree must not quietly open them again.
  private readonly idle = new Set<string>();
  private readonly listeners: vscode.Disposable[];

  constructor(store: ConnectionStore, manager: ConnectionManager, metadata: MetadataStore, pins: PinStore, themes: ThemeService, redis: RedisTree, redisManager: RedisManager, mongo: MongoTree, mongoManager: MongoManager) {
    this.store = store;
    this.manager = manager;
    this.metadata = metadata;
    this.pins = pins;
    this.themes = themes;
    this.redis = redis;
    this.mongo = mongo;
    this.listeners = [
      store.onDidChange(() => this.refresh()),
      pins.onDidChange(() => this.refresh()),
      // The icons are drawn in the theme's colors, so a new theme needs the tree drawn again.
      themes.onDidChange(() => this.refresh()),
      // The engine logos are filled for the light or dark editor theme, so flipping it redraws the tree.
      vscode.window.onDidChangeActiveColorTheme(() => this.refresh()),
      // A state change only repaints that connection's row, so expanded lists elsewhere are not rebuilt.
      manager.onDidChangeState((conn) => this.changed.fire(this.connectionNodes.get(conn))),
      redisManager.onDidChangeState((conn) => this.changed.fire(this.redis.nodes.get(conn))),
      mongoManager.onDidChangeState((conn) => this.changed.fire(this.mongo.nodes.get(conn))),
    ];
  }

  /** Redraws the tree; what is still cached is not queried again. */
  refresh(): void {
    this.changed.fire(undefined);
  }

  /** Redraws one connection and what is under it (the other connections keep what they show, and what is open there). */
  refreshConnection(conn: string): void {
    this.changed.fire(this.connectionNodes.get(conn));
  }

  markIdle(conn: string): void {
    this.idle.add(conn);
    this.redis.markIdle(conn);
    this.mongo.markIdle(conn);
  }

  clearIdle(conn: string): void {
    this.idle.delete(conn);
    this.redis.clearIdle(conn);
    this.mongo.clearIdle(conn);
  }

  /** Drops cached data and redraws; a connection that failed gets one fresh attempt the next time it is expanded. */
  invalidate(node?: Node): void {
    if (isRedisNode(node)) {
      this.redis.invalidate(node);
      if (node.kind === 'redisKey') this.refresh();
      else this.changed.fire(node);
      return;
    }
    if (isMongoNode(node)) {
      this.mongo.invalidate(node);
      this.changed.fire(node.kind === 'mongoColl' ? undefined : node);
      return;
    }
    const conns = node ? ('conn' in node && node.conn ? [node.conn] : []) : this.store.list().map((p) => p.id);
    for (const conn of conns) {
      this.manager.reset(conn);
      if (this.store.getRedis(conn)) this.redis.invalidate({ kind: 'redisConn', conn });
      if (this.store.getMongo(conn)) this.mongo.invalidate({ kind: 'mongoConn', conn });
    }
    if (!node) {
      this.redis.invalidate();
      this.mongo.invalidate();
      for (const profile of this.store.list()) this.metadata.invalidate(profile.id);
    } else if (node.kind === 'message') {
      if (node.conn) this.metadata.invalidate(node.conn);
    } else if (node.kind === 'pinned' || node.kind === 'missing') {
      // the section keeps nothing of its own: the lists it reads are the schemas'
      if (node.kind === 'missing') this.metadata.invalidate(node.conn, node.schema);
    } else if (node.kind === 'connection') {
      this.metadata.invalidate(node.conn);
    } else if (node.kind === 'schema' || node.kind === 'folder' || node.kind === 'routine' || node.kind === 'trigger') {
      this.metadata.invalidate(node.conn, node.schema);
    } else if (node.kind === 'object') {
      this.metadata.invalidate(node.conn, node.schema, node.name);
    } else if (node.kind === 'column') {
      this.metadata.invalidate(node.conn, node.schema, node.object);
    }
    // What was asked about is redrawn, not the whole tree. A list is read by more than one node (the tables and the views of a
    // schema are one list), and a leaf cannot redraw its parent, so those go the whole way.
    if (node && (node.kind === 'connection' || node.kind === 'schema' || node.kind === 'object' || node.kind === 'pinned')) this.changed.fire(node);
    else this.refresh();
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) return this.roots();
    if (node.kind === 'group') return this.groupChildren(node);
    try {
      if (isRedisNode(node)) return await this.redis.children(node);
      if (isMongoNode(node)) return await this.mongo.children(node);
      switch (node.kind) {
        case 'connection':
          return await this.schemas(node);
        case 'schema':
          return await this.folders(node);
        case 'folder':
          return await this.objects(node);
        case 'object':
          return await this.columns(node);
        case 'pinned':
          return await this.pinned(node);
        default:
          return [];
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'CancelledError') return [];
      const text = err instanceof Error ? err.message : String(err);
      return [{ kind: 'message', id: `${nodeId(node)}/error`, text, severity: 'error', conn: node.kind === 'message' ? undefined : node.conn }];
    }
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const item = new vscode.TreeItem('', vscode.TreeItemCollapsibleState.None);
    item.id = nodeId(node);
    if (isRedisNode(node)) {
      this.redis.fill(node, item);
      return item;
    }
    if (isMongoNode(node)) {
      this.mongo.fill(node, item);
      return item;
    }
    switch (node.kind) {
      case 'group': {
        const inside = countWithin(
          this.store.entries().map((e) => e.group),
          node.path,
        );
        item.label = groupName(node.path);
        item.description = String(inside);
        item.tooltip = tr('{0} · {1} {2}', node.path, inside, tr(inside === 1 ? 'connection' : 'connections'));
        item.iconPath = this.icon('folder');
        item.contextValue = 'group';
        item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
        break;
      }
      case 'connection': {
        const profile = this.store.get(node.conn);
        const state = this.manager.state(node.conn);
        item.label = profile?.name ?? node.conn;
        item.contextValue = `connection.${state.kind}`;
        item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
        if (profile) {
          // a SQLite connection is a file: its name says more than the whole path
          const shown = profile.engine === 'sqlite' ? fileName(profile.database) : profile.database;
          item.description = state.kind === 'connecting' ? tr('connecting…') : [profile.environment, `${ENGINE_LABEL[profile.engine]} · ${shown}`].filter(Boolean).join(' · ');
          item.tooltip = [
            `${ENGINE_LABEL[profile.engine]} · ${describeConnection(profile)}`,
            ...(profile.ssh ? [tr('Through SSH: {0}', `${profile.ssh.user}@${profile.ssh.host}:${profile.ssh.port}`)] : []),
            ...(profile.environment ? [tr('Environment: {0}', profile.environment) + (profile.confirmWrites ? ` ${tr('(asks before changing anything)')}` : '')] : profile.confirmWrites ? [tr('Asks before changing anything')] : []),
            state.kind === 'connected' ? tr('Connected · {0}', state.serverVersion) : state.kind === 'error' ? tr('Error: {0}', state.message) : tr('Not connected'),
          ].join('\n');
        }
        // The engine's own logo, filled with the profile's colour when it has one (a production server should not look like a test one);
        // connecting and failing keep the editor's spinner and error, which say more at a glance than any logo.
        item.iconPath =
          state.kind === 'connecting'
            ? CONNECTING
            : state.kind === 'error'
              ? this.icon('failed')
              : profile
                ? engineIcon(profile.engine, state.kind === 'connected' ? 'connected' : 'disconnected', profile.color)
                : this.icon('connection');
        break;
      }
      case 'pinned':
        item.label = tr('Pinned');
        item.description = formatCount(node.count);
        item.tooltip = tr('{0} pinned {1}', node.count, tr(node.count === 1 ? 'table or view' : 'tables and views'));
        item.iconPath = this.icon('pinned');
        item.contextValue = 'pinned';
        item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
        break;
      case 'missing':
        item.label = node.name;
        item.description = tr('{0} · not found', node.schema);
        item.tooltip = tr('{0}.{1} is not in the database any more (dropped or renamed). Unpin it, or refresh if it was just created.', node.schema, node.name);
        item.iconPath = MISSING;
        item.contextValue = 'missing';
        break;
      case 'schema':
        item.label = node.schema;
        item.iconPath = this.icon('schema');
        item.contextValue = 'schema';
        item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
        break;
      case 'routine': {
        const { routine } = node;
        const signature = `${node.schema}.${routine.name}(${routine.args})`;
        item.label = routine.name;
        // overloads have the same name: what tells them apart is the parameters
        item.description = routine.kind === 'procedure' || routine.returns === '' ? `(${abbreviate(routine.args)})` : `(${abbreviate(routine.args)}) → ${abbreviate(routine.returns)}`;
        item.tooltip = `${signature}${routine.returns ? ` → ${routine.returns}` : ''} · ${routine.trigger ? tr('trigger function') : routine.kind}`;
        item.iconPath = this.icon(routine.kind === 'procedure' ? 'procedure' : routine.kind === 'aggregate' ? 'aggregate' : 'routine');
        item.contextValue = routine.kind === 'procedure' ? 'procedure' : routine.kind === 'aggregate' ? 'aggregate' : 'function';
        break;
      }
      case 'trigger':
        item.label = node.trigger.name;
        item.description = `${node.trigger.table} · ${node.trigger.summary.toLowerCase()}${node.trigger.enabled ? '' : ' · ' + tr('disabled')}`;
        item.tooltip = `${node.schema}.${node.trigger.table}: ${node.trigger.name} · ${node.trigger.summary}${node.trigger.enabled ? '' : ` (${tr('disabled')})`}`;
        item.iconPath = this.icon('trigger');
        item.contextValue = 'trigger';
        break;
      case 'folder':
        item.label = tr(FOLDER_LABEL[node.folder]);
        item.description = formatCount(node.count);
        item.iconPath = this.icon('folder');
        item.contextValue = 'folder';
        item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
        break;
      case 'object': {
        const rows = formatRows(node.estimatedRows);
        item.label = node.name;
        // The Pinned section mixes schemas, so each pin says where it is from.
        item.description = node.pinned ? [node.schema, rows].filter(Boolean).join(' · ') : rows;
        item.tooltip = `${node.schema}.${node.name} · ${node.objectKind}${rows ? ` · ${rows}` : ''}${node.pinned ? ` · ${tr('pinned')}` : ''}`;
        item.iconPath = this.icon(node.objectKind === 'foreign' ? 'foreign' : folderOf(node.objectKind) === 'views' ? 'view' : 'table');
        // `.pinned` tells the menus which of Pin and Unpin to offer; every other command treats it as the table or view it is.
        item.contextValue = `${folderOf(node.objectKind) === 'views' ? 'view' : 'table'}${node.pinned ? '.pinned' : ''}`;
        item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
        // A click opens the data in a preview tab (the next click replaces it); the twistie still expands the columns.
        item.command = { command: 'dbx.table.open', title: tr('Open Table Data'), arguments: [node, { preview: true }] };
        break;
      }
      case 'column':
        item.label = node.column.name;
        item.description = describeColumn(node.column);
        item.tooltip = `${node.column.name} ${node.column.type}${node.column.nullable ? '' : ' NOT NULL'}${node.column.isKey ? ` · ${tr('primary key')}` : ''}`;
        item.iconPath = this.icon(node.column.isKey ? 'key' : 'column');
        item.contextValue = 'column';
        break;
      case 'message':
        item.label = node.text;
        item.tooltip = node.severity === 'error' && node.conn ? node.text + '\n\n' + tr('Click for options.') : node.text;
        item.iconPath = this.icon(node.severity === 'error' ? 'failed' : 'info');
        item.contextValue = `message.${node.severity}`;
        // A failure is not a dead end: a click offers the way out (try again, enter the password again, edit the connection, open the log).
        if (node.severity === 'error' && node.conn) item.command = { command: 'dbx.connection.resolveError', title: tr('Resolve'), arguments: [node] };
        break;
    }
    return item;
  }

  dispose(): void {
    for (const listener of this.listeners) listener.dispose();
    this.changed.dispose();
  }

  private icon(name: IconName): vscode.Uri | vscode.ThemeIcon {
    return this.themes.icon(name) ?? ICON[name];
  }

  /** The connections as the last redraw of the root listed them: the folders' contents are made from the same nodes (a redraw of one row finds it by the object). */
  private listed: { node: Node; group: string | undefined }[] | undefined;

  /** Every connection of every kind, in the order of their names, whichever folder it is in. */
  private connections(): { node: Node; group: string | undefined }[] {
    return (this.listed ??= this.collect());
  }

  private collect(): { node: Node; group: string | undefined }[] {
    const sql = this.store.list().map((p): ConnectionNode => {
      const node: ConnectionNode = { kind: 'connection', conn: p.id };
      this.connectionNodes.set(p.id, node);
      return node;
    });
    const info = new Map(this.store.entries().map((e) => [e.id, e]));
    return [...sql, ...this.redis.roots(), ...this.mongo.roots()]
      .map((node) => {
        const entry = 'conn' in node && node.conn !== undefined ? info.get(node.conn) : undefined;
        return { node, group: entry?.group, name: entry?.name ?? '' };
      })
      .sort((a, b) => naturalCompare(a.name, b.name))
      .map(({ node, group }) => ({ node, group }));
  }

  private roots(): Node[] {
    this.connectionNodes.clear();
    this.listed = undefined;
    const all = this.connections();
    // the folders first, then what is not in one; every kind of server shares the list, in the order of the names
    const folders = childGroups(
      all.map((c) => c.group),
      undefined,
    )
      .sort(naturalCompare)
      .map((path): GroupNode => ({ kind: 'group', path }));
    return [...folders, ...all.filter((c) => c.group === undefined).map((c) => c.node)];
  }

  /** What is in a folder: the folders inside it, then its connections. */
  private groupChildren(node: GroupNode): Node[] {
    const all = this.connections();
    const folders = childGroups(
      all.map((c) => c.group),
      node.path,
    )
      .sort(naturalCompare)
      .map((path): GroupNode => ({ kind: 'group', path }));
    return [...folders, ...all.filter((c) => c.group === node.path).map((c) => c.node)];
  }

  private async schemas(node: ConnectionNode): Promise<Node[]> {
    const state = this.manager.state(node.conn);
    // A failed or deliberately closed connection stays that way until the user acts: every state change redraws this
    // node, and retrying here would turn one wrong password into an endless stream of failed logins.
    if (state.kind === 'error') return [{ kind: 'message', id: `${node.conn}/error`, text: state.message, severity: 'error', conn: node.conn }];
    if (state.kind === 'disconnected' && this.idle.has(node.conn)) {
      return [{ kind: 'message', id: `${node.conn}/idle`, text: tr('Disconnected. Use Connect to open it again.'), severity: 'info', conn: node.conn }];
    }
    // Connecting is the slow part, so the progress bar goes on the view while it happens.
    if (state.kind !== 'connected') {
      await vscode.window.withProgress({ location: { viewId: VIEW_ID } }, () => this.manager.connect(node.conn));
    }
    const schemas = await this.metadata.schemas(node.conn);
    if (schemas.length === 0) return [{ kind: 'message', id: `${node.conn}/empty`, text: tr('No schemas'), severity: 'info' }];
    const out: Node[] = schemas.map((s): SchemaNode => ({ kind: 'schema', conn: node.conn, schema: s.name })).sort((a, b) => naturalCompare(a.schema, b.schema));
    // The pins are a section of their own below every schema, so what the person keeps coming back to is not lost in a long list.
    const database = this.store.get(node.conn)?.database;
    const pinned = database === undefined ? 0 : this.pins.list(node.conn, database).length;
    if (pinned > 0) out.push({ kind: 'pinned', conn: node.conn, count: pinned });
    return out;
  }

  private async pinned(node: PinnedNode): Promise<Node[]> {
    const database = this.store.get(node.conn)?.database;
    if (database === undefined) return [];
    const pins = this.pins.list(node.conn, database);
    // One list per schema that has pins, from the same cache the schemas use; a list that cannot be read is an error, not a pile of missing pins.
    const schemas = [...new Set(pins.map((pin) => pin.schema))];
    const lists = await Promise.all(schemas.map(async (schema): Promise<[string, readonly ObjectInfo[]]> => [schema, await this.metadata.objects(node.conn, schema)]));
    return pinnedNodes(node.conn, pins, new Map(lists));
  }

  private async folders(node: SchemaNode): Promise<Node[]> {
    // The tables are what a schema is opened for: a list of routines or triggers that cannot be read (no permission to see
    // them) must not take the tables away, so those two fall back to nothing.
    const [objects, routines, triggers] = await Promise.all([
      this.metadata.objects(node.conn, node.schema),
      this.metadata.routines(node.conn, node.schema).catch(() => []),
      this.metadata.triggers(node.conn, node.schema).catch(() => []),
    ]);
    const groups = splitObjects(objects);
    const split = splitRoutines(routines);
    const counts: [FolderKind, number][] = [['tables', groups.tables.length], ['views', groups.views.length], ['functions', split.functions.length], ['procedures', split.procedures.length], ['triggers', triggers.length]];
    const out: Node[] = counts.filter(([, count]) => count > 0).map(([folder, count]): Node => ({ kind: 'folder', conn: node.conn, schema: node.schema, folder, count }));
    return out.length > 0 ? out : [{ kind: 'message', id: `${nodeId(node)}/empty`, text: tr('No tables or views'), severity: 'info' }];
  }

  private async objects(node: FolderNode): Promise<Node[]> {
    if (node.folder === 'functions' || node.folder === 'procedures') {
      const split = splitRoutines(await this.metadata.routines(node.conn, node.schema));
      return split[node.folder].map((routine): Node => ({ kind: 'routine', conn: node.conn, schema: node.schema, routine }));
    }
    if (node.folder === 'triggers') {
      return (await this.metadata.triggers(node.conn, node.schema)).map((trigger): Node => ({ kind: 'trigger', conn: node.conn, schema: node.schema, trigger }));
    }
    const groups = splitObjects(await this.metadata.objects(node.conn, node.schema));
    return groups[node.folder].map((o): Node => ({ kind: 'object', conn: node.conn, schema: node.schema, name: o.name, objectKind: o.kind, estimatedRows: o.estimatedRows }));
  }

  private async columns(node: ObjectNode): Promise<Node[]> {
    const columns = await this.metadata.columns(node.conn, node.schema, node.name);
    return columns.map((column): Node => ({ kind: 'column', conn: node.conn, schema: node.schema, object: node.name, column, ...(node.pinned ? { pinned: true as const } : {}) }));
  }
}
