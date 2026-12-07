import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConnectionUrl } from '../src/core/connectionUrl.ts';
import { isReadOnlyStatement } from '../src/sql/readOnly.ts';

function ok(url: string) {
  const r = parseConnectionUrl(url);
  assert.ok(r.ok, r.ok ? '' : r.error);
  return r;
}

test('a PostgreSQL URL gives host, port, database, user, password and the SSL mode', () => {
  const r = ok('postgresql://me:p%40ss%3Aword@db.example.com:6543/shop?sslmode=verify-full&sslrootcert=/etc/ca.pem');
  assert.deepEqual({ ...r.profile }, { id: '', name: '', engine: 'pg', host: 'db.example.com', port: 6543, database: 'shop', user: 'me', ssl: 'verify', sslCa: '/etc/ca.pem' });
  assert.equal(r.password, 'p@ss:word');
});

test('what the URL leaves out is the engine default', () => {
  const r = ok('postgres://db.example.com');
  assert.equal(r.profile.port, 5432);
  assert.equal(r.profile.database, 'postgres');
  assert.equal(r.profile.user, 'postgres');
  assert.equal(r.profile.ssl, 'disable');
  assert.equal(r.password, '');
});

test('sslmode require encrypts without checking, disable does not encrypt', () => {
  assert.equal(ok('postgres://u@h/d?sslmode=require').profile.ssl, 'no-verify');
  assert.equal(ok('postgres://u@h/d?sslmode=disable').profile.ssl, 'disable');
  assert.equal(ok('mysql://u@h/d?ssl-mode=VERIFY_IDENTITY').profile.ssl, 'verify');
  assert.equal(ok('mysql://u@h/d?ssl=true').profile.ssl, 'verify');
});

test('MySQL and MariaDB URLs are the same engine', () => {
  assert.equal(ok('mariadb://root@localhost/app').profile.engine, 'mysql');
  assert.equal(ok('mysql://root@localhost/app').profile.port, 3306);
});

test('SQL Server takes the URL form and the JDBC form', () => {
  const a = ok('sqlserver://sa:pw@sql.example.com:1444/Reports?encrypt=false&trustServerCertificate=true');
  assert.deepEqual({ encrypt: a.profile.encrypt, trust: a.profile.trustServerCertificate, db: a.profile.database, port: a.profile.port }, { encrypt: false, trust: true, db: 'Reports', port: 1444 });
  const b = ok('jdbc:sqlserver://sql.example.com:1433;databaseName=Sales;user=report;password=x;encrypt=true');
  assert.deepEqual({ db: b.profile.database, user: b.profile.user, host: b.profile.host, encrypt: b.profile.encrypt }, { db: 'Sales', user: 'report', host: 'sql.example.com', encrypt: true });
  assert.equal(b.password, 'x');
});

test('Oracle takes the service name from the path or from service_name', () => {
  assert.equal(ok('oracle://app:pw@db.example.com:1521/FREEPDB1').profile.database, 'FREEPDB1');
  assert.equal(ok('oracle://app@db.example.com?service_name=XEPDB1').profile.database, 'XEPDB1');
});

test('SQLite takes a path in the forms people write', () => {
  assert.equal(ok('sqlite:///C:/data/app.db').profile.database, 'C:/data/app.db');
  assert.equal(ok('sqlite:///var/data/app.db').profile.database, '/var/data/app.db');
  assert.equal(ok('sqlite:notes.db').profile.database, 'notes.db');
});

test('a string that is not a connection is refused with a reason', () => {
  for (const bad of ['', 'localhost:5432', 'redis://localhost', 'postgres://', 'postgres://h:99999/d', 'sqlite:']) {
    const r = parseConnectionUrl(bad);
    assert.equal(r.ok, false, bad);
  }
});

test('IPv6 hosts lose their brackets', () => {
  assert.equal(ok('postgres://u@[::1]:5432/d').profile.host, '::1');
});

test('queries are told from statements that change something', () => {
  for (const sql of ['select 1', '  -- hi\nSELECT * FROM t', '/* x */ with a as (select 1) select * from a', 'show tables', 'explain select 1', 'values (1)', 'set search_path = x', 'pragma table_info(t)'.replace('(t)', ''), "select 'delete from t'"]) {
    assert.equal(isReadOnlyStatement(sql), true, sql);
  }
  for (const sql of ['insert into t values (1)', 'update t set a = 1', 'delete from t', 'drop table t', 'with d as (delete from t returning *) select * from d', 'select * into copy from t', 'explain analyze delete from t', 'exec sp_x', 'call p()', 'create table t(a int)', 'truncate t', 'pragma journal_mode = wal', 'merge into t using s on 1=1 when matched then delete']) {
    assert.equal(isReadOnlyStatement(sql), false, sql);
  }
});
