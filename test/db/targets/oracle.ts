// The Oracle Free dev database as a test target (dev/docker-compose.yml, profile `oracle`, service FREEPDB1 on 127.0.0.1:41521). The tests
// connect as DBX (the image's app user, given the ANY privileges here: a development login) and look at the fixtures of the users EDGE and
// SANDBOX, which are made through SYSTEM when they are missing. DBX_RO is the login that may only read the sandbox.
import { connect } from 'node:net';
import oracledb, { type FetchTypeHandler } from 'oracledb';
import { connectOracle, toCell } from '../../../src/worker/oracleConnection.ts';
import { SESSION_SETTINGS } from '../../../src/worker/oracleSql.ts';
import type { ConnectionConfig } from '../../../src/worker/protocol.ts';
import type { Raw, Target } from '../helpers.ts';

/** The Oracle databases of the dev setup: Free 23ai (profile `oracle`) and XE 21c (profile `legacy`), each with the service of its pluggable database. */
const SERVERS = [
  { name: 'oracle', port: 41521, service: 'FREEPDB1' },
  { name: 'oracle 21c', port: 41522, service: 'XEPDB1' },
] as const;
type Server = (typeof SERVERS)[number];

/** A plain connection for tests to set up data and to look at the database without going through the code under test. */
export async function rawOracle(user: string, password: string, server: Server = SERVERS[0]): Promise<Raw> {
  const connection = await oracledb.getConnection({ user, password, connectString: `127.0.0.1:${server.port}/${server.service}` });
  await connection.execute(SESSION_SETTINGS);
  const asText: FetchTypeHandler = (m) =>
    [oracledb.DB_TYPE_NUMBER.num, oracledb.DB_TYPE_DATE.num, oracledb.DB_TYPE_TIMESTAMP.num, oracledb.DB_TYPE_TIMESTAMP_TZ.num, oracledb.DB_TYPE_CLOB.num].includes(m.dbType.num) ? { type: oracledb.DB_TYPE_VARCHAR } : undefined;
  return {
    async run(sql, params = []) {
      // (a statement that starts with /*nocommit*/ leaves its transaction open: a test holds a lock that way)
      const hold = sql.startsWith('/*nocommit*/');
      const body = hold ? sql.slice('/*nocommit*/'.length) : sql;
      // (a PL/SQL block ends with its own semicolon; a plain statement must not)
      const text = /^\s*(begin|declare|create\s+(or\s+replace\s+)?(function|procedure|package|trigger|type))\b/i.test(body) ? body : body.trim().replace(/;$/, '');
      await connection.execute(text, params, { autoCommit: !hold });
    },
    async rows(sql) {
      const res = await connection.execute(sql.trim().replace(/;$/, ''), [], { outFormat: oracledb.OUT_FORMAT_ARRAY, fetchTypeHandler: asText });
      return (res.rows ?? []).map((row) => row.map(toCell));
    },
    async close() {
      await connection.close().catch(() => {});
    },
  };
}

function reachable(server: Server): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port: server.port, timeout: 1500 });
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => (socket.destroy(), resolve(false)));
  });
}

const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** Ignores the error that says the thing is already there (or not there), for statements that have no IF [NOT] EXISTS before 23ai. */
const attempt = async (raw: Raw, sql: string): Promise<void> => {
  try {
    await raw.run(sql);
  } catch (err) {
    if (!/ORA-(01920|00955|01918|00942|01435|04043|01921|00959|02289|04080|01917)/.test(String(err))) throw err;
  }
};

/** The fixtures of dev/sql/mysql-edge-cases.sql, in Oracle's SQL: the same tables and the same closed-form data, as the user EDGE. */
const edgeSql = (): string[] => [
  `CREATE TABLE EDGE.composite_pk (tenant NUMBER(10) NOT NULL, region VARCHAR2(10) NOT NULL, seq NUMBER(10) NOT NULL, payload VARCHAR2(40), CONSTRAINT composite_pk_pk PRIMARY KEY (tenant, region, seq))`,
  `INSERT INTO EDGE.composite_pk
     SELECT TRUNC((n - 1) / 10000) + 1,
            CASE TRUNC(MOD(n - 1, 10000) / 2000) WHEN 0 THEN 'af' WHEN 1 THEN 'ap' WHEN 2 THEN 'eu' WHEN 3 THEN 'sa' ELSE 'us' END,
            MOD(n - 1, 2000) + 1,
            'p' || (TRUNC((n - 1) / 10000) + 1) || CASE TRUNC(MOD(n - 1, 10000) / 2000) WHEN 0 THEN 'af' WHEN 1 THEN 'ap' WHEN 2 THEN 'eu' WHEN 3 THEN 'sa' ELSE 'us' END || (MOD(n - 1, 2000) + 1)
     FROM (SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 200000)`,
  'CREATE TABLE EDGE.no_key (a NUMBER(10), b VARCHAR2(10))',
  `INSERT INTO EDGE.no_key SELECT LEVEL, 'v' || LEVEL FROM dual CONNECT BY LEVEL <= 1000`,
  'CREATE TABLE EDGE.unique_only (code VARCHAR2(20) NOT NULL, label VARCHAR2(40), n NUMBER(10))',
  'CREATE UNIQUE INDEX EDGE.unique_only_code ON EDGE.unique_only (code)',
  `INSERT INTO EDGE.unique_only SELECT 'c' || LPAD(LEVEL, 6, '0'), 'label ' || LEVEL, LEVEL FROM dual CONNECT BY LEVEL <= 30000`,
  'CREATE TABLE EDGE.gappy (id NUMBER(19) PRIMARY KEY, v VARCHAR2(40))',
  `INSERT INTO EDGE.gappy SELECT LEVEL * 7, 'v' || LEVEL FROM dual CONNECT BY LEVEL <= 30000`,
  'CREATE TABLE EDGE.text_key (code VARCHAR2(40) PRIMARY KEY, n NUMBER(10))',
  `INSERT INTO EDGE.text_key SELECT 'K' || LOWER(RAWTOHEX(STANDARD_HASH(TO_CHAR(LEVEL), 'MD5'))), LEVEL FROM dual CONNECT BY LEVEL <= 20000`,
  'CREATE TABLE EDGE."My Table" ("Weird Col" NUMBER(10) PRIMARY KEY, "select" VARCHAR2(40), "order" NUMBER(10))',
  `INSERT INTO EDGE."My Table" VALUES (1, 'a', 2)`,
  `CREATE TABLE EDGE.types_zoo (id NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, n NUMBER(30,10), i8 NUMBER(19), f4 BINARY_FLOAT, f8 BINARY_DOUBLE, d DATE, ts TIMESTAMP(6), tstz TIMESTAMP(6) WITH TIME ZONE,
     bytes RAW(100), txt CLOB, vc VARCHAR2(20 CHAR), ch CHAR(5), j VARCHAR2(100), iv INTERVAL DAY(2) TO SECOND(6), nvc NVARCHAR2(20))`,
  `INSERT INTO EDGE.types_zoo (n, i8, f4, f8, d, ts, tstz, bytes, txt, vc, ch, j, iv, nvc) VALUES
     (3.5, 9223372036854775807, 1.25, 2.5, DATE '2024-02-29', TIMESTAMP '2024-02-29 13:45:10.123456', TIMESTAMP '2024-02-29 13:45:10.123456 +02:00', HEXTORAW('DEADBEEF'), 'plain text', 'varchar', 'ab', '{"a": 1}', INTERVAL '1 02:03:04.5' DAY TO SECOND, 'ñandú')`,
  `INSERT INTO EDGE.types_zoo (n, i8, f4, f8, d, ts, tstz, bytes, txt, vc, ch, j, iv, nvc) VALUES
     (NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
  `INSERT INTO EDGE.types_zoo (n, i8, f4, f8, d, ts, tstz, bytes, txt, vc, ch, j, iv, nvc) VALUES
     (-12345678901234567890.1234567890, -9223372036854775808, -1.5E-10, 1.7976931348623157E308D, DATE '0001-01-01', TIMESTAMP '9999-12-31 23:59:59.999999', TIMESTAMP '2000-01-01 00:00:00 -05:00', HEXTORAW('00'), 'line1' || CHR(10) || 'line2' || CHR(9) || 'tab "q" back' || CHR(92) || 'slash ''single''', 'üñíçødé', 'x', 'null', INTERVAL '-3 00:00:00' DAY TO SECOND, 'x')`,
  'CREATE TABLE EDGE.long_values (id NUMBER(10) PRIMARY KEY, short VARCHAR2(20), huge CLOB, bin BLOB)',
  `INSERT INTO EDGE.long_values VALUES (1, 'short', TO_CLOB(RPAD('x', 4000, 'x')) || TO_CLOB(RPAD('y', 4000, 'y')) || TO_CLOB(RPAD('z', 4000, 'z')), UTL_RAW.CAST_TO_RAW(RPAD('ab', 300, 'ab')))`,
  'CREATE TABLE EDGE.binary_text (id NUMBER(10) PRIMARY KEY, label VARCHAR2(40) NOT NULL, payload RAW(200) NOT NULL)',
  `INSERT INTO EDGE.binary_text VALUES (1, 'utf8', UTL_RAW.CAST_TO_RAW('<?xml version="1.0"?><a>hello</a>'))`,
  'CREATE TABLE EDGE.empty_table (id NUMBER(10) PRIMARY KEY, v VARCHAR2(20))',
  'CREATE TABLE EDGE.one_row (id NUMBER(10) PRIMARY KEY, v VARCHAR2(20))',
  `INSERT INTO EDGE.one_row VALUES (1, 'only')`,
  'CREATE VIEW EDGE.v_composite AS SELECT tenant, region, seq FROM EDGE.composite_pk WHERE seq <= 10',
  `BEGIN DBMS_STATS.GATHER_SCHEMA_STATS('EDGE'); END;`,
];

const benchSql = (): string[] => [
  `CREATE TABLE DBX.bench_rows (id NUMBER(10) PRIMARY KEY, customer_id NUMBER(10), order_no VARCHAR2(20), status VARCHAR2(10), amount NUMBER(12,2), qty NUMBER(5), price NUMBER(10,2), is_active NUMBER(1),
     created_at TIMESTAMP(6), updated_at TIMESTAMP(6), birth_date DATE, email VARCHAR2(60), name VARCHAR2(40), city VARCHAR2(30), country VARCHAR2(30), notes VARCHAR2(200), payload VARCHAR2(100), guid VARCHAR2(40), score BINARY_DOUBLE, ref_id NUMBER(10))`,
  `INSERT INTO DBX.bench_rows
     SELECT LEVEL, MOD(LEVEL, 1000), 'ORD' || LPAD(LEVEL, 10, '0'), CASE MOD(LEVEL, 3) WHEN 0 THEN 'new' WHEN 1 THEN 'paid' ELSE 'sent' END, LEVEL / 7, MOD(LEVEL, 50), MOD(LEVEL, 977) / 10, MOD(LEVEL, 2),
            TIMESTAMP '2024-01-01 00:00:00' + NUMTODSINTERVAL(LEVEL, 'MINUTE'), TIMESTAMP '2024-01-01 00:00:00' + NUMTODSINTERVAL(LEVEL, 'MINUTE'), DATE '1970-01-01' + MOD(LEVEL, 20000), 'user' || LEVEL || '@example.com',
            'name ' || LEVEL, 'city ' || MOD(LEVEL, 100), 'country ' || MOD(LEVEL, 30), 'note ' || LEVEL, 'payload ' || LEVEL, 'uid-' || LEVEL, LEVEL / 3, MOD(LEVEL * 7, 100000)
     FROM dual CONNECT BY LEVEL <= 300000`,
  `BEGIN DBMS_STATS.GATHER_TABLE_STATS('DBX', 'BENCH_ROWS'); END;`,
];

/** Makes the users EDGE, SANDBOX, DBX_RO and the fixtures when they are missing. The suites are separate processes: the first takes a lock. */
async function ensureFixtures(system: Raw, password: string): Promise<void> {
  const exists = async (user: string): Promise<boolean> => (await system.rows(`SELECT COUNT(*) FROM all_users WHERE username = ${quoted(user)}`))[0][0] !== '0';
  for (const user of ['EDGE', 'SANDBOX', 'DBX_RO']) {
    if (!(await exists(user))) {
      await attempt(system, `CREATE USER ${user} IDENTIFIED BY "${password}" DEFAULT TABLESPACE USERS QUOTA UNLIMITED ON USERS`);
      await attempt(system, `GRANT CREATE SESSION, CREATE TABLE, CREATE VIEW, CREATE PROCEDURE, CREATE TRIGGER, CREATE SEQUENCE TO ${user}`);
    }
  }
  await attempt(system, 'GRANT SELECT ANY TABLE, INSERT ANY TABLE, UPDATE ANY TABLE, DELETE ANY TABLE, CREATE ANY TABLE, DROP ANY TABLE, ALTER ANY TABLE, CREATE ANY INDEX, DROP ANY INDEX, CREATE ANY VIEW, DROP ANY VIEW, CREATE ANY PROCEDURE, DROP ANY PROCEDURE, CREATE ANY TRIGGER, DROP ANY TRIGGER, LOCK ANY TABLE, COMMENT ANY TABLE, GRANT ANY OBJECT PRIVILEGE, CREATE ANY SEQUENCE, DROP ANY SEQUENCE, SELECT ANY SEQUENCE TO DBX');
  await attempt(system, 'GRANT UNLIMITED TABLESPACE TO DBX');
  const hasEdge = (await system.rows("SELECT COUNT(*) FROM all_tables WHERE owner = 'EDGE' AND table_name = 'COMPOSITE_PK'"))[0][0] !== '0';
  const done = hasEdge && (await system.rows("SELECT COUNT(*) FROM all_views WHERE owner = 'EDGE' AND view_name = 'V_COMPOSITE'"))[0][0] !== '0';
  if (!done) {
    for (const table of (await system.rows("SELECT table_name FROM all_tables WHERE owner = 'EDGE'")).map((r) => r[0])) await attempt(system, `DROP TABLE EDGE."${table}" CASCADE CONSTRAINTS PURGE`);
    for (const sql of edgeSql()) await system.run(sql);
  }
  if ((await system.rows("SELECT COUNT(*) FROM all_tables WHERE owner = 'DBX' AND table_name = 'BENCH_ROWS'"))[0][0] === '0') for (const sql of benchSql()) await system.run(sql);
}

// The tables of sandbox.ts, in Oracle's SQL, as the user SANDBOX.
const SANDBOX_TABLES = ['KIDS', 'GEN', 'CHECKS', 'CODES', 'PAIRS', 'NOKEY', 'BIGKEY', 'ITEMS'];
const sandboxSql = (): string[] => [
  `CREATE TABLE SANDBOX.items (
     id NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
     name VARCHAR2(100 CHAR) DEFAULT 'unnamed' NOT NULL, qty NUMBER(10), price NUMBER(10,2), active NUMBER(1) DEFAULT 1,
     born DATE, seen TIMESTAMP(3), guid VARCHAR2(36), doc VARCHAR2(200), blob_col RAW(100), note VARCHAR2(10 CHAR), ch CHAR(5 CHAR), big NUMBER(19))`,
  `INSERT INTO SANDBOX.items (name, qty, price, active, born, seen, guid, doc, blob_col, note, ch, big) VALUES
     ('alpha', 10, 1.50, 1, DATE '2024-01-01', TIMESTAMP '2024-01-01 10:00:00', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{"a": 1}', HEXTORAW('CAFE'), 'n1', 'c1', 9007199254740993)`,
  `INSERT INTO SANDBOX.items (name, qty, price, active, born, seen, guid, doc, blob_col, note, ch, big) VALUES
     ('beta', 20, 2.50, 0, DATE '2024-02-02', TIMESTAMP '2024-02-02 11:30:15', 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22', '{"b": 2}', HEXTORAW('BEEF'), 'n2', 'c2', 9007199254740992)`,
  `INSERT INTO SANDBOX.items (name) VALUES ('gamma')`,
  `INSERT INTO SANDBOX.items (name, qty, price, active) VALUES ('delta', 40, 4.00, 1)`,
  `INSERT INTO SANDBOX.items (name, qty, price, active) VALUES ('epsilon', 50, 5.50, 1)`,
  'CREATE TABLE SANDBOX.pairs (a NUMBER(10) NOT NULL, b VARCHAR2(20) NOT NULL, val VARCHAR2(20), PRIMARY KEY (a, b))',
  `INSERT INTO SANDBOX.pairs VALUES (1, 'x', 'one-x')`,
  `INSERT INTO SANDBOX.pairs VALUES (1, 'y', 'one-y')`,
  `INSERT INTO SANDBOX.pairs VALUES (2, 'x', 'two-x')`,
  'CREATE TABLE SANDBOX.codes (code VARCHAR2(20) NOT NULL PRIMARY KEY, n NUMBER(10))',
  `INSERT INTO SANDBOX.codes VALUES ('A1', 1)`,
  `INSERT INTO SANDBOX.codes VALUES ('B2', 2)`,
  'CREATE TABLE SANDBOX.checks (id NUMBER(10) NOT NULL PRIMARY KEY, name VARCHAR2(50) UNIQUE, qty NUMBER(10), CONSTRAINT checks_qty CHECK (qty > 0))',
  `INSERT INTO SANDBOX.checks VALUES (1, 'one', 1)`,
  `INSERT INTO SANDBOX.checks VALUES (2, 'two', 2)`,
  'CREATE TABLE SANDBOX.kids (id NUMBER(10) NOT NULL PRIMARY KEY, item_id NUMBER, CONSTRAINT kids_item FOREIGN KEY (item_id) REFERENCES SANDBOX.items (id))',
  'INSERT INTO SANDBOX.kids VALUES (1, 1)',
  `CREATE TABLE SANDBOX.gen (id NUMBER(10) NOT NULL PRIMARY KEY, a NUMBER(10), b NUMBER(10), total NUMBER(10) GENERATED ALWAYS AS (a + b) VIRTUAL, ident NUMBER GENERATED ALWAYS AS IDENTITY)`,
  'INSERT INTO SANDBOX.gen (id, a, b) VALUES (1, 1, 2)',
  'CREATE TABLE SANDBOX.nokey (a NUMBER(10), b VARCHAR2(10))',
  `INSERT INTO SANDBOX.nokey VALUES (1, 'x')`,
  'CREATE TABLE SANDBOX.bigkey (id NUMBER(20) NOT NULL PRIMARY KEY, v VARCHAR2(10))',
  `INSERT INTO SANDBOX.bigkey VALUES (9007199254740992, 'a')`,
  `INSERT INTO SANDBOX.bigkey VALUES (9007199254740993, 'b')`,
  'GRANT SELECT ON SANDBOX.items TO DBX_RO',
];

export async function oracleTargets(env: Record<string, string>): Promise<Target[]> {
  const password = env.DBX_ORACLE_PASSWORD;
  if (!password) return [];
  const found: Target[] = [];
  for (const server of SERVERS) found.push(...(await oracleTarget(server, password)));
  return found;
}

async function oracleTarget(server: Server, password: string): Promise<Target[]> {
  if (!(await reachable(server))) return [];
  const system = await rawOracle('SYSTEM', password, server).catch(() => undefined);
  if (!system) return [];
  try {
    await ensureFixtures(system, password);
  } finally {
    await system.close();
  }
  const config: ConnectionConfig = { engine: 'oracle', host: '127.0.0.1', port: server.port, user: 'DBX', password, database: server.service, ssl: 'disable' };
  return [
    {
      name: server.name,
      engine: 'oracle',
      schema: 'DBX',
      edge: 'EDGE',
      sandbox: 'SANDBOX',
      ddl: true,
      password,
      sandboxKit: {
        async reset(raw) {
          for (const table of SANDBOX_TABLES) await attempt(raw, `DROP TABLE SANDBOX.${table} CASCADE CONSTRAINTS PURGE`);
          for (const sql of sandboxSql()) await raw.run(sql);
          await raw.run('COMMIT');
        },
        async drop(raw) {
          for (const table of SANDBOX_TABLES) await attempt(raw, `DROP TABLE SANDBOX.${table} CASCADE CONSTRAINTS PURGE`);
        },
      },
      config,
      open: () => connectOracle(config),
      openAs: (user) => connectOracle({ ...config, user: user.toUpperCase() }),
      // DBX has the ANY privileges, so what the test does through it needs no grant of its own
      raw: () => rawOracle('DBX', password, server),
    },
  ];
}
