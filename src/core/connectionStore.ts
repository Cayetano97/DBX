import * as vscode from 'vscode';
import { isMongoEntry, mongoToStored, parseMongoProfile, type MongoProfile } from '../mongo/profile.ts';
import { isRedisEntry, parseRedisProfile, redisToStored, type RedisProfile } from '../redis/profile.ts';
import { allGroups, moveGroup, normalizeGroup } from './groups.ts';
import { newId, parseProfile, toStored, type ConnectionProfile } from './profiles.ts';

const SECTION = 'dbx';
const KEY = 'connections';

const secretKey = (id: string) => `dbx.password.${id}`;
const sshSecretKey = (id: string) => `dbx.ssh.${id}`;

/** A connection of any kind, as far as the list of connections is concerned. */
export interface ConnectionEntry {
  id: string;
  name: string;
  kind: 'sql' | 'redis' | 'mongo';
  group?: string;
}

/** What the SSH server is given besides a key file: a password, or the passphrase of an encrypted key. */
export interface SshSecret {
  password?: string;
  passphrase?: string;
}

/** A connection that changed its name: what was kept by name (a saved query's header) has to follow it. */
export interface ConnectionRename {
  id: string;
  from: string;
  to: string;
}

// Profiles live in the `dbx.connections` setting (shareable, syncable, hand-editable); passwords live in SecretStorage.
// Only what is in the user's own settings is read: a profile that a folder's settings could add or replace would be given the
// password saved under its id. The setting is declared `application` so VS Code already drops a folder's value; this does not
// depend on that.
export class ConnectionStore implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly renamed = new vscode.EventEmitter<ConnectionRename>();
  /** A connection (of any kind) got another name; the id stays. */
  readonly onDidRename = this.renamed.event;
  private readonly secrets: vscode.SecretStorage;
  private readonly log: vscode.LogOutputChannel;
  private readonly listener: vscode.Disposable;
  private profiles: ConnectionProfile[] = [];
  private redis: RedisProfile[] = [];
  private mongo: MongoProfile[] = [];

  constructor(secrets: vscode.SecretStorage, log: vscode.LogOutputChannel) {
    this.secrets = secrets;
    this.log = log;
    this.reload();
    this.listener = vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(`${SECTION}.${KEY}`)) return;
      this.reload();
      this.changed.fire();
    });
  }

  list(): readonly ConnectionProfile[] {
    return this.profiles;
  }

  get(id: string): ConnectionProfile | undefined {
    return this.profiles.find((p) => p.id === id);
  }

  /** The Redis connections: kept in the same setting, read apart, because nothing the SQL side does applies to them. */
  listRedis(): readonly RedisProfile[] {
    return this.redis;
  }

  getRedis(id: string): RedisProfile | undefined {
    return this.redis.find((p) => p.id === id);
  }

  /** The MongoDB connections: same setting, read apart for the same reason. */
  listMongo(): readonly MongoProfile[] {
    return this.mongo;
  }

  getMongo(id: string): MongoProfile | undefined {
    return this.mongo.find((p) => p.id === id);
  }

  /** Every connection, of any kind, in the order they were saved. */
  entries(): ConnectionEntry[] {
    return [
      ...this.profiles.map((p): ConnectionEntry => ({ id: p.id, name: p.name, kind: 'sql', ...(p.group ? { group: p.group } : {}) })),
      ...this.redis.map((p): ConnectionEntry => ({ id: p.id, name: p.name, kind: 'redis', ...(p.group ? { group: p.group } : {}) })),
      ...this.mongo.map((p): ConnectionEntry => ({ id: p.id, name: p.name, kind: 'mongo', ...(p.group ? { group: p.group } : {}) })),
    ];
  }

  /** The folders that exist (the ones that only hold other folders too), sorted. */
  groups(): string[] {
    return allGroups(this.entries().map((e) => e.group));
  }

  /** The names of every connection, of any kind: a new one must not repeat one. */
  names(): string[] {
    return [...this.profiles.map((p) => p.name), ...this.redis.map((p) => p.name), ...this.mongo.map((p) => p.name)];
  }

  async addMongo(profile: MongoProfile, password: string, tunnel?: SshSecret): Promise<void> {
    await this.setPassword(profile.id, password);
    if (tunnel) await this.setSshSecret(profile.id, tunnel);
    await this.write([...this.raw(), mongoToStored(profile)]);
  }

  async updateMongo(profile: MongoProfile, password?: string, tunnel?: SshSecret): Promise<void> {
    const before = this.nameOf(profile.id);
    if (password !== undefined) await this.setPassword(profile.id, password);
    if (tunnel) await this.setSshSecret(profile.id, tunnel);
    if (!profile.ssh) await this.secrets.delete(sshSecretKey(profile.id));
    await this.write(this.raw().map((raw) => (this.idOf(raw) === profile.id ? mongoToStored(profile) : raw)));
    this.fireRenamed(profile.id, before);
  }

  async addRedis(profile: RedisProfile, password: string, tunnel?: SshSecret): Promise<void> {
    await this.setPassword(profile.id, password);
    if (tunnel) await this.setSshSecret(profile.id, tunnel);
    await this.write([...this.raw(), redisToStored(profile)]);
  }

  async updateRedis(profile: RedisProfile, password?: string, tunnel?: SshSecret): Promise<void> {
    const before = this.nameOf(profile.id);
    if (password !== undefined) await this.setPassword(profile.id, password);
    if (tunnel) await this.setSshSecret(profile.id, tunnel);
    if (!profile.ssh) await this.secrets.delete(sshSecretKey(profile.id));
    await this.write(this.raw().map((raw) => (this.idOf(raw) === profile.id ? redisToStored(profile) : raw)));
    this.fireRenamed(profile.id, before);
  }

  async add(profile: ConnectionProfile, password: string, tunnel?: SshSecret): Promise<void> {
    await this.setPassword(profile.id, password);
    if (tunnel) await this.setSshSecret(profile.id, tunnel);
    await this.write([...this.raw(), toStored(profile)]);
  }

  /** Writes the profile back to the setting. A password of `undefined` keeps the stored one, and so does a tunnel secret of `undefined`. */
  async update(profile: ConnectionProfile, password?: string, tunnel?: SshSecret): Promise<void> {
    const before = this.nameOf(profile.id);
    if (password !== undefined) await this.setPassword(profile.id, password);
    if (tunnel) await this.setSshSecret(profile.id, tunnel);
    // A connection that no longer goes through SSH does not keep what it used there.
    if (!profile.ssh) await this.secrets.delete(sshSecretKey(profile.id));
    await this.write(this.raw().map((raw) => (this.idOf(raw) === profile.id ? toStored(profile) : raw)));
    this.fireRenamed(profile.id, before);
  }

  /** Puts connections in a folder (`undefined`: out of any). Only the `group` of each entry changes: nothing else in it is read or rewritten. */
  async setGroup(ids: readonly string[], group: string | undefined): Promise<void> {
    const wanted = new Set(ids);
    const path = normalizeGroup(group);
    await this.write(
      this.raw().map((raw) => {
        const id = this.idOf(raw);
        if (id === undefined || !wanted.has(id) || typeof raw !== 'object' || raw === null) return raw;
        const { group: _old, ...rest } = raw as Record<string, unknown>;
        void _old;
        return path ? { ...rest, group: path } : rest;
      }),
    );
  }

  /** Renames a folder, or moves it (`to` is its new path; `undefined` takes what is in it out of any folder): what is inside follows. */
  async renameGroup(from: string, to: string | undefined): Promise<void> {
    await this.write(
      this.raw().map((raw) => {
        if (typeof raw !== 'object' || raw === null) return raw;
        const entry = raw as Record<string, unknown>;
        const current = normalizeGroup(entry.group);
        const moved = moveGroup(current, from, to);
        if (current === undefined || moved === current) return raw;
        const { group: _old, ...rest } = entry;
        void _old;
        return moved ? { ...rest, group: moved } : rest;
      }),
    );
  }

  /** Gives a connection another name. Its id is written down first: an entry that had none was known by its name, and the password and everything else kept under it would be lost. */
  async rename(id: string, name: string): Promise<void> {
    const before = this.nameOf(id);
    await this.write(this.raw().map((raw) => (this.idOf(raw) === id && typeof raw === 'object' && raw !== null ? { ...(raw as Record<string, unknown>), id, name } : raw)));
    this.fireRenamed(id, before);
  }

  /** A copy of a connection (the entry as it is written, with its saved password and SSH secret) under a new id and name. Returns the new id. */
  async duplicate(id: string, name: string): Promise<string | undefined> {
    const raws = this.raw();
    const at = raws.findIndex((raw) => this.idOf(raw) === id);
    if (at < 0 || typeof raws[at] !== 'object' || raws[at] === null) return undefined;
    const copy = newId();
    const password = await this.getPassword(id);
    if (password !== undefined) await this.setPassword(copy, password);
    const tunnel = await this.getSshSecret(id);
    if (tunnel) await this.setSshSecret(copy, tunnel);
    // next to the original, so it is found where it is expected
    raws.splice(at + 1, 0, { ...(raws[at] as Record<string, unknown>), id: copy, name });
    await this.write(raws);
    return copy;
  }

  async remove(id: string): Promise<void> {
    await this.write(this.raw().filter((raw) => this.idOf(raw) !== id));
    await this.secrets.delete(secretKey(id));
    await this.secrets.delete(sshSecretKey(id));
  }

  /** The password or key passphrase of the connection's SSH tunnel. */
  async getSshSecret(id: string): Promise<SshSecret | undefined> {
    const stored = await this.secrets.get(sshSecretKey(id));
    if (stored === undefined) return undefined;
    try {
      const parsed = JSON.parse(stored) as SshSecret;
      return { ...(typeof parsed.password === 'string' ? { password: parsed.password } : {}), ...(typeof parsed.passphrase === 'string' ? { passphrase: parsed.passphrase } : {}) };
    } catch {
      return undefined;
    }
  }

  async setSshSecret(id: string, secret: SshSecret): Promise<void> {
    await this.secrets.store(sshSecretKey(id), JSON.stringify(secret));
  }

  async getPassword(id: string): Promise<string | undefined> {
    const stored = await this.secrets.get(secretKey(id));
    if (stored === undefined) return undefined;
    try {
      const parsed = JSON.parse(stored) as { password?: unknown };
      return typeof parsed.password === 'string' ? parsed.password : undefined;
    } catch {
      return undefined;
    }
  }

  // JSON keeps "no password stored" apart from "the password is empty".
  async setPassword(id: string, password: string): Promise<void> {
    await this.secrets.store(secretKey(id), JSON.stringify({ password }));
  }

  dispose(): void {
    this.listener.dispose();
    this.changed.dispose();
    this.renamed.dispose();
  }

  /** The name a connection has now, of whichever kind. */
  private nameOf(id: string): string | undefined {
    return this.profiles.find((p) => p.id === id)?.name ?? this.redis.find((p) => p.id === id)?.name ?? this.mongo.find((p) => p.id === id)?.name;
  }

  /** Tells whoever keeps something by a connection's name that it changed. */
  private fireRenamed(id: string, from: string | undefined): void {
    const to = this.nameOf(id);
    if (from !== undefined && to !== undefined && from !== to) this.renamed.fire({ id, from, to });
  }

  private raw(): unknown[] {
    return [...(vscode.workspace.getConfiguration(SECTION).inspect<unknown[]>(KEY)?.globalValue ?? [])];
  }

  private idOf(raw: unknown): string | undefined {
    if (isMongoEntry(raw)) {
      const mongo = parseMongoProfile(raw);
      return mongo.ok ? mongo.profile.id : undefined;
    }
    if (isRedisEntry(raw)) {
      const redis = parseRedisProfile(raw);
      return redis.ok ? redis.profile.id : undefined;
    }
    const parsed = parseProfile(raw);
    return parsed.ok ? parsed.profile.id : undefined;
  }

  private async write(entries: unknown[]): Promise<void> {
    await vscode.workspace.getConfiguration(SECTION).update(KEY, entries, vscode.ConfigurationTarget.Global);
    this.reload();
  }

  private reload(): void {
    const byId = new Map<string, ConnectionProfile>();
    const redis = new Map<string, RedisProfile>();
    const mongo = new Map<string, MongoProfile>();
    for (const raw of this.raw()) {
      if (isMongoEntry(raw)) {
        const parsed = parseMongoProfile(raw);
        if (!parsed.ok) {
          this.log.warn(`Ignoring invalid entry in dbx.connections: ${parsed.error}`);
          continue;
        }
        if (mongo.has(parsed.profile.id) || byId.has(parsed.profile.id) || redis.has(parsed.profile.id)) this.log.warn(`Two entries in dbx.connections share the id "${parsed.profile.id}"; the last one wins.`);
        mongo.set(parsed.profile.id, parsed.profile);
        continue;
      }
      if (isRedisEntry(raw)) {
        const parsed = parseRedisProfile(raw);
        if (!parsed.ok) {
          this.log.warn(`Ignoring invalid entry in dbx.connections: ${parsed.error}`);
          continue;
        }
        if (redis.has(parsed.profile.id) || byId.has(parsed.profile.id)) this.log.warn(`Two entries in dbx.connections share the id "${parsed.profile.id}"; the last one wins.`);
        redis.set(parsed.profile.id, parsed.profile);
        continue;
      }
      const parsed = parseProfile(raw);
      if (!parsed.ok) {
        this.log.warn(`Ignoring invalid entry in dbx.connections: ${parsed.error}`);
        continue;
      }
      if (byId.has(parsed.profile.id)) this.log.warn(`Two entries in dbx.connections share the id "${parsed.profile.id}"; the last one wins. Give each entry a unique "name" or "id".`);
      byId.set(parsed.profile.id, parsed.profile);
    }
    if (byId.size !== this.profiles.length) this.log.info(`Loaded ${byId.size} connection(s) from settings`);
    this.profiles = [...byId.values()];
    this.redis = [...redis.values()];
    this.mongo = [...mongo.values()];
  }
}
