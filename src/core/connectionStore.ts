import * as vscode from 'vscode';
import { isMongoEntry, mongoToStored, parseMongoProfile, type MongoProfile } from '../mongo/profile.ts';
import { isRedisEntry, parseRedisProfile, redisToStored, type RedisProfile } from '../redis/profile.ts';
import { parseProfile, toStored, type ConnectionProfile } from './profiles.ts';

const SECTION = 'dbx';
const KEY = 'connections';

const secretKey = (id: string) => `dbx.password.${id}`;
const sshSecretKey = (id: string) => `dbx.ssh.${id}`;

/** What the SSH server is given besides a key file: a password, or the passphrase of an encrypted key. */
export interface SshSecret {
  password?: string;
  passphrase?: string;
}

// Profiles live in the `dbx.connections` setting (shareable, syncable, hand-editable); passwords live in SecretStorage.
// Only what is in the user's own settings is read: a profile that a folder's settings could add or replace would be given the
// password saved under its id. The setting is declared `application` so VS Code already drops a folder's value; this does not
// depend on that.
export class ConnectionStore implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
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
    if (password !== undefined) await this.setPassword(profile.id, password);
    if (tunnel) await this.setSshSecret(profile.id, tunnel);
    if (!profile.ssh) await this.secrets.delete(sshSecretKey(profile.id));
    await this.write(this.raw().map((raw) => (this.idOf(raw) === profile.id ? mongoToStored(profile) : raw)));
  }

  async addRedis(profile: RedisProfile, password: string, tunnel?: SshSecret): Promise<void> {
    await this.setPassword(profile.id, password);
    if (tunnel) await this.setSshSecret(profile.id, tunnel);
    await this.write([...this.raw(), redisToStored(profile)]);
  }

  async updateRedis(profile: RedisProfile, password?: string, tunnel?: SshSecret): Promise<void> {
    if (password !== undefined) await this.setPassword(profile.id, password);
    if (tunnel) await this.setSshSecret(profile.id, tunnel);
    if (!profile.ssh) await this.secrets.delete(sshSecretKey(profile.id));
    await this.write(this.raw().map((raw) => (this.idOf(raw) === profile.id ? redisToStored(profile) : raw)));
  }

  async add(profile: ConnectionProfile, password: string, tunnel?: SshSecret): Promise<void> {
    await this.setPassword(profile.id, password);
    if (tunnel) await this.setSshSecret(profile.id, tunnel);
    await this.write([...this.raw(), toStored(profile)]);
  }

  /** Writes the profile back to the setting. A password of `undefined` keeps the stored one, and so does a tunnel secret of `undefined`. */
  async update(profile: ConnectionProfile, password?: string, tunnel?: SshSecret): Promise<void> {
    if (password !== undefined) await this.setPassword(profile.id, password);
    if (tunnel) await this.setSshSecret(profile.id, tunnel);
    // A connection that no longer goes through SSH does not keep what it used there.
    if (!profile.ssh) await this.secrets.delete(sshSecretKey(profile.id));
    await this.write(this.raw().map((raw) => (this.idOf(raw) === profile.id ? toStored(profile) : raw)));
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
