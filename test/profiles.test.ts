import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  defaultName,
  describeConnection,
  describeTarget,
  parseProfile,
  sameTarget,
  toConfig,
  toStored,
  uniqueName,
  validatePort,
  type ConnectionProfile,
} from '../src/core/profiles.ts';

const pg = { name: 'local pg', engine: 'pg', host: 'localhost', database: 'app', user: 'me' };
const mssql = { name: 'local sql', engine: 'mssql', host: 'localhost', database: 'master', user: 'sa' };

function parsed(raw: unknown): ConnectionProfile {
  const result = parseProfile(raw);
  assert.ok(result.ok, result.ok ? '' : result.error);
  return result.profile;
}

test('fills engine defaults for PostgreSQL and SQL Server', () => {
  assert.deepEqual(parsed(pg), { ...pg, id: 'local pg', port: 5432, ssl: 'disable' });
  assert.deepEqual(parsed(mssql), { ...mssql, id: 'local sql', port: 1433, encrypt: true, trustServerCertificate: false });
});

test('accepts engine aliases and keeps an explicit id', () => {
  assert.equal(parsed({ ...pg, engine: 'PostgreSQL', id: 'abc' }).engine, 'pg');
  assert.equal(parsed({ ...pg, engine: 'postgres', id: 'abc' }).id, 'abc');
  assert.equal(parsed({ ...mssql, engine: 'SqlServer' }).engine, 'mssql');
});

test('rejects malformed entries with a message naming the connection', () => {
  const bad: [unknown, RegExp][] = [
    [null, /not an object/],
    [{ ...pg, name: '' }, /missing "name"/],
    [{ ...pg, engine: 'db2' }, /"engine"/],
    [{ ...pg, host: ' ' }, /missing "host"/],
    [{ ...pg, port: 0 }, /"port"/],
    [{ ...pg, port: 70000 }, /"port"/],
    [{ ...pg, port: 1.5 }, /"port"/],
    [{ ...pg, port: '5432' }, /"port"/],
    [{ ...pg, database: undefined }, /missing "database"/],
    [{ ...pg, user: undefined }, /missing "user"/],
    [{ ...pg, ssl: 'maybe' }, /"ssl"/],
  ];
  for (const [raw, pattern] of bad) {
    const result = parseProfile(raw);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, pattern);
  }
  const named = parseProfile({ ...pg, port: 0 });
  if (!named.ok) assert.match(named.error, /^local pg:/);
});

test('stored form round-trips and only carries engine-specific fields', () => {
  for (const raw of [pg, mssql]) {
    const profile = parsed(raw);
    assert.deepEqual(parsed(toStored(profile)), profile);
  }
  assert.equal('encrypt' in toStored(parsed(pg)), false);
  assert.equal('ssl' in toStored(parsed(mssql)), false);
});

test('sameTarget ignores the display name but notices anything that changes the connection', () => {
  const base = parsed({ ...pg, port: 5432 });
  assert.equal(sameTarget(base, { ...base, name: 'renamed' }), true);
  for (const change of [{ host: 'other' }, { port: 5433 }, { database: 'x' }, { user: 'you' }, { ssl: 'verify' as const }]) {
    assert.equal(sameTarget(base, { ...base, ...change }), false, JSON.stringify(change));
  }
  const sql = parsed(mssql);
  assert.equal(sameTarget(sql, { ...sql, trustServerCertificate: true }), false);
});

test('toConfig carries the password and timeout without touching the profile', () => {
  const profile = parsed(mssql);
  const config = toConfig(profile, 's3cret', 5000);
  assert.equal(config.password, 's3cret');
  assert.equal(config.connectTimeoutMs, 5000);
  assert.equal('password' in profile, false);
});

test('uniqueName appends the first free counter', () => {
  assert.equal(uniqueName('db', []), 'db');
  assert.equal(uniqueName('db', ['db']), 'db (2)');
  assert.equal(uniqueName('db', ['db', 'db (2)', 'db (3)']), 'db (4)');
});

test('validatePort accepts 1-65535 only', () => {
  for (const ok of ['1', '5432', '65535', ' 80 ']) assert.equal(validatePort(ok), undefined, ok);
  for (const bad of ['', '0', '65536', '-1', '12a', '1.5']) assert.notEqual(validatePort(bad), undefined, bad);
});

const mysql = { name: 'local mysql', engine: 'mysql', host: 'localhost', database: 'app', user: 'root' };
const oracle = { name: 'local oracle', engine: 'oracle', host: 'localhost', database: 'FREEPDB1', user: 'system' };
const sqlite = { name: 'notes', engine: 'sqlite', database: String.raw`C:\data\notes.db` };

test('fills the defaults of MySQL, Oracle and SQLite', () => {
  assert.deepEqual(parsed(mysql), { ...mysql, id: 'local mysql', port: 3306, ssl: 'disable' });
  assert.deepEqual(parsed(oracle), { ...oracle, id: 'local oracle', port: 1521, ssl: 'disable' });
  assert.deepEqual(parsed(sqlite), { ...sqlite, id: 'notes', host: '', port: 0, user: '' });
});

test('MariaDB, sqlite3 and oracledb are names for the same engines', () => {
  assert.equal(parsed({ ...mysql, engine: 'MariaDB' }).engine, 'mysql');
  assert.equal(parsed({ ...sqlite, engine: 'SQLite3' }).engine, 'sqlite');
  assert.equal(parsed({ ...oracle, engine: 'OracleDB' }).engine, 'oracle');
});

test('a SQLite connection needs only a file; the others still need a server and a user', () => {
  assert.equal(parseProfile({ name: 'x', engine: 'sqlite' }).ok, false);
  assert.match((parseProfile({ name: 'x', engine: 'sqlite' }) as { error: string }).error, /path of the file/);
  assert.equal(parseProfile({ ...mysql, user: undefined }).ok, false);
  assert.equal(parseProfile({ ...oracle, host: undefined }).ok, false);
  assert.equal(parseProfile({ ...mysql, ssl: 'maybe' }).ok, false);
});

test('stored form of the new engines round-trips and carries only their own fields', () => {
  for (const raw of [mysql, oracle, sqlite]) {
    const profile = parsed(raw);
    assert.deepEqual(parsed(toStored(profile)), profile);
  }
  assert.deepEqual(Object.keys(toStored(parsed(sqlite))).sort(), ['database', 'engine', 'id', 'name']);
  assert.equal('encrypt' in toStored(parsed(mysql)), false);
  assert.equal(toStored({ ...parsed(sqlite), readOnly: true }).readOnly, true);
});

test('describing where a connection goes, and naming it', () => {
  assert.equal(describeTarget(parsed(pg)), 'localhost:5432');
  assert.equal(describeTarget(parsed(sqlite)), String.raw`C:\data\notes.db`);
  assert.equal(describeConnection(parsed(mysql)), 'localhost:3306/app as root');
  assert.equal(describeConnection(parsed(sqlite)), String.raw`C:\data\notes.db`);
  assert.equal(defaultName('sqlite', '', String.raw`C:\data\notes.db`), 'notes.db (SQLite)');
  assert.equal(defaultName('sqlite', '', '/home/me/data/notes.db'), 'notes.db (SQLite)');
  assert.equal(defaultName('mysql', 'db', 'app'), 'app @ db (MySQL)');
  assert.equal(defaultName('oracle', 'db', 'XEPDB1'), 'XEPDB1 @ db (Oracle)');
  assert.equal(defaultName('pg', 'db', 'app'), 'app @ db');
});
