// A Redis connection as it is kept in the `dbx.connections` setting (next to the SQL ones: the entry says `"engine": "redis"`). It is a type of its own,
// not a ConnectionProfile: a Redis server has no schemas, tables or SQL, so none of what the SQL side does with a profile applies to it. Pure.
import { normalizeGroup } from '../core/groups.ts';
import { PROFILE_COLORS, type ProfileColor, type SshTunnel } from '../core/profiles.ts';
import type { SslMode } from '../worker/protocol.ts';

export interface RedisProfile {
  id: string;
  name: string;
  engine: 'redis';
  host: string;
  port: number;
  /** The logical database (SELECT): 0 to 15 on a default server. */
  database: number;
  /** An ACL user; empty is the default user (a password alone, as before Redis 6). */
  user: string;
  ssl?: SslMode;
  sslCa?: string;
  sslCert?: string;
  sslKey?: string;
  /** Show the keys but let nothing change them: commands that write are refused. */
  readOnly?: boolean;
  /** Ask before a key is changed or deleted. */
  confirmWrites?: boolean;
  environment?: string;
  /** The folder of the connection list this one is in. */
  group?: string;
  color?: ProfileColor;
  ssh?: SshTunnel;
  /** What splits a key into folders in the tree (`user:42:name` under `user` under `42`). */
  keyDelimiter?: string;
  /** The most keys read to draw one level of the tree. */
  scanLimit?: number;
}

export const DEFAULT_REDIS_PORT = 6379;
export const DEFAULT_KEY_DELIMITER = ':';
export const DEFAULT_SCAN_LIMIT = 10_000;
export const MAX_SCAN_LIMIT = 200_000;

export type RedisParse = { ok: true; profile: RedisProfile } | { ok: false; error: string };

const text = (raw: Record<string, unknown>, key: string): string | undefined => {
  const value = raw[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
};

/** Whether a stored entry is a Redis connection. */
export const isRedisEntry = (raw: unknown): boolean => typeof raw === 'object' && raw !== null && String((raw as { engine?: unknown }).engine ?? '').toLowerCase() === 'redis';

export function parseRedisProfile(raw: unknown): RedisParse {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'not an object' };
  const entry = raw as Record<string, unknown>;
  const label = text(entry, 'name') ?? '(unnamed)';
  const fail = (error: string): RedisParse => ({ ok: false, error: `${label}: ${error}` });
  const name = text(entry, 'name');
  if (!name) return fail('missing "name"');
  const host = text(entry, 'host');
  if (!host) return fail('missing "host"');
  const port = entry.port === undefined ? DEFAULT_REDIS_PORT : entry.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return fail('"port" must be an integer between 1 and 65535');
  // the database is a number; a number written as text (what the wizard asks for) is read too
  const db = entry.database === undefined ? 0 : typeof entry.database === 'string' && /^\d+$/.test(entry.database.trim()) ? Number(entry.database) : entry.database;
  if (typeof db !== 'number' || !Number.isInteger(db) || db < 0 || db > 255) return fail('"database" must be a whole number from 0 to 255');
  const profile: RedisProfile = { id: text(entry, 'id') ?? name, name, engine: 'redis', host, port, database: db, user: typeof entry.user === 'string' ? entry.user.trim() : '' };
  if (entry.ssl !== undefined) {
    if (entry.ssl !== 'disable' && entry.ssl !== 'verify' && entry.ssl !== 'no-verify') return fail('"ssl" must be "disable", "verify" or "no-verify"');
    profile.ssl = entry.ssl;
  } else profile.ssl = 'disable';
  for (const key of ['sslCa', 'sslCert', 'sslKey'] as const) {
    const path = text(entry, key);
    if (path) profile[key] = path;
  }
  if (entry.readOnly === true) profile.readOnly = true;
  if (entry.confirmWrites === true) profile.confirmWrites = true;
  const environment = text(entry, 'environment');
  if (environment) profile.environment = environment.slice(0, 40);
  const group = normalizeGroup(entry.group);
  if (group) profile.group = group;
  if (entry.color !== undefined) {
    if (!PROFILE_COLORS.includes(entry.color as ProfileColor)) return fail(`"color" must be one of ${PROFILE_COLORS.join(', ')}`);
    profile.color = entry.color as ProfileColor;
  }
  const ssh = entry.ssh;
  if (ssh !== undefined) {
    if (typeof ssh !== 'object' || ssh === null || Array.isArray(ssh)) return fail('"ssh" must be an object with "host" and "user"');
    const s = ssh as Record<string, unknown>;
    const sshHost = text(s, 'host');
    const sshUser = text(s, 'user');
    if (!sshHost || !sshUser) return fail('"ssh" needs "host" and "user"');
    const sshPort = s.port === undefined ? 22 : s.port;
    if (typeof sshPort !== 'number' || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) return fail('"ssh.port" must be an integer between 1 and 65535');
    const privateKey = text(s, 'privateKey');
    profile.ssh = { host: sshHost, port: sshPort, user: sshUser, ...(privateKey ? { privateKey } : {}) };
  }
  if (entry.keyDelimiter !== undefined) {
    if (typeof entry.keyDelimiter !== 'string' || entry.keyDelimiter.length < 1 || entry.keyDelimiter.length > 3) return fail('"keyDelimiter" must be one to three characters');
    profile.keyDelimiter = entry.keyDelimiter;
  }
  if (entry.scanLimit !== undefined) {
    if (typeof entry.scanLimit !== 'number' || !Number.isInteger(entry.scanLimit) || entry.scanLimit < 100 || entry.scanLimit > MAX_SCAN_LIMIT) return fail(`"scanLimit" must be a whole number from 100 to ${MAX_SCAN_LIMIT}`);
    profile.scanLimit = entry.scanLimit;
  }
  return { ok: true, profile };
}

/** What is written back to settings. */
export function redisToStored(p: RedisProfile): Record<string, unknown> {
  return {
    id: p.id,
    name: p.name,
    engine: 'redis',
    host: p.host,
    port: p.port,
    database: p.database,
    ...(p.user ? { user: p.user } : {}),
    ssl: p.ssl ?? 'disable',
    ...(p.sslCa ? { sslCa: p.sslCa } : {}),
    ...(p.sslCert ? { sslCert: p.sslCert } : {}),
    ...(p.sslKey ? { sslKey: p.sslKey } : {}),
    ...(p.ssh ? { ssh: { host: p.ssh.host, port: p.ssh.port, user: p.ssh.user, ...(p.ssh.privateKey ? { privateKey: p.ssh.privateKey } : {}) } } : {}),
    ...(p.readOnly ? { readOnly: true } : {}),
    ...(p.confirmWrites ? { confirmWrites: true } : {}),
    ...(p.environment ? { environment: p.environment } : {}),
    ...(p.group ? { group: p.group } : {}),
    ...(p.color ? { color: p.color } : {}),
    ...(p.keyDelimiter && p.keyDelimiter !== DEFAULT_KEY_DELIMITER ? { keyDelimiter: p.keyDelimiter } : {}),
    ...(p.scanLimit && p.scanLimit !== DEFAULT_SCAN_LIMIT ? { scanLimit: p.scanLimit } : {}),
  };
}

/** True when two profiles reach the same server in the same way (what a change that does not need a new connection leaves alone). */
export const sameRedisTarget = (a: RedisProfile, b: RedisProfile): boolean => {
  const target = (p: RedisProfile): string => JSON.stringify(redisToStored({ ...p, name: '', readOnly: false, confirmWrites: false, environment: undefined, group: undefined, color: undefined, keyDelimiter: undefined, scanLimit: undefined }));
  return target(a) === target(b);
};

export const describeRedis = (p: RedisProfile): string => `${p.host}:${p.port}/${p.database}${p.user ? ` as ${p.user}` : ''}`;

/** A `redis://` or `rediss://` URL as a draft of a profile (`redis://user:password@host:6379/2`): the scheme says whether TLS is on. */
export function parseRedisUrl(input: string): { ok: true; profile: RedisProfile; password: string } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return { ok: false, error: 'It does not look like a Redis URL (expected redis://host:6379/0).' };
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  if (scheme !== 'redis' && scheme !== 'rediss') return { ok: false, error: 'A Redis URL starts with redis:// or rediss://.' };
  const host = decodeURIComponent(url.hostname).replace(/^\[|\]$/g, '');
  if (host === '') return { ok: false, error: 'The URL has no host.' };
  const port = url.port === '' ? DEFAULT_REDIS_PORT : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'The port must be between 1 and 65535.' };
  const path = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  const database = path === '' ? 0 : Number(path);
  if (!Number.isInteger(database) || database < 0 || database > 255) return { ok: false, error: 'The database in the URL must be a number.' };
  // `redis://:password@host` is a password with no user (the old form)
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  return { ok: true, password, profile: { id: '', name: '', engine: 'redis', host, port, database, user, ssl: scheme === 'rediss' ? 'verify' : 'disable' } };
}
