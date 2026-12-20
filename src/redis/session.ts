import { tr } from '../shared/translate.ts';
// A connection to a Redis server and what DBX does with it: list databases and keys, read a key of any type a page at a time, change keys, run any
// command, delete the keys of a pattern. Built on ioredis, which is pure JavaScript. One connection is kept for each database that is looked at (SELECT
// changes a connection, so two databases cannot share one without racing). Keys are text; values are bytes until a viewer decides how to show them.
// This file is loaded when the first Redis connection opens (it is a bundle of its own); nothing in it needs VS Code.
import Redis, { type RedisOptions } from 'ioredis';
import { RedisError, type Reply } from './format.ts';
import { prefixPattern } from './keyTree.ts';

export interface RedisConnectOptions {
  host: string;
  port: number;
  /** An ACL user, or empty for the default user. */
  user: string;
  password: string;
  /** The database the session starts in. */
  db: number;
  tls?: { ca?: string; cert?: string; key?: string; rejectUnauthorized: boolean; servername?: string };
  connectTimeoutMs: number;
  /** Time to wait for the reply to a command. */
  commandTimeoutMs?: number;
}

export type KeyType = 'string' | 'hash' | 'list' | 'set' | 'zset' | 'stream' | 'none' | string;

export interface KeyInfo {
  key: string;
  type: KeyType;
  /** Milliseconds to live; -1 does not expire, -2 is no such key. */
  ttl: number;
  encoding?: string;
  /** Bytes the key takes on the server, when it says. */
  memory?: number;
  /** Elements: characters of a string, fields, items, members, entries. */
  length?: number;
}

export interface DatabaseInfo {
  db: number;
  keys: number;
  expires: number;
}

const text = (b: Reply): string => (Buffer.isBuffer(b) ? b.toString('utf8') : String(b ?? ''));
const asBuffers = (r: unknown): Buffer[] => (Array.isArray(r) ? (r as Buffer[]) : []);

/** The error a command gets back, in one type whatever the library calls it. */
function wrap(err: unknown): Error {
  if (err instanceof RedisError) return err;
  const e = err as { name?: string; message?: string };
  // ioredis names a server's refusal ReplyError; a lost connection is another thing and keeps its own message
  return e?.name === 'ReplyError' ? new RedisError(e.message ?? 'error') : err instanceof Error ? err : new Error(String(err));
}

export class RedisSession {
  readonly version: string;
  /** `redis_mode` of the server: standalone, sentinel or cluster. */
  readonly mode: string;
  private readonly base: Redis;
  private readonly options: RedisConnectOptions;
  private readonly clients = new Map<number, Redis>();
  private closed = false;
  private readonly timeout: number;

  private constructor(base: Redis, options: RedisConnectOptions, version: string, mode: string) {
    this.base = base;
    this.options = options;
    this.version = version;
    this.mode = mode;
    this.timeout = options.commandTimeoutMs ?? 30_000;
    this.clients.set(options.db, base);
  }

  static async connect(options: RedisConnectOptions): Promise<RedisSession> {
    const redis = new Redis(ioOptions(options, options.db));
    // an error the library emits while nobody is waiting must not take the extension host down; the last one says why a connection failed
    // (the promise itself only says "Connection is closed")
    let last: Error | undefined;
    redis.on('error', (e: Error) => {
      last = e;
    });
    try {
      await redis.connect();
      const info = text((await redis.callBuffer('INFO', 'server')) as Buffer);
      const field = (name: string): string => new RegExp(`^${name}:(.*)$`, 'm').exec(info)?.[1].trim() ?? '';
      return new RedisSession(redis, options, field('redis_version') || 'unknown', field('redis_mode') || 'standalone');
    } catch (err) {
      redis.disconnect();
      const specific = last && /Connection is closed|timed out/i.test((err as Error).message ?? '') ? last : err;
      throw describeConnectError(specific, options);
    }
  }

  /** The connection of a database: opened the first time it is asked for. */
  private async client(db: number): Promise<Redis> {
    if (this.closed) throw new Error(tr('Not connected.'));
    let c = this.clients.get(db);
    if (!c || c.status === 'end') {
      c = this.base.duplicate(ioOptions(this.options, db));
      c.on('error', () => undefined);
      await c.connect();
      this.clients.set(db, c);
    }
    return c;
  }

  get alive(): boolean {
    return !this.closed && this.base.status !== 'end';
  }

  /** Runs one command in a database and gives its reply; a refusal is a RedisError. */
  async call(db: number, args: readonly (string | Buffer)[], timeoutMs = this.timeout): Promise<Reply> {
    const [command, ...rest] = args;
    const c = await this.client(db);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const run = c.callBuffer(Buffer.isBuffer(command) ? command.toString('utf8') : command, ...rest) as Promise<Reply>;
      const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(tr('The server did not answer in {0} s.', Math.max(1, Math.round(timeoutMs / 1000)))));
        }, timeoutMs);
      });
      return await Promise.race([run, limit]);
    } catch (err) {
      throw wrap(err);
    } finally {
      if (timer) clearTimeout(timer);
      // a command that never answered may still hold the connection (BLPOP, a long script): drop it, the next command opens a new one
      if (timedOut && c !== this.base) {
        c.disconnect();
        if (this.clients.get(db) === c) this.clients.delete(db);
      }
    }
  }

  /** Several commands in one trip; each comes back as its reply or as the error it got. */
  async pipeline(db: number, commands: (string | Buffer)[][]): Promise<(Reply | RedisError)[]> {
    if (commands.length === 0) return [];
    const c = await this.client(db);
    const p = c.pipeline();
    for (const [command, ...rest] of commands) p.callBuffer(Buffer.isBuffer(command) ? command.toString('utf8') : command, ...rest);
    const results = (await p.exec()) ?? [];
    return results.map(([err, value]) => (err ? wrap(err) : (value as Reply)) as Reply | RedisError);
  }

  // ---- the server ----

  async info(section?: string): Promise<string> {
    return text(await this.call(this.options.db, section ? ['INFO', section] : ['INFO']));
  }

  /** The databases that have keys, and the one the connection is in (which may have none). */
  async databases(): Promise<DatabaseInfo[]> {
    const info = await this.info('keyspace');
    const found = new Map<number, DatabaseInfo>();
    for (const m of info.matchAll(/^db(\d+):keys=(\d+),expires=(\d+)/gm)) found.set(Number(m[1]), { db: Number(m[1]), keys: Number(m[2]), expires: Number(m[3]) });
    if (!found.has(this.options.db)) found.set(this.options.db, { db: this.options.db, keys: 0, expires: 0 });
    return [...found.values()].sort((a, b) => a.db - b.db);
  }

  async dbSize(db: number): Promise<number> {
    return Number(await this.call(db, ['DBSIZE']));
  }

  // ---- finding keys ----

  /** The keys that match a pattern, read with SCAN, up to `limit`; `complete` says whether there were no more. */
  async scan(db: number, pattern: string, limit: number, isCancelled?: () => boolean): Promise<{ keys: string[]; complete: boolean }> {
    const keys: string[] = [];
    const seen = new Set<string>();
    let cursor = '0';
    do {
      const reply = (await this.call(db, ['SCAN', cursor, 'MATCH', pattern, 'COUNT', '1000'])) as [Buffer, Buffer[]];
      cursor = text(reply[0]);
      const batch = asBuffers(reply[1]);
      for (let i = 0; i < batch.length; i++) {
        const name = batch[i].toString('utf8');
        if (seen.has(name)) continue;
        seen.add(name);
        keys.push(name);
        // the limit may be hit with keys still to come in this batch or after it
        if (keys.length >= limit) return { keys, complete: cursor === '0' && i === batch.length - 1 };
      }
      if (isCancelled?.()) return { keys, complete: false };
    } while (cursor !== '0');
    return { keys, complete: true };
  }

  /** The type and time to live of each key, in one trip. */
  async describe(db: number, keys: readonly string[]): Promise<{ key: string; type: KeyType; ttl: number }[]> {
    const out: { key: string; type: KeyType; ttl: number }[] = [];
    for (let i = 0; i < keys.length; i += 500) {
      const batch = keys.slice(i, i + 500);
      const replies = await this.pipeline(db, batch.flatMap((k) => [['TYPE', k], ['PTTL', k]]));
      batch.forEach((key, j) => {
        const type = replies[j * 2];
        const ttl = replies[j * 2 + 1];
        out.push({ key, type: type instanceof Error ? 'none' : text(type as Reply), ttl: ttl instanceof Error ? -1 : Number(ttl) });
      });
    }
    return out;
  }

  async keyInfo(db: number, key: string): Promise<KeyInfo> {
    const [type, ttl, encoding, memory] = await this.pipeline(db, [['TYPE', key], ['PTTL', key], ['OBJECT', 'ENCODING', key], ['MEMORY', 'USAGE', key, 'SAMPLES', '5']]);
    const t = type instanceof Error ? 'none' : text(type as Reply);
    const lengthCommand: Record<string, string> = { string: 'STRLEN', hash: 'HLEN', list: 'LLEN', set: 'SCARD', zset: 'ZCARD', stream: 'XLEN' };
    let length: number | undefined;
    if (lengthCommand[t]) {
      const n = await this.call(db, [lengthCommand[t], key]).catch(() => undefined);
      if (typeof n === 'number') length = n;
    }
    return {
      key,
      type: t,
      ttl: ttl instanceof Error ? -1 : Number(ttl),
      ...(encoding instanceof Error || encoding === null ? {} : { encoding: text(encoding as Reply) }),
      ...(memory instanceof Error || typeof memory !== 'number' ? {} : { memory }),
      ...(length === undefined ? {} : { length }),
    };
  }

  // ---- reading a key ----

  async getString(db: number, key: string): Promise<Buffer> {
    return ((await this.call(db, ['GET', key])) as Buffer | null) ?? Buffer.alloc(0);
  }

  /** A page of a hash: the fields and values from where the cursor says, and the cursor for the next page (`0` when there is none). */
  async hashPage(db: number, key: string, cursor: string, count: number): Promise<{ cursor: string; entries: { field: Buffer; value: Buffer }[] }> {
    const reply = (await this.call(db, ['HSCAN', key, cursor, 'COUNT', String(count)])) as [Buffer, Buffer[]];
    const flat = asBuffers(reply[1]);
    const entries: { field: Buffer; value: Buffer }[] = [];
    for (let i = 0; i + 1 < flat.length; i += 2) entries.push({ field: flat[i], value: flat[i + 1] });
    return { cursor: text(reply[0]), entries };
  }

  async listPage(db: number, key: string, start: number, count: number): Promise<Buffer[]> {
    return asBuffers(await this.call(db, ['LRANGE', key, String(start), String(start + count - 1)]));
  }

  async setPage(db: number, key: string, cursor: string, count: number): Promise<{ cursor: string; members: Buffer[] }> {
    const reply = (await this.call(db, ['SSCAN', key, cursor, 'COUNT', String(count)])) as [Buffer, Buffer[]];
    return { cursor: text(reply[0]), members: asBuffers(reply[1]) };
  }

  /** A page of a sorted set, from the lowest score: members with their scores (as the server writes them). */
  async zsetPage(db: number, key: string, start: number, count: number): Promise<{ member: Buffer; score: string }[]> {
    const flat = asBuffers(await this.call(db, ['ZRANGE', key, String(start), String(start + count - 1), 'WITHSCORES']));
    const out: { member: Buffer; score: string }[] = [];
    for (let i = 0; i + 1 < flat.length; i += 2) out.push({ member: flat[i], score: text(flat[i + 1]) });
    return out;
  }

  /** Entries of a stream after `after` (an id; exclusive) in the order they were added. */
  async streamPage(db: number, key: string, after: string | undefined, count: number): Promise<{ id: string; fields: { name: Buffer; value: Buffer }[] }[]> {
    const from = after === undefined ? '-' : `(${after}`;
    const reply = (await this.call(db, ['XRANGE', key, from, '+', 'COUNT', String(count)])) as [Buffer, Buffer[]][];
    return (Array.isArray(reply) ? reply : []).map(([id, flat]) => {
      const f = asBuffers(flat);
      const fields: { name: Buffer; value: Buffer }[] = [];
      for (let i = 0; i + 1 < f.length; i += 2) fields.push({ name: f[i], value: f[i + 1] });
      return { id: text(id), fields };
    });
  }

  // ---- changing a key ----

  /** Writes a string, keeping its time to live (a plain SET would drop it). */
  async setString(db: number, key: string, value: Buffer, keepTtl: boolean): Promise<void> {
    if (!keepTtl || this.major() < 6) {
      const ttl = keepTtl ? Number(await this.call(db, ['PTTL', key])) : -1;
      await this.call(db, ['SET', key, value]);
      if (ttl > 0) await this.call(db, ['PEXPIRE', key, String(ttl)]);
      return;
    }
    await this.call(db, ['SET', key, value, 'KEEPTTL']);
  }

  /** Sets the time to live in ms, or removes it (`undefined`). Returns false when the key is not there. */
  async setTtl(db: number, key: string, ms: number | undefined): Promise<boolean> {
    const r = ms === undefined ? await this.call(db, ['PERSIST', key]) : await this.call(db, ['PEXPIRE', key, String(ms)]);
    return Number(r) === 1;
  }

  /** Renames a key; with `overwrite` false it refuses when the new name is taken. */
  async rename(db: number, from: string, to: string, overwrite: boolean): Promise<boolean> {
    if (overwrite) {
      await this.call(db, ['RENAME', from, to]);
      return true;
    }
    return Number(await this.call(db, ['RENAMENX', from, to])) === 1;
  }

  /** Copies a key (value and time to live) to another name, in this database. */
  async copy(db: number, from: string, to: string, overwrite: boolean): Promise<boolean> {
    if (this.major() > 6 || (this.major() === 6 && this.minor() >= 2)) {
      return Number(await this.call(db, overwrite ? ['COPY', from, to, 'REPLACE'] : ['COPY', from, to])) === 1;
    }
    if (!overwrite && Number(await this.call(db, ['EXISTS', to])) === 1) return false;
    const dump = (await this.call(db, ['DUMP', from])) as Buffer | null;
    if (!dump) return false;
    const ttl = Math.max(0, Number(await this.call(db, ['PTTL', from])));
    await this.call(db, overwrite ? ['RESTORE', to, String(ttl), dump, 'REPLACE'] : ['RESTORE', to, String(ttl), dump]);
    return true;
  }

  /** Deletes keys without making the server wait for big ones to be freed. */
  async del(db: number, keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    return Number(await this.call(db, [this.major() >= 4 ? 'UNLINK' : 'DEL', ...keys]));
  }

  /** Deletes every key that matches a pattern, a thousand at a time, so that the server is never held up; `progress` hears how many so far. */
  async deletePattern(db: number, pattern: string, isCancelled: () => boolean, progress?: (deleted: number) => void): Promise<{ deleted: number; cancelled: boolean }> {
    let cursor = '0';
    let deleted = 0;
    do {
      const reply = (await this.call(db, ['SCAN', cursor, 'MATCH', pattern, 'COUNT', '1000'])) as [Buffer, Buffer[]];
      cursor = text(reply[0]);
      const batch = asBuffers(reply[1]).map((b) => b.toString('utf8'));
      if (batch.length > 0) deleted += await this.del(db, [...new Set(batch)]);
      progress?.(deleted);
      if (isCancelled()) return { deleted, cancelled: true };
    } while (cursor !== '0');
    return { deleted, cancelled: false };
  }

  /** How many keys match a pattern, counting no further than `cap`. */
  async count(db: number, pattern: string, cap: number): Promise<{ count: number; exact: boolean }> {
    if (pattern === '*') return { count: await this.dbSize(db), exact: true };
    const { keys, complete } = await this.scan(db, pattern, cap);
    return { count: keys.length, exact: complete };
  }

  /** The pattern for the keys under a prefix. */
  static prefixPattern = prefixPattern;

  private major(): number {
    return Number.parseInt(this.version, 10) || 0;
  }

  private minor(): number {
    return Number.parseInt(this.version.split('.')[1] ?? '0', 10) || 0;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const c of this.clients.values()) c.disconnect();
    this.clients.clear();
  }
}

function ioOptions(o: RedisConnectOptions, db: number): RedisOptions {
  return {
    host: o.host,
    port: o.port,
    ...(o.user ? { username: o.user } : {}),
    ...(o.password ? { password: o.password } : {}),
    db,
    ...(o.tls ? { tls: { ...o.tls, ...(o.tls.servername ? { servername: o.tls.servername } : {}) } } : {}),
    connectTimeout: o.connectTimeoutMs,
    lazyConnect: true,
    // DBX decides when to connect again: a connection that drops stays dropped, and the next command says so
    retryStrategy: () => null,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    keepAlive: 30_000,
    enableReadyCheck: true,
  };
}

/** Says why a connection could not be made, in words (the library's messages are about its own states). */
function describeConnectError(err: unknown, o: RedisConnectOptions): Error {
  const e = err as { code?: string; message?: string; name?: string };
  const where = `${o.host}:${o.port}`;
  if (e.code === 'ECONNREFUSED') return new Error(tr('{0} refused the connection: is Redis running there?', where));
  if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') return new Error(tr('{0} was not found.', o.host));
  if (e.code === 'ETIMEDOUT' || /timed out|Connection is closed/i.test(e.message ?? '')) return new Error(tr('No answer from {0} in {1} s.', where, Math.round(o.connectTimeoutMs / 1000)));
  if (/WRONGPASS|invalid username-password/i.test(e.message ?? '')) return Object.assign(new Error(tr('Wrong user or password.')), { auth: true });
  if (/NOAUTH|Authentication required/i.test(e.message ?? '')) return Object.assign(new Error(tr('The server needs a password.')), { auth: true });
  if (/self[- ]signed|certificate|CERT_|unable to verify|altnames/i.test(e.message ?? '')) return Object.assign(new Error(e.message ?? tr('The certificate was refused.')), { certificate: true });
  return err instanceof Error ? err : new Error(String(err));
}
