// What the explorer shows for a MongoDB connection: its databases, and in each its collections and views. A database's list is read once and kept until it is
// refreshed; the counts next to the collections are the server's estimates.
import * as vscode from 'vscode';
import type { ConnectionStore } from '../core/connectionStore.ts';
import { formatCount, nodeId, type MongoNode, type Node } from '../explorer/model.ts';
import { formatBytes } from '../redis/format.ts';
import type { MongoManager } from './manager.ts';
import { describeMongo } from './profile.ts';
import type { CollectionInfo } from './session.ts';

export const VIEW_ID = 'dbx.connections';

export class MongoTree {
  private readonly store: ConnectionStore;
  private readonly mongo: MongoManager;
  private readonly collections = new Map<string, Promise<CollectionInfo[]>>();
  /** Connections that were closed on purpose: expanding the tree does not open them again behind the user's back. */
  private readonly idle = new Set<string>();
  readonly nodes = new Map<string, Node>();

  constructor(store: ConnectionStore, mongo: MongoManager) {
    this.store = store;
    this.mongo = mongo;
  }

  markIdle(conn: string): void {
    this.idle.add(conn);
  }

  clearIdle(conn: string): void {
    this.idle.delete(conn);
  }

  roots(): Node[] {
    return this.store.listMongo().map((p): Node => {
      const node: Node = { kind: 'mongoConn', conn: p.id };
      this.nodes.set(p.id, node);
      return node;
    });
  }

  /** Forgets what was read, so the next expansion asks the server again. */
  invalidate(node?: MongoNode): void {
    if (!node) {
      this.collections.clear();
      for (const p of this.store.listMongo()) this.mongo.reset(p.id);
      return;
    }
    const own = `${node.conn}\u0001`;
    for (const key of [...this.collections.keys()]) if (node.kind === 'mongoConn' ? key.startsWith(own) : key === `${own}${node.db}`) this.collections.delete(key);
    if (node.kind === 'mongoConn') this.mongo.reset(node.conn);
  }

  async children(node: MongoNode): Promise<Node[]> {
    switch (node.kind) {
      case 'mongoConn':
        return this.databases(node);
      case 'mongoDb':
        return this.level(node.conn, node.db);
      default:
        return [];
    }
  }

  fill(node: MongoNode, item: vscode.TreeItem): void {
    switch (node.kind) {
      case 'mongoConn': {
        const profile = this.store.getMongo(node.conn);
        const state = this.mongo.state(node.conn);
        item.label = profile?.name ?? node.conn;
        item.contextValue = `mongo.connection.${state.kind}`;
        item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
        if (profile) {
          item.description = state.kind === 'connecting' ? vscode.l10n.t('connecting…') : [profile.environment, `MongoDB · ${profile.srv ? profile.host : profile.host.includes(',') ? vscode.l10n.t('{0} hosts', profile.host.split(',').length) : `${profile.host}:${profile.port}`}`].filter(Boolean).join(' · ');
          item.tooltip = [
            `MongoDB · ${describeMongo(profile)}`,
            ...(profile.ssh ? [vscode.l10n.t('Through SSH: {0}', `${profile.ssh.user}@${profile.ssh.host}:${profile.ssh.port}`)] : []),
            ...(profile.readOnly ? [vscode.l10n.t('Read only: nothing can be changed')] : profile.confirmWrites ? [vscode.l10n.t('Asks before changing anything')] : []),
            state.kind === 'connected' ? vscode.l10n.t('Connected · MongoDB {0} · {1}', state.serverVersion, state.topology) : state.kind === 'error' ? vscode.l10n.t('Error: {0}', state.message) : vscode.l10n.t('Not connected'),
          ].join('\n');
        }
        item.iconPath =
          state.kind === 'connecting'
            ? new vscode.ThemeIcon('sync~spin')
            : state.kind === 'error'
              ? new vscode.ThemeIcon('error', new vscode.ThemeColor('errorForeground'))
              : new vscode.ThemeIcon(state.kind === 'connected' ? 'server' : 'debug-disconnect', profile?.color ? new vscode.ThemeColor(`charts.${profile.color}`) : state.kind === 'connected' ? new vscode.ThemeColor('charts.green') : undefined);
        break;
      }
      case 'mongoDb':
        item.label = node.db;
        item.description = node.size > 0 ? formatBytes(node.size) : vscode.l10n.t('empty');
        item.tooltip = vscode.l10n.t('Database {0}', node.db) + (node.size > 0 ? ` · ${vscode.l10n.t('{0} on disk', formatBytes(node.size))}` : '');
        item.iconPath = new vscode.ThemeIcon('database');
        item.contextValue = 'mongo.db';
        item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
        break;
      case 'mongoColl':
        item.label = node.coll;
        item.description = node.type === 'view' ? vscode.l10n.t('view') : [node.type === 'timeseries' ? vscode.l10n.t('time series') : undefined, node.count === undefined ? undefined : `${formatCount(node.count)}`].filter(Boolean).join(' · ');
        item.tooltip = `${node.db}.${node.coll}\n${node.type === 'view' ? vscode.l10n.t('View') : node.type === 'timeseries' ? vscode.l10n.t('Time series collection') : vscode.l10n.t('Collection')}${node.count === undefined ? '' : ` · ${vscode.l10n.t('about {0} {1}', formatCount(node.count), vscode.l10n.t(node.count === 1 ? 'document' : 'documents'))}`}`;
        item.iconPath = new vscode.ThemeIcon(node.type === 'view' ? 'eye' : node.type === 'timeseries' ? 'watch' : 'list-flat');
        item.contextValue = node.type === 'view' ? 'mongo.view' : 'mongo.coll';
        item.command = { command: 'dbx.mongo.openCollection', title: vscode.l10n.t('Open Collection'), arguments: [node, { preview: true }] };
        break;
    }
    item.id = nodeId(node);
  }

  private async databases(node: Extract<MongoNode, { kind: 'mongoConn' }>): Promise<Node[]> {
    const state = this.mongo.state(node.conn);
    // A failure or a deliberate disconnect stays that way until the user acts: every state change redraws this node,
    // and retrying here would turn one wrong password into an endless stream of failed logins.
    if (state.kind === 'error') return [{ kind: 'message', id: `${node.conn}/error`, text: state.message, severity: 'error', conn: node.conn }];
    if (state.kind === 'disconnected' && this.idle.has(node.conn)) return [{ kind: 'message', id: `${node.conn}/idle`, text: vscode.l10n.t('Disconnected. Use Connect to open it again.'), severity: 'info', conn: node.conn }];
    const session = await vscode.window.withProgress({ location: { viewId: VIEW_ID } }, () => this.mongo.session(node.conn));
    const own = this.store.getMongo(node.conn)?.database ?? '';
    let list: { name: string; sizeOnDisk: number }[];
    try {
      list = await session.listDatabases();
    } catch (err) {
      // a user that may work in one database only cannot list them all: the database of the connection is what there is
      if (own === '') throw err;
      list = [];
    }
    if (own !== '' && !list.some((d) => d.name === own)) list.push({ name: own, sizeOnDisk: 0 });
    return list.sort((a, b) => a.name.localeCompare(b.name)).map((d): Node => ({ kind: 'mongoDb', conn: node.conn, db: d.name, size: d.sizeOnDisk }));
  }

  private read(conn: string, db: string): Promise<CollectionInfo[]> {
    const id = `${conn}\u0001${db}`;
    let pending = this.collections.get(id);
    if (!pending) {
      pending = this.mongo.session(conn).then((s) => s.listCollections(db));
      // a failed read is not kept: the next expansion tries again
      pending.catch(() => this.collections.delete(id));
      this.collections.set(id, pending);
    }
    return pending;
  }

  /** The collections of a database, for the commands that pick one. */
  async collectionsOf(conn: string, db: string): Promise<CollectionInfo[]> {
    return this.read(conn, db);
  }

  private async level(conn: string, db: string): Promise<Node[]> {
    const list = await vscode.window.withProgress({ location: { viewId: VIEW_ID } }, () => this.read(conn, db));
    if (list.length === 0) return [{ kind: 'message', id: `${conn}/${db}/empty`, text: vscode.l10n.t('No collections'), severity: 'info', conn }];
    return list.map((c): Node => ({ kind: 'mongoColl', conn, db, coll: c.name, type: c.type, count: c.count }));
  }
}
