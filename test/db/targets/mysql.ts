// The MySQL 8.4 and MariaDB 11.4 dev databases as test targets (dev/docker-compose.yml, profiles `mysql` and `mariadb`), and MySQL 8.0 and MariaDB 10.11 (profile `legacy`). Each is a target
// when its container answers; the fixtures (dev/sql/mysql-*.sql) are made here when they are missing, so that the suites need no setup.
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import mysql from 'mysql2';
import { connectMysql, castValue } from '../../../src/worker/mysqlConnection.ts';
import type { ConnectionConfig } from '../../../src/worker/protocol.ts';
import type { Raw, Target } from '../helpers.ts';

/** A plain connection for tests to set up data and to look at the database without going through the code under test. */
export async function rawMysql(config: ConnectionConfig, multipleStatements = false): Promise<Raw> {
  const connection = mysql.createConnection({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    charset: 'utf8mb4',
    multipleStatements,
    rowsAsArray: true,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    jsonStrings: true,
    typeCast: castValue as never,
  });
  connection.on('error', () => {});
  await new Promise<void>((resolve, reject) => connection.connect((err) => (err ? reject(err) : resolve())));
  return {
    run: (sql, params) =>
      new Promise<void>((resolve, reject) => {
        connection.query({ sql, values: params }, (err) => (err ? reject(err) : resolve()));
      }),
    rows: (sql) =>
      new Promise((resolve, reject) => {
        connection.query({ sql }, (err, result) => (err ? reject(err) : resolve(Array.isArray(result) ? (result as unknown as (string | null)[][]) : [])));
      }),
    close: () => new Promise<void>((resolve) => connection.end(() => resolve())),
  };
}

function reachable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port, timeout: 1500 });
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => (socket.destroy(), resolve(false)));
  });
}

const sqlFile = (name: string): string => readFileSync(new URL(`../../../dev/sql/${name}`, import.meta.url), 'utf8');

/**
 * Makes `edge` and `dbx.bench_rows` when they are not there. The suites are separate processes that start together, so the first one to
 * get the server's lock does it and the others wait for it and find the work done.
 */
async function ensureFixtures(config: ConnectionConfig): Promise<void> {
  const raw = await rawMysql(config, true);
  try {
    await raw.rows("SELECT GET_LOCK('dbx_fixtures', 1800)");
    const edge = await raw.rows("SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'edge' AND table_name = 'v_composite'");
    if (edge[0][0] === '0') await raw.run(sqlFile('mysql-edge-cases.sql'));
    const bench = await raw.rows("SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'dbx' AND table_name = 'bench_rows'");
    if (bench[0][0] === '0' || (await raw.rows('SELECT COUNT(*) FROM dbx.bench_rows'))[0][0] !== '300000') await raw.run(sqlFile('mysql-seed.sql'));
    await raw.rows("SELECT RELEASE_LOCK('dbx_fixtures')");
  } finally {
    await raw.close();
  }
}

const quoted = (text: string) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;

// The tables of sandbox.ts, in MySQL's SQL. A database is the schema; the read-only login may read all of it.
const sandboxSql = (password: string): string[] => [
  'DROP DATABASE IF EXISTS sandbox',
  'CREATE DATABASE sandbox CHARACTER SET utf8mb4',
  `CREATE TABLE sandbox.items (
     id int NOT NULL AUTO_INCREMENT PRIMARY KEY,
     name varchar(100) NOT NULL DEFAULT 'unnamed', qty int NULL, price decimal(10,2) NULL, active tinyint(1) NULL DEFAULT 1,
     born date NULL, seen datetime(3) NULL, uid char(36) NULL, doc json NULL, blob_col blob NULL,
     note varchar(10) NULL, ch char(5) NULL, flag bit(1) NULL, big bigint NULL)`,
  `INSERT INTO sandbox.items (name, qty, price, active, born, seen, uid, doc, blob_col, note, ch, flag, big) VALUES
     ('alpha', 10, 1.50, 1, '2024-01-01', '2024-01-01 10:00:00', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{"a": 1}', 0xCAFE, 'n1', 'c1', b'1', 9007199254740993),
     ('beta', 20, 2.50, 0, '2024-02-02', '2024-02-02 11:30:15', 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22', '{"b": 2}', 0xBEEF, 'n2', 'c2', b'0', 9007199254740992),
     ('gamma', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
     ('delta', 40, 4.00, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
     ('epsilon', 50, 5.50, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
  'CREATE TABLE sandbox.pairs (a int NOT NULL, b varchar(20) NOT NULL, val varchar(20) NULL, PRIMARY KEY (a, b))',
  "INSERT INTO sandbox.pairs VALUES (1, 'x', 'one-x'), (1, 'y', 'one-y'), (2, 'x', 'two-x')",
  'CREATE TABLE sandbox.codes (code varchar(20) NOT NULL PRIMARY KEY, n int NULL)',
  "INSERT INTO sandbox.codes VALUES ('A1', 1), ('B2', 2)",
  'CREATE TABLE sandbox.checks (id int NOT NULL PRIMARY KEY, name varchar(50) NULL UNIQUE, qty int NULL, CONSTRAINT checks_qty CHECK (qty > 0))',
  "INSERT INTO sandbox.checks VALUES (1, 'one', 1), (2, 'two', 2)",
  'CREATE TABLE sandbox.kids (id int NOT NULL PRIMARY KEY, item_id int NULL, CONSTRAINT kids_item FOREIGN KEY (item_id) REFERENCES sandbox.items (id))',
  'INSERT INTO sandbox.kids VALUES (1, 1)',
  'CREATE TABLE sandbox.gen (id int NOT NULL PRIMARY KEY, a int NULL, b int NULL, total int AS (a + b) STORED, virt int AS (a * 2) VIRTUAL, ident int NOT NULL AUTO_INCREMENT UNIQUE)',
  'INSERT INTO sandbox.gen (id, a, b) VALUES (1, 1, 2)',
  'CREATE TABLE sandbox.floatkey (f double NOT NULL PRIMARY KEY, v varchar(10) NULL)',
  "INSERT INTO sandbox.floatkey VALUES (1.5, 'a')",
  'CREATE TABLE sandbox.nokey (a int NULL, b varchar(10) NULL)',
  "INSERT INTO sandbox.nokey VALUES (1, 'x')",
  'CREATE TABLE sandbox.bigkey (id bigint unsigned NOT NULL PRIMARY KEY, v varchar(10) NULL)',
  "INSERT INTO sandbox.bigkey VALUES (9007199254740992, 'a'), (9007199254740993, 'b')",
  `CREATE USER IF NOT EXISTS 'dbx_ro'@'%' IDENTIFIED BY ${quoted(password)}`,
  "GRANT SELECT ON sandbox.* TO 'dbx_ro'@'%'",
];

function target(name: 'mysql' | 'mariadb' | 'mysql 8.0' | 'mariadb 10.11', port: number, password: string): Target {
  const config: ConnectionConfig = { engine: 'mysql', host: '127.0.0.1', port, user: 'root', password, database: 'dbx', ssl: 'disable' };
  return {
    name,
    engine: 'mysql',
    schema: 'dbx',
    edge: 'edge',
    sandbox: 'sandbox',
    ddl: true,
    password,
    sandboxKit: {
      async reset(raw) {
        for (const sql of sandboxSql(password)) await raw.run(sql);
      },
      async drop(raw) {
        await raw.run('DROP DATABASE IF EXISTS sandbox');
      },
    },
    config,
    open: () => connectMysql(config),
    // the read-only login only reaches the sandbox
    openAs: (user) => connectMysql({ ...config, user, database: 'sandbox' }),
    raw: () => rawMysql(config),
  };
}

export async function mysqlTargets(env: Record<string, string>): Promise<Target[]> {
  const password = env.DBX_MYSQL_PASSWORD;
  if (!password) return [];
  const found: Target[] = [];
  for (const [name, port] of [['mysql', 43306], ['mariadb', 43307], ['mysql 8.0', 43308], ['mariadb 10.11', 43309]] as const) {
    if (!(await reachable(port))) continue;
    const t = target(name, port, password);
    await ensureFixtures({ engine: 'mysql', host: '127.0.0.1', port, user: 'root', password, database: 'dbx' });
    found.push(t);
  }
  return found;
}
