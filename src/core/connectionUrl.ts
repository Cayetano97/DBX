import { tr } from '../shared/translate.ts';
import { DEFAULT_DATABASE, DEFAULT_PORT, DEFAULT_USER, SECURITY, type ConnectionProfile } from './profiles.ts';
import type { EngineKind, SslMode } from '../worker/protocol.ts';

export type UrlResult = { ok: true; profile: ConnectionProfile; password: string } | { ok: false; error: string };

const SCHEMES: Record<string, EngineKind> = {
  postgres: 'pg',
  postgresql: 'pg',
  pg: 'pg',
  mysql: 'mysql',
  mariadb: 'mysql',
  mssql: 'mssql',
  sqlserver: 'mssql',
  oracle: 'oracle',
  sqlite: 'sqlite',
  sqlite3: 'sqlite',
  file: 'sqlite',
};

const decode = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** The `key=value` pairs of a query string or of a JDBC-style `;key=value` list, with the keys in lower case. */
function pairs(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of text.split(/[&;]/)) {
    if (part === '') continue;
    const at = part.indexOf('=');
    const key = (at === -1 ? part : part.slice(0, at)).trim().toLowerCase();
    if (key) out.set(key, decode(at === -1 ? '' : part.slice(at + 1)).trim());
  }
  return out;
}

const truthy = (value: string | undefined): boolean | undefined => (value === undefined ? undefined : /^(1|true|yes|on|require|required)$/i.test(value) ? true : /^(0|false|no|off|disable|disabled)$/i.test(value) ? false : undefined);

/** libpq's `sslmode` and MySQL's `ssl-mode`, in DBX's three. A mode that asks for encryption without checking the certificate is "no-verify". */
function sslOf(options: Map<string, string>): SslMode | undefined {
  const mode = (options.get('sslmode') ?? options.get('ssl-mode') ?? options.get('ssl_mode') ?? '').toLowerCase();
  if (mode) {
    if (/^(disable|disabled)$/.test(mode)) return 'disable';
    if (/^(verify-ca|verify-full|verify_ca|verify_identity)$/.test(mode)) return 'verify';
    return 'no-verify'; // allow, prefer, require, preferred, required
  }
  const flag = truthy(options.get('ssl') ?? options.get('tls'));
  return flag === undefined ? undefined : flag ? 'verify' : 'disable';
}

/**
 * Reads a connection string as a draft of a connection, for the wizard to confirm: `postgresql://user:pass@host:5432/db?sslmode=require`,
 * the same for `mysql`, `mariadb`, `mssql` / `sqlserver` (also the `jdbc:` form with `;databaseName=…`) and `oracle`, and `sqlite:path`.
 * What the string does not say is left to the engine's defaults.
 */
export function parseConnectionUrl(input: string): UrlResult {
  let text = input.trim().replace(/^jdbc:/i, '');
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1].toLowerCase().replace(/\+.*$/, '');
  if (!scheme) return { ok: false, error: tr('It does not look like a connection string (expected something like postgresql://user@host/database).') };
  const engine = SCHEMES[scheme];
  if (!engine) return { ok: false, error: tr('"{0}" is not an engine DBX knows (postgresql, mysql, mariadb, sqlserver, oracle, sqlite).', scheme) };

  if (engine === 'sqlite') {
    let path = text.slice(text.indexOf(':') + 1).replace(/\?.*$/, '');
    if (path.startsWith('//')) path = path.slice(2);
    if (/^\/[a-z]:/i.test(path)) path = path.slice(1); // sqlite:///C:/data/app.db
    path = decode(path);
    if (path === '') return { ok: false, error: tr('The connection string has no file (sqlite:C:/data/app.db).') };
    return { ok: true, password: '', profile: { id: '', name: '', engine, host: '', port: 0, database: path, user: '' } };
  }

  // JDBC lists its properties after the host with semicolons; a URL's parser wants them as a query.
  const semicolon = text.indexOf(';');
  const properties = semicolon === -1 ? '' : text.slice(semicolon + 1);
  if (semicolon !== -1) text = text.slice(0, semicolon);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: tr('The connection string could not be read: check the host and the port.') };
  }
  const options = pairs(`${url.search.replace(/^\?/, '')}&${properties}`);
  const host = decode(url.hostname).replace(/^\[|\]$/g, '');
  if (host === '') return { ok: false, error: tr('The connection string has no host.') };
  const port = url.port === '' ? DEFAULT_PORT[engine] : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: tr('The port must be between 1 and 65535.') };

  // The database is the path (`/shop`), or a property for the JDBC form and for Oracle's `?service_name=`.
  const pathName = decode(url.pathname.replace(/^\/+/, ''));
  const database = pathName || options.get('databasename') || options.get('database') || options.get('service_name') || options.get('servicename') || DEFAULT_DATABASE[engine];
  const user = decode(url.username) || options.get('user') || options.get('username') || options.get('uid') || DEFAULT_USER[engine];
  const password = decode(url.password) || options.get('password') || options.get('pwd') || '';

  const profile: ConnectionProfile = { id: '', name: '', engine, host, port, database, user };
  if (SECURITY[engine] === 'ssl') {
    profile.ssl = sslOf(options) ?? (scheme === 'oracle' && /^tcps$/i.test(options.get('protocol') ?? '') ? 'verify' : 'disable');
    const ca = options.get('sslrootcert') ?? options.get('sslca') ?? options.get('ssl-ca');
    const cert = options.get('sslcert') ?? options.get('ssl-cert');
    const key = options.get('sslkey') ?? options.get('ssl-key');
    if (ca) profile.sslCa = ca;
    if (cert) profile.sslCert = cert;
    if (key) profile.sslKey = key;
  } else {
    profile.encrypt = truthy(options.get('encrypt')) ?? true;
    profile.trustServerCertificate = truthy(options.get('trustservercertificate')) ?? false;
  }
  return { ok: true, profile, password };
}
