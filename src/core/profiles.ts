import type { ConnectionConfig, EngineKind, SslMode } from '../worker/protocol.ts';
import { normalizeGroup } from './groups.ts';
import { tr } from '../shared/translate.ts';

export interface ConnectionProfile {
  id: string;
  name: string;
  engine: EngineKind;
  /** Empty for SQLite, which has a file instead of a server. */
  host: string;
  /** 0 for SQLite. */
  port: number;
  /** The database; for SQLite the path of the file, for Oracle the service name. */
  database: string;
  /** Empty for SQLite. */
  user: string;
  ssl?: SslMode; // postgres, mysql, oracle
  encrypt?: boolean; // sql server
  trustServerCertificate?: boolean; // sql server
  /** Files (PEM) for a server certificate that no public authority signed, and for a client certificate. PostgreSQL, MySQL / MariaDB and SQL Server (the authority only). */
  sslCa?: string;
  sslCert?: string;
  sslKey?: string;
  /** The viewer shows this connection's tables but does not let anyone change them. */
  readOnly?: boolean;
  /** A name for what this server is (`production`, `staging`…): shown next to the connection and in its SQL editors. */
  environment?: string;
  /** Tints the connection's icon, so a production server does not look like a test one. */
  color?: ProfileColor;
  /** Ask before anything that changes data or structure is sent: saving a table, applying a design, running a statement that is not a query. */
  confirmWrites?: boolean;
  /** Reach the server through an SSH server (a bastion). The password or passphrase is kept in the keychain. */
  ssh?: SshTunnel;
  /** Limits that replace the global settings for this connection only. */
  limits?: ConnectionLimits;
  /** How SQL editors on this connection commit: each statement as it ends (`auto`) or when told to (`manual`). The setting decides when this is not set. */
  transactions?: 'auto' | 'manual';
  /** The folder of the connection list this one is in (`Clients/Acme` for one inside another). */
  group?: string;
}

export const PROFILE_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'] as const;
export type ProfileColor = (typeof PROFILE_COLORS)[number];

/** What may be changed on a connection: anything, anything after being asked, or nothing. */
export type Safety = 'normal' | 'ask' | 'readonly';

/** A ready-made answer to "what kind of server is this?": the label, the color and the guards go together. */
export interface EnvironmentPreset {
  id: 'production' | 'production-readonly' | 'staging' | 'development';
  environment: string;
  color: ProfileColor;
  safety: Safety;
}

export const ENVIRONMENT_PRESETS: readonly EnvironmentPreset[] = [
  { id: 'production', environment: 'production', color: 'red', safety: 'ask' },
  { id: 'production-readonly', environment: 'production', color: 'red', safety: 'readonly' },
  { id: 'staging', environment: 'staging', color: 'orange', safety: 'ask' },
  { id: 'development', environment: 'development', color: 'green', safety: 'normal' },
];

/** The safety a profile has: read only wins over asking. */
export const safetyOf = (p: { readOnly?: boolean; confirmWrites?: boolean }): Safety => (p.readOnly ? 'readonly' : p.confirmWrites ? 'ask' : 'normal');

/** The preset that says exactly what these fields say, if there is one. */
export function presetOf(p: { environment?: string; color?: string; readOnly?: boolean; confirmWrites?: boolean }): EnvironmentPreset | undefined {
  return ENVIRONMENT_PRESETS.find((preset) => preset.environment === p.environment && preset.color === p.color && preset.safety === safetyOf(p));
}

export interface SshTunnel {
  host: string;
  port: number;
  user: string;
  /** Path of a private key file; without one the password saved for the tunnel is used. */
  privateKey?: string;
}

/** What `dbx.connections[].limits` may hold: each one replaces the setting of the same name, for this connection. */
export interface ConnectionLimits {
  /** Seconds to wait for the connection to open. */
  timeoutSeconds?: number;
  /** Seconds a query in a SQL editor may run before it is stopped. */
  queryTimeoutSeconds?: number;
  maxRows?: number;
  maxResultMB?: number;
  maxCellChars?: number;
}

/** The contents of the certificate files of a profile. */
export interface TlsFiles {
  ca?: string;
  cert?: string;
  key?: string;
}

export const ENGINE_LABEL: Record<EngineKind, string> = { pg: 'PostgreSQL', mssql: 'SQL Server', mysql: 'MySQL / MariaDB', sqlite: 'SQLite', oracle: 'Oracle' };
export const DEFAULT_PORT: Record<EngineKind, number> = { pg: 5432, mssql: 1433, mysql: 3306, sqlite: 0, oracle: 1521 };
export const DEFAULT_DATABASE: Record<EngineKind, string> = { pg: 'postgres', mssql: 'master', mysql: 'mysql', sqlite: '', oracle: 'FREEPDB1' };
export const DEFAULT_USER: Record<EngineKind, string> = { pg: 'postgres', mssql: 'sa', mysql: 'root', sqlite: '', oracle: 'system' };

/** How a connection to the engine is secured: SSL modes, SQL Server's own two switches, or not at all (a file). */
export type SecurityKind = 'ssl' | 'encrypt' | 'none';
export const SECURITY: Record<EngineKind, SecurityKind> = { pg: 'ssl', mssql: 'encrypt', mysql: 'ssl', sqlite: 'none', oracle: 'ssl' };

/** The engines that reach a server (with a host, a port, a user and a password) rather than open a file. */
export const isServerEngine = (engine: EngineKind): boolean => engine !== 'sqlite';

/** What the third word of the question about the database means for the engine. */
export const DATABASE_LABEL: Record<EngineKind, string> = { pg: 'Database name', mssql: 'Database name', mysql: 'Database (schema) name', sqlite: 'Path of the database file', oracle: 'Service name (for example FREEPDB1 or XEPDB1)' };

const ENGINE_ALIASES: Record<string, EngineKind> = {
  pg: 'pg',
  postgres: 'pg',
  postgresql: 'pg',
  mssql: 'mssql',
  sqlserver: 'mssql',
  mysql: 'mysql',
  mariadb: 'mysql',
  sqlite: 'sqlite',
  sqlite3: 'sqlite',
  oracle: 'oracle',
  oracledb: 'oracle',
};
const SSL_MODES: readonly SslMode[] = ['disable', 'verify', 'no-verify'];

export type ParseResult = { ok: true; profile: ConnectionProfile } | { ok: false; error: string };

function text(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

const positive = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined);

// The fields every engine takes, read from hand-edited JSON. Returns the problem, if there is one.
function readExtras(entry: Record<string, unknown>, profile: ConnectionProfile): string | undefined {
  if (entry.readOnly === true) profile.readOnly = true;
  if (entry.confirmWrites === true) profile.confirmWrites = true;
  if (entry.transactions === 'auto' || entry.transactions === 'manual') profile.transactions = entry.transactions;
  const environment = text(entry, 'environment');
  if (environment) profile.environment = environment.slice(0, 40);
  const group = normalizeGroup(entry.group);
  if (group) profile.group = group;
  if (entry.color !== undefined) {
    if (!PROFILE_COLORS.includes(entry.color as ProfileColor)) return tr('"color" must be one of {0}', PROFILE_COLORS.join(', '));
    profile.color = entry.color as ProfileColor;
  }
  const raw = entry.limits;
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const limits: ConnectionLimits = {};
    for (const key of ['timeoutSeconds', 'queryTimeoutSeconds', 'maxRows', 'maxResultMB', 'maxCellChars'] as const) {
      const value = positive((raw as Record<string, unknown>)[key]);
      if (value !== undefined) limits[key] = value;
    }
    if (Object.keys(limits).length > 0) profile.limits = limits;
  }
  return undefined;
}

// Validates one entry of the `dbx.connections` setting. Hand-edited JSON is the main source of bad input.
export function parseProfile(raw: unknown): ParseResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: tr('not an object') };
  const entry = raw as Record<string, unknown>;
  const label = text(entry, 'name') ?? tr('(unnamed)');
  const fail = (error: string): ParseResult => ({ ok: false, error: `${label}: ${error}` });

  const name = text(entry, 'name');
  if (!name) return fail(tr('missing "name"'));
  const engine = ENGINE_ALIASES[String(entry.engine ?? '').toLowerCase()];
  if (!engine) return fail(tr('"engine" must be "pg", "mssql", "mysql", "sqlite" or "oracle"'));
  const database = text(entry, 'database');
  if (!database) return fail(engine === 'sqlite' ? tr('missing "database" (the path of the file)') : tr('missing "database"'));
  if (engine === 'sqlite') {
    const profile: ConnectionProfile = { id: text(entry, 'id') ?? name, name, engine, host: '', port: 0, database, user: '' };
    const bad = readExtras(entry, profile);
    return bad ? fail(bad) : { ok: true, profile };
  }
  const host = text(entry, 'host');
  if (!host) return fail(tr('missing "host"'));
  const port = entry.port === undefined ? DEFAULT_PORT[engine] : entry.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return fail(tr('"port" must be an integer between 1 and 65535'));
  const user = text(entry, 'user');
  if (!user) return fail(tr('missing "user"'));

  const profile: ConnectionProfile = { id: text(entry, 'id') ?? name, name, engine, host, port, database, user };
  if (SECURITY[engine] === 'ssl') {
    const ssl = entry.ssl === undefined ? 'disable' : entry.ssl;
    if (!SSL_MODES.includes(ssl as SslMode)) return fail(tr('"ssl" must be "disable", "verify" or "no-verify"'));
    profile.ssl = ssl as SslMode;
  } else {
    profile.encrypt = typeof entry.encrypt === 'boolean' ? entry.encrypt : true;
    profile.trustServerCertificate = typeof entry.trustServerCertificate === 'boolean' ? entry.trustServerCertificate : false;
  }
  for (const key of ['sslCa', 'sslCert', 'sslKey'] as const) {
    const path = text(entry, key);
    if (path) profile[key] = path;
  }
  const ssh = entry.ssh;
  if (ssh !== undefined) {
    if (typeof ssh !== 'object' || ssh === null || Array.isArray(ssh)) return fail('"ssh" must be an object with "host" and "user"');
    const s = ssh as Record<string, unknown>;
    const sshHost = text(s, 'host');
    const sshUser = text(s, 'user');
    if (!sshHost || !sshUser) return fail(tr('"ssh" needs "host" and "user"'));
    const sshPort = s.port === undefined ? 22 : s.port;
    if (typeof sshPort !== 'number' || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) return fail(tr('"ssh.port" must be an integer between 1 and 65535'));
    const privateKey = text(s, 'privateKey');
    profile.ssh = { host: sshHost, port: sshPort, user: sshUser, ...(privateKey ? { privateKey } : {}) };
  }
  const bad = readExtras(entry, profile);
  return bad ? fail(bad) : { ok: true, profile };
}

// What gets written back to settings: only the fields that mean something for the engine.
export function toStored(profile: ConnectionProfile): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  if (profile.readOnly) extras.readOnly = true;
  if (profile.confirmWrites) extras.confirmWrites = true;
  if (profile.transactions) extras.transactions = profile.transactions;
  if (profile.environment) extras.environment = profile.environment;
  if (profile.group) extras.group = profile.group;
  if (profile.color) extras.color = profile.color;
  if (profile.limits && Object.keys(profile.limits).length > 0) extras.limits = { ...profile.limits };
  if (profile.engine === 'sqlite') return { id: profile.id, name: profile.name, engine: profile.engine, database: profile.database, ...extras };
  const base = { id: profile.id, name: profile.name, engine: profile.engine, host: profile.host, port: profile.port, database: profile.database, user: profile.user };
  const tls: Record<string, unknown> = {};
  if (profile.sslCa) tls.sslCa = profile.sslCa;
  if (profile.sslCert) tls.sslCert = profile.sslCert;
  if (profile.sslKey) tls.sslKey = profile.sslKey;
  const ssh = profile.ssh;
  const tunnel = ssh ? { ssh: { host: ssh.host, port: ssh.port, user: ssh.user, ...(ssh.privateKey ? { privateKey: ssh.privateKey } : {}) } } : {};
  return SECURITY[profile.engine] === 'ssl'
    ? { ...base, ssl: profile.ssl ?? 'disable', ...tls, ...tunnel, ...extras }
    : { ...base, encrypt: profile.encrypt ?? true, trustServerCertificate: profile.trustServerCertificate ?? false, ...tls, ...tunnel, ...extras };
}

/** What the data worker needs. `extra` carries what has to be read or set up first: the certificate files, and the local end of an SSH tunnel. */
export function toConfig(profile: ConnectionProfile, password: string, connectTimeoutMs: number, extra: { tls?: TlsFiles; via?: { host: string; port: number } } = {}): ConnectionConfig {
  const own = profile.limits?.timeoutSeconds;
  return {
    engine: profile.engine,
    host: extra.via?.host ?? profile.host,
    port: extra.via?.port ?? profile.port,
    user: profile.user,
    password,
    database: profile.database,
    ssl: profile.ssl,
    encrypt: profile.encrypt,
    trustServerCertificate: profile.trustServerCertificate,
    connectTimeoutMs: own ? own * 1000 : connectTimeoutMs,
    ...(extra.tls && (extra.tls.ca || extra.tls.cert || extra.tls.key) ? { tls: extra.tls } : {}),
    // The certificate is the server's, not the tunnel's end: its name is checked against the real host.
    ...(extra.via ? { serverName: profile.host } : {}),
  };
}

// True when the two profiles reach the same server with the same credentials, so an open connection can stay
// (what the viewer is allowed to do with it, and how it is shown, does not matter here).
export function sameTarget(a: ConnectionProfile, b: ConnectionProfile): boolean {
  const target = (p: ConnectionProfile): string => JSON.stringify(toStored({ ...p, name: '', readOnly: false, confirmWrites: false, transactions: undefined, environment: undefined, group: undefined, color: undefined, limits: undefined }));
  return target(a) === target(b);
}

export function newId(): string {
  return crypto.randomUUID().slice(0, 8);
}

/** The last part of a path, whichever way its separators go. */
export const fileName = (path: string): string => path.split(/[\\/]/).filter((part) => part !== '').pop() ?? path;

/** Where the connection goes, for a list or a tooltip: `host:port` for a server, the file for SQLite. */
export const describeTarget = (profile: Pick<ConnectionProfile, 'engine' | 'host' | 'port' | 'database'>): string => (profile.engine === 'sqlite' ? profile.database : `${profile.host}:${profile.port}`);

/** The longer form, with the database and the user: `app @ db.example.com:5432 as me`. */
export function describeConnection(profile: ConnectionProfile): string {
  if (profile.engine === 'sqlite') return profile.database;
  return `${profile.host}:${profile.port}/${profile.database} as ${profile.user}`;
}

export function defaultName(engine: EngineKind, host: string, database: string): string {
  if (engine === 'sqlite') return `${fileName(database)} (SQLite)`;
  const suffix = engine === 'pg' ? '' : engine === 'mssql' ? ' (SQL Server)' : engine === 'mysql' ? ' (MySQL)' : ' (Oracle)';
  return `${database} @ ${host}${suffix}`;
}

export function uniqueName(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(name)) return name;
  for (let i = 2; ; i++) if (!used.has(`${name} (${i})`)) return `${name} (${i})`;
}

export function validateRequired(label: string): (value: string) => string | undefined {
  return (value) => (value.trim() === '' ? tr('{0} is required', tr(label)) : undefined);
}

export function validatePort(value: string): string | undefined {
  const port = Number(value);
  return /^\d+$/.test(value.trim()) && port >= 1 && port <= 65535 ? undefined : 'Enter a port between 1 and 65535';
}
