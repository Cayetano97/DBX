// A MongoDB connection as it is kept in the `dbx.connections` setting (the entry says `"engine": "mongodb"`). Like Redis it is a type of its own, not a
// ConnectionProfile: a MongoDB server has no tables, columns or SQL. Pure.
import { normalizeGroup } from '../core/groups.ts';
import { PROFILE_COLORS, type ProfileColor, type SshTunnel } from '../core/profiles.ts';
import type { SslMode } from '../worker/protocol.ts';

export interface MongoProfile {
  id: string;
  name: string;
  engine: 'mongodb';
  /** One host, or several separated by commas (`a:27017,b:27017`, the members of a replica set); with `srv` the name of the SRV record. */
  host: string;
  /** Used by the hosts that have no port of their own. */
  port: number;
  /** `mongodb+srv://`: the hosts are found in DNS (and TLS is on). */
  srv?: boolean;
  user: string;
  /** The database that holds the user (`admin` unless the server was set up otherwise). */
  authSource?: string;
  /** The database the tree opens on, and the one a console works in until told otherwise. Empty: all of them are listed. */
  database: string;
  replicaSet?: string;
  ssl?: SslMode;
  sslCa?: string;
  sslCert?: string;
  sslKey?: string;
  readOnly?: boolean;
  confirmWrites?: boolean;
  environment?: string;
  /** The folder of the connection list this one is in. */
  group?: string;
  color?: ProfileColor;
  ssh?: SshTunnel;
  /** Documents read per page in the collection viewer. */
  pageSize?: number;
}

export const DEFAULT_MONGO_PORT = 27017;
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 500;

export type MongoParse = { ok: true; profile: MongoProfile } | { ok: false; error: string };

const text = (raw: Record<string, unknown>, key: string): string | undefined => {
  const value = raw[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
};

export const isMongoEntry = (raw: unknown): boolean => typeof raw === 'object' && raw !== null && ['mongodb', 'mongo'].includes(String((raw as { engine?: unknown }).engine ?? '').toLowerCase());

export function parseMongoProfile(raw: unknown): MongoParse {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'not an object' };
  const entry = raw as Record<string, unknown>;
  const label = text(entry, 'name') ?? '(unnamed)';
  const fail = (error: string): MongoParse => ({ ok: false, error: `${label}: ${error}` });
  const name = text(entry, 'name');
  if (!name) return fail('missing "name"');
  const host = text(entry, 'host');
  if (!host) return fail('missing "host"');
  const port = entry.port === undefined ? DEFAULT_MONGO_PORT : entry.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return fail('"port" must be an integer between 1 and 65535');
  const profile: MongoProfile = { id: text(entry, 'id') ?? name, name, engine: 'mongodb', host, port, user: typeof entry.user === 'string' ? entry.user.trim() : '', database: typeof entry.database === 'string' ? entry.database.trim() : '' };
  if (entry.srv === true) profile.srv = true;
  if (profile.srv && host.includes(',')) return fail('a "srv" connection has one host name');
  const authSource = text(entry, 'authSource');
  if (authSource) profile.authSource = authSource;
  const replicaSet = text(entry, 'replicaSet');
  if (replicaSet) profile.replicaSet = replicaSet;
  if (entry.ssl !== undefined) {
    if (entry.ssl !== 'disable' && entry.ssl !== 'verify' && entry.ssl !== 'no-verify') return fail('"ssl" must be "disable", "verify" or "no-verify"');
    profile.ssl = entry.ssl;
  } else profile.ssl = profile.srv ? 'verify' : 'disable';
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
    if (profile.srv || host.includes(',')) return fail('an SSH tunnel leads to one host: it cannot be used with "srv" or several hosts');
  }
  if (entry.pageSize !== undefined) {
    if (typeof entry.pageSize !== 'number' || !Number.isInteger(entry.pageSize) || entry.pageSize < 5 || entry.pageSize > MAX_PAGE_SIZE) return fail(`"pageSize" must be a whole number from 5 to ${MAX_PAGE_SIZE}`);
    profile.pageSize = entry.pageSize;
  }
  return { ok: true, profile };
}

export function mongoToStored(p: MongoProfile): Record<string, unknown> {
  return {
    id: p.id,
    name: p.name,
    engine: 'mongodb',
    host: p.host,
    ...(p.srv ? { srv: true } : { port: p.port }),
    ...(p.user ? { user: p.user } : {}),
    ...(p.authSource ? { authSource: p.authSource } : {}),
    ...(p.database ? { database: p.database } : {}),
    ...(p.replicaSet ? { replicaSet: p.replicaSet } : {}),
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
    ...(p.pageSize && p.pageSize !== DEFAULT_PAGE_SIZE ? { pageSize: p.pageSize } : {}),
  };
}

/** True when two profiles reach the same server in the same way (what a change that needs no new connection leaves alone). */
export const sameMongoTarget = (a: MongoProfile, b: MongoProfile): boolean => {
  const target = (p: MongoProfile): string => JSON.stringify(mongoToStored({ ...p, id: '', name: '', database: '', readOnly: false, confirmWrites: false, environment: undefined, group: undefined, color: undefined, pageSize: undefined }));
  return target(a) === target(b);
};

export const describeMongo = (p: MongoProfile): string => `${p.srv ? 'srv:' : ''}${p.host}${p.srv || p.host.includes(',') ? '' : `:${p.port}`}${p.user ? ` as ${p.user}` : ''}`;

/** The hosts of a profile as a connection string wants them: `a:27017,b:27017`. */
export const hostList = (p: Pick<MongoProfile, 'host' | 'port' | 'srv'>): string =>
  p.srv
    ? p.host
    : p.host
        .split(',')
        .map((h) => h.trim())
        .filter(Boolean)
        .map((h) => (/:\d+$/.test(h) ? h : `${h}:${p.port}`))
        .join(',');

/** A `mongodb://` or `mongodb+srv://` URL as a draft of a profile (what the options it carries mean is only what DBX has a field for). */
export function parseMongoUrl(input: string): { ok: true; profile: MongoProfile; password: string } | { ok: false; error: string } {
  const m = /^(mongodb(?:\+srv)?):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^/?]+)(?:\/([^?]*))?(?:\?(.*))?$/i.exec(input.trim());
  if (!m) return { ok: false, error: 'It does not look like a MongoDB URL (expected mongodb://host:27017/database).' };
  const srv = m[1].toLowerCase() === 'mongodb+srv';
  const decode = (s: string | undefined): string => {
    try {
      return decodeURIComponent(s ?? '');
    } catch {
      return s ?? '';
    }
  };
  const hosts = m[4];
  if (srv && hosts.includes(',')) return { ok: false, error: 'A mongodb+srv:// URL has one host name.' };
  const query = new URLSearchParams(m[6] ?? '');
  let host = hosts;
  let port = DEFAULT_MONGO_PORT;
  if (!hosts.includes(',') && !srv) {
    const single = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hosts);
    if (!single) return { ok: false, error: 'The host or port in the URL is not valid.' };
    host = single[1].replace(/^\[|\]$/g, '');
    if (single[2]) port = Number(single[2]);
    if (port < 1 || port > 65535) return { ok: false, error: 'The port must be between 1 and 65535.' };
  }
  const tls = (query.get('tls') ?? query.get('ssl') ?? '').toLowerCase();
  const profile: MongoProfile = {
    id: '',
    name: '',
    engine: 'mongodb',
    host,
    port,
    ...(srv ? { srv: true } : {}),
    user: decode(m[2]),
    database: decode(m[5]),
    ssl: srv || tls === 'true' ? ((query.get('tlsAllowInvalidCertificates') ?? '').toLowerCase() === 'true' ? 'no-verify' : 'verify') : 'disable',
  };
  const authSource = query.get('authSource');
  if (authSource) profile.authSource = authSource;
  const replicaSet = query.get('replicaSet');
  if (replicaSet) profile.replicaSet = replicaSet;
  return { ok: true, profile, password: decode(m[3]) };
}
