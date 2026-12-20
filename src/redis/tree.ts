// What the explorer shows for a Redis connection: its databases, and in each the keys drawn as folders by their delimiter. The keys of a database are read once
// with SCAN (as many as the connection's scan limit says) and kept until it is refreshed: opening a folder is then a matter of cutting that list, not a trip to
// the server. Only the keys that are shown at a level are asked their type and time to live.
import * as vscode from 'vscode';
import type { ConnectionStore } from '../core/connectionStore.ts';
import { formatCount, nodeId, type Node, type RedisNode } from '../explorer/model.ts';
import { formatTtl } from './format.ts';
import { levelOf, shortName } from './keyTree.ts';
import type { RedisManager } from './manager.ts';
import { DEFAULT_KEY_DELIMITER, DEFAULT_SCAN_LIMIT, describeRedis } from './profile.ts';

export const VIEW_ID = 'dbx.connections';

/** A level with more keys than this shows the first ones and says so: a tree of thousands of leaves is slow to draw and no one reads it. */
const MAX_LEAVES = 1000;

const TYPE_ICON: Record<string, string> = { string: 'symbol-string', hash: 'symbol-struct', list: 'list-unordered', set: 'symbol-enum', zset: 'list-ordered', stream: 'pulse', none: 'question' };

interface Scanned {
  keys: string[];
  complete: boolean;
}

export class RedisTree {
  private readonly store: ConnectionStore;
  private readonly redis: RedisManager;
  private readonly scanned = new Map<string, Promise<Scanned>>();
  /** Connections that were closed on purpose: expanding the tree does not open them again behind the user's back. */
  private readonly idle = new Set<string>();
  readonly nodes = new Map<string, Node>();

  constructor(store: ConnectionStore, redis: RedisManager) {
    this.store = store;
    this.redis = redis;
  }

  markIdle(conn: string): void {
    this.idle.add(conn);
  }

  clearIdle(conn: string): void {
    this.idle.delete(conn);
  }

  roots(): Node[] {
    return this.store.listRedis().map((p): Node => {
      const node: Node = { kind: 'redisConn', conn: p.id };
      this.nodes.set(p.id, node);
      return node;
    });
  }

  /** Forgets what was read, so the next expansion asks the server again (a connection, a database or a folder: all share the database's list). */
  invalidate(node?: RedisNode): void {
    if (!node) {
      this.scanned.clear();
      for (const p of this.store.listRedis()) this.redis.reset(p.id);
      return;
    }
    const own = `${node.conn}\u0001`;
    for (const key of [...this.scanned.keys()]) if (node.kind === 'redisConn' ? key.startsWith(own) : key === `${own}${node.db}`) this.scanned.delete(key);
    if (node.kind === 'redisConn') this.redis.reset(node.conn);
  }

  async children(node: RedisNode): Promise<Node[]> {
    switch (node.kind) {
      case 'redisConn':
        return this.databases(node);
      case 'redisDb':
        return this.level(node.conn, node.db, '');
      case 'redisFolder':
        return this.level(node.conn, node.db, node.prefix);
      default:
        return [];
    }
  }

  /** The keys of a database that match a pattern, read afresh (what a search asks). */
  async search(conn: string, db: number, pattern: string, limit = 1000): Promise<{ keys: string[]; complete: boolean }> {
    const session = await this.redis.session(conn);
    return session.scan(db, pattern, limit);
  }

  fill(node: RedisNode, item: vscode.TreeItem): void {
    switch (node.kind) {
      case 'redisConn': {
        const profile = this.store.getRedis(node.conn);
        const state = this.redis.state(node.conn);
        item.label = profile?.name ?? node.conn;
        item.contextValue = `redis.connection.${state.kind}`;
        item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
        if (profile) {
          item.description = state.kind === 'connecting' ? vscode.l10n.t('connecting…') : [profile.environment, `Redis · ${profile.host}:${profile.port}`].filter(Boolean).join(' · ');
          item.tooltip = [
            `Redis · ${describeRedis(profile)}`,
            ...(profile.ssh ? [vscode.l10n.t('Through SSH: {0}', `${profile.ssh.user}@${profile.ssh.host}:${profile.ssh.port}`)] : []),
            ...(profile.readOnly ? [vscode.l10n.t('Read only: nothing can be changed')] : profile.confirmWrites ? [vscode.l10n.t('Asks before changing anything')] : []),
            state.kind === 'connected' ? vscode.l10n.t('Connected · Redis {0}', state.serverVersion) : state.kind === 'error' ? vscode.l10n.t('Error: {0}', state.message) : vscode.l10n.t('Not connected'),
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
      case 'redisDb':
        item.label = `db${node.db}`;
        item.description = `${formatCount(node.keys)} ${vscode.l10n.t(node.keys === 1 ? 'key' : 'keys')}`;
        item.tooltip = vscode.l10n.t('Database {0}: {1} {2}', node.db, formatCount(node.keys), vscode.l10n.t(node.keys === 1 ? 'key' : 'keys'));
        item.iconPath = new vscode.ThemeIcon('database');
        item.contextValue = 'redis.db';
        item.collapsibleState = node.keys > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None;
        break;
      case 'redisFolder':
        item.label = node.name;
        item.description = formatCount(node.count);
        item.tooltip = `${node.prefix}* · ${vscode.l10n.t('{0} {1}', formatCount(node.count), vscode.l10n.t(node.count === 1 ? 'key' : 'keys'))}`;
        item.iconPath = new vscode.ThemeIcon('folder');
        item.contextValue = 'redis.folder';
        item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
        break;
      case 'redisKey':
        item.label = node.label;
        item.description = [node.type, node.ttl >= 0 ? vscode.l10n.t('expires in {0}', formatTtl(node.ttl)) : undefined].filter(Boolean).join(' · ');
        item.tooltip = `${node.key}\n${node.type}${node.ttl >= 0 ? ` · ${vscode.l10n.t('expires in {0}', formatTtl(node.ttl))}` : ''}`;
        item.iconPath = new vscode.ThemeIcon(TYPE_ICON[node.type] ?? 'key');
        item.contextValue = 'redis.key';
        item.command = { command: 'dbx.redis.openKey', title: vscode.l10n.t('Open Key'), arguments: [node, { preview: true }] };
        break;
    }
    item.id = nodeId(node);
  }

  private async databases(node: Extract<RedisNode, { kind: 'redisConn' }>): Promise<Node[]> {
    const state = this.redis.state(node.conn);
    // A failure or a deliberate disconnect stays that way until the user acts: every state change redraws this node,
    // and retrying here would turn one wrong password into an endless stream of failed logins.
    if (state.kind === 'error') return [{ kind: 'message', id: `${node.conn}/error`, text: state.message, severity: 'error', conn: node.conn }];
    if (state.kind === 'disconnected' && this.idle.has(node.conn)) return [{ kind: 'message', id: `${node.conn}/idle`, text: vscode.l10n.t('Disconnected. Use Connect to open it again.'), severity: 'info', conn: node.conn }];
    const session = await vscode.window.withProgress({ location: { viewId: VIEW_ID } }, () => this.redis.session(node.conn));
    const databases = await session.databases();
    const own = this.store.getRedis(node.conn)?.database ?? 0;
    // the server's databases that have keys, and the one the connection is made to even when it is empty
    return databases.filter((d) => d.keys > 0 || d.db === own).map((d): Node => ({ kind: 'redisDb', conn: node.conn, db: d.db, keys: d.keys }));
  }

  private scan(conn: string, db: number): Promise<Scanned> {
    const id = `${conn}\u0001${db}`;
    let pending = this.scanned.get(id);
    if (!pending) {
      const limit = this.store.getRedis(conn)?.scanLimit ?? DEFAULT_SCAN_LIMIT;
      pending = this.redis.session(conn).then((s) => s.scan(db, '*', limit));
      // a failed read is not kept: the next expansion tries again
      pending.catch(() => this.scanned.delete(id));
      this.scanned.set(id, pending);
    }
    return pending;
  }

  private async level(conn: string, db: number, prefix: string): Promise<Node[]> {
    const { keys, complete } = await vscode.window.withProgress({ location: { viewId: VIEW_ID } }, () => this.scan(conn, db));
    const profile = this.store.getRedis(conn);
    const delimiter = profile?.keyDelimiter ?? DEFAULT_KEY_DELIMITER;
    const { folders, keys: leaves } = levelOf(keys, prefix, delimiter);
    const out: Node[] = folders.map((f): Node => ({ kind: 'redisFolder', conn, db, prefix: f.prefix, name: f.name, count: f.count }));
    const shown = leaves.slice(0, MAX_LEAVES);
    if (shown.length > 0) {
      const session = await this.redis.session(conn);
      const described = await session.describe(db, shown);
      for (const k of described) out.push({ kind: 'redisKey', conn, db, key: k.key, label: shortName(k.key, prefix), type: k.type, ttl: k.ttl });
    }
    if (leaves.length > shown.length) out.push({ kind: 'message', id: `${conn}/${db}/${prefix}/more`, text: vscode.l10n.t('{0} more keys here: use Search Keys to find them', formatCount(leaves.length - shown.length)), severity: 'info', conn });
    if (prefix === '' && !complete) out.push({ kind: 'message', id: `${conn}/${db}/partial`, text: vscode.l10n.t('Only the first {0} keys were read: use Search Keys, or raise scanLimit', formatCount(keys.length)), severity: 'info', conn });
    if (out.length === 0) return [{ kind: 'message', id: `${conn}/${db}/${prefix}/empty`, text: vscode.l10n.t('No keys'), severity: 'info', conn }];
    return out;
  }
}
