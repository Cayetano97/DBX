// Phase 7 integration test, run inside a real VS Code by `npm run test:engines` (bench/run-vscode.mjs suite=phase7).
// MySQL, MariaDB, SQLite and Oracle through the whole extension: the bundled worker loads their drivers, the tree lists what they
// have, the table viewer opens, sorts and filters a table, an edit is saved, SQL runs and is cancelled, and Script as writes the table.
// Each engine is tested if its database is there (MySQL, MariaDB and Oracle are the dev containers; SQLite is a file made here).
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import mysql from 'mysql2/promise';
import oracledb from 'oracledb';
import * as vscode from 'vscode';
import type { ConnectionProfile } from '../core/profiles.ts';
import type { ExtensionApi } from '../extension.ts';
import type { Node } from '../explorer/model.ts';
import { connectMssql } from '../worker/mssqlConnection.ts';
import { connectPg } from '../worker/pgConnection.ts';
import type { ConnectionConfig, RunLimits, WriteOp } from '../worker/protocol.ts';
import { check, checks, closeViewers, devEnv, exact, metrics, openViewer, round, sleep, until } from './support.ts';

const LIMITS: RunLimits = { maxRows: 100_000, maxBytes: 1 << 26, maxCellChars: 4096 };

interface Fixture {
  label: string;
  profile: ConnectionProfile;
  password: string;
  /** The schema the tables are in, as the tree names it. */
  schema: string;
  /** Names as the engine keeps them (Oracle folds to upper case). */
  names: { table: string; view: string; id: string; name: string; qty: string };
  /** A statement for this engine: the first three ids, in order. */
  firstThree: string;
  /** A statement that runs for a long time unless it is cancelled. */
  slow: string;
  /** What `COUNT(*)` says in a query about a table with a filter. */
  rows: (sql: string) => Promise<string[][]>;
  cleanup: () => Promise<void>;
}

const reachable = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port, timeout: 1500 });
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => (socket.destroy(), resolve(false)));
  });

const text = (rows: unknown[][]): string[][] => rows.map((r) => r.map((v) => (v === null ? '' : String(v))));

async function mysqlFixture(label: 'MySQL' | 'MariaDB', port: number, password: string): Promise<Fixture> {
  const open = () => mysql.createConnection({ host: '127.0.0.1', port, user: 'root', password, database: 'dbx', multipleStatements: false });
  const admin = await open();
  await admin.query('DROP DATABASE IF EXISTS dbx_it');
  await admin.query('CREATE DATABASE dbx_it');
  await admin.query('CREATE TABLE dbx_it.items (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(40) NOT NULL, qty INT, price DECIMAL(10,2), seen DATETIME, note TEXT, flag TINYINT(1))');
  await admin.query(
    "INSERT INTO dbx_it.items (name, qty, price, seen, flag) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) SELECT CONCAT('item ', i), i % 10, i / 4, TIMESTAMP('2024-01-01 00:00:00') + INTERVAL i MINUTE, i % 2 FROM n",
  );
  await admin.query('CREATE VIEW dbx_it.v_items AS SELECT id, name FROM dbx_it.items WHERE qty > 5');
  return {
    label,
    profile: { id: `it-${label.toLowerCase()}`, name: `IT ${label}`, engine: 'mysql', host: '127.0.0.1', port, database: 'dbx', user: 'root', ssl: 'disable' },
    password,
    schema: 'dbx_it',
    names: { table: 'items', view: 'v_items', id: 'id', name: 'name', qty: 'qty' },
    firstThree: 'SELECT id, name FROM dbx_it.items ORDER BY id LIMIT 3',
    slow: 'SELECT SLEEP(60)',
    rows: async (sql) => text((await admin.query({ sql, rowsAsArray: true }))[0] as unknown[][]),
    cleanup: async () => {
      await admin.query('DROP DATABASE IF EXISTS dbx_it').catch(() => undefined);
      await admin.end().catch(() => undefined);
    },
  };
}

function sqliteFixture(): Fixture {
  const dir = mkdtempSync(path.join(tmpdir(), 'dbx-sqlite-'));
  const file = path.join(dir, 'it.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, qty INTEGER, price NUMERIC, seen TEXT, note TEXT, flag INTEGER)');
  db.exec(
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) INSERT INTO items (name, qty, price, seen, flag) SELECT 'item ' || i, i % 10, i / 4.0, datetime('2024-01-01', '+' || i || ' minutes'), i % 2 FROM n",
  );
  db.exec('CREATE VIEW v_items AS SELECT id, name FROM items WHERE qty > 5');
  return {
    label: 'SQLite',
    profile: { id: 'it-sqlite', name: 'IT SQLite', engine: 'sqlite', host: '', port: 0, database: file, user: '' },
    password: '',
    schema: 'main',
    names: { table: 'items', view: 'v_items', id: 'id', name: 'name', qty: 'qty' },
    firstThree: 'SELECT id, name FROM items ORDER BY id LIMIT 3',
    slow: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 30000000) SELECT count(*) FROM c',
    rows: async (sql) => {
      const statement = db.prepare(sql);
      statement.setReturnArrays(true);
      return text(statement.all() as unknown as unknown[][]);
    },
    cleanup: async () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** PostgreSQL and SQL Server (the dev containers): only what the export checks need, a table of 1,000 rows and a view on it, made through the driver. */
async function serverFixture(kind: 'pg' | 'mssql', password: string): Promise<Fixture> {
  const pg = kind === 'pg';
  const config: ConnectionConfig = pg
    ? { engine: 'pg', host: '127.0.0.1', port: 55432, user: 'dbx', password, database: 'dbx' }
    : { engine: 'mssql', host: '127.0.0.1', port: 41433, user: 'sa', password, database: 'dbx', trustServerCertificate: true };
  const connection = await (pg ? connectPg(config) : connectMssql(config));
  const drops = pg ? ['DROP SCHEMA IF EXISTS dbx_it CASCADE'] : ['DROP VIEW IF EXISTS dbx_it.v_items', 'DROP TABLE IF EXISTS dbx_it.items', "IF SCHEMA_ID('dbx_it') IS NOT NULL EXEC('DROP SCHEMA dbx_it')"];
  const make = pg
    ? [
        'CREATE SCHEMA dbx_it',
        'CREATE TABLE dbx_it.items (id serial PRIMARY KEY, name text NOT NULL, qty integer, price numeric(10,2), seen timestamp, note text, flag boolean)',
        "INSERT INTO dbx_it.items (name, qty, price, seen, flag) SELECT 'item ' || g, g % 10, g / 4.0, timestamp '2024-01-01' + g * interval '1 minute', g % 2 = 1 FROM generate_series(1, 1000) g",
        'CREATE VIEW dbx_it.v_items AS SELECT id, name FROM dbx_it.items WHERE qty > 5',
      ]
    : [
        "EXEC('CREATE SCHEMA dbx_it')",
        'CREATE TABLE dbx_it.items (id int IDENTITY(1,1) PRIMARY KEY, name nvarchar(40) NOT NULL, qty int, price decimal(10,2), seen datetime2(0), note nvarchar(max), flag bit)',
        "INSERT INTO dbx_it.items (name, qty, price, seen, flag) SELECT TOP 1000 'item ' + CAST(n AS varchar(10)), n % 10, n / 4.0, DATEADD(minute, n, '2024-01-01'), n % 2 FROM (SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects a CROSS JOIN sys.all_objects b) x",
        'CREATE VIEW dbx_it.v_items AS SELECT id, name FROM dbx_it.items WHERE qty > 5',
      ];
  for (const statement of drops) await connection.applyDdl([statement]).catch(() => undefined);
  const made = await connection.applyDdl(make);
  if (!made.ok) throw new Error(`The fixture could not be made: ${made.message}`);
  const profile: ConnectionProfile = pg
    ? { id: 'it-pg', name: 'IT PostgreSQL', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' }
    : { id: 'it-mssql', name: 'IT SQL Server', engine: 'mssql', host: '127.0.0.1', port: 41433, database: 'dbx', user: 'sa', encrypt: true, trustServerCertificate: true };
  return {
    label: pg ? 'PostgreSQL' : 'SQL Server',
    profile,
    password,
    schema: 'dbx_it',
    names: { table: 'items', view: 'v_items', id: 'id', name: 'name', qty: 'qty' },
    firstThree: '',
    slow: '',
    rows: async () => [],
    cleanup: async () => {
      for (const statement of drops) await connection.applyDdl([statement]).catch(() => undefined);
      await connection.close().catch(() => undefined);
    },
  };
}

async function oracleFixture(password: string): Promise<Fixture> {
  const system = await oracledb.getConnection({ user: 'system', password, connectString: '127.0.0.1:41521/FREEPDB1' });
  const run = (sql: string) => system.execute(sql, [], { autoCommit: true });
  await run("BEGIN FOR s IN (SELECT sid, serial# AS ser FROM v$session WHERE username = 'DBX_IT') LOOP BEGIN EXECUTE IMMEDIATE 'ALTER SYSTEM KILL SESSION ''' || s.sid || ',' || s.ser || ''' IMMEDIATE'; EXCEPTION WHEN OTHERS THEN NULL; END; END LOOP; END;");
  await run("BEGIN EXECUTE IMMEDIATE 'DROP USER DBX_IT CASCADE'; EXCEPTION WHEN OTHERS THEN NULL; END;");
  await run(`CREATE USER DBX_IT IDENTIFIED BY "${password}" DEFAULT TABLESPACE USERS QUOTA UNLIMITED ON USERS`);
  await run('GRANT CREATE SESSION, CREATE TABLE, CREATE VIEW TO DBX_IT');
  await run('CREATE TABLE DBX_IT.ITEMS (ID NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, NAME VARCHAR2(40 CHAR) NOT NULL, QTY NUMBER(5), PRICE NUMBER(10,2), SEEN DATE, NOTE CLOB, FLAG NUMBER(1))');
  await run("INSERT INTO DBX_IT.ITEMS (NAME, QTY, PRICE, SEEN, FLAG) SELECT 'item ' || LEVEL, MOD(LEVEL, 10), LEVEL / 4, DATE '2024-01-01' + LEVEL / 1440, MOD(LEVEL, 2) FROM dual CONNECT BY LEVEL <= 1000");
  await run('CREATE VIEW DBX_IT.V_ITEMS AS SELECT ID, NAME FROM DBX_IT.ITEMS WHERE QTY > 5');
  return {
    label: 'Oracle',
    profile: { id: 'it-oracle', name: 'IT Oracle', engine: 'oracle', host: '127.0.0.1', port: 41521, database: 'FREEPDB1', user: 'DBX_IT', ssl: 'disable' },
    password,
    schema: 'DBX_IT',
    names: { table: 'ITEMS', view: 'V_ITEMS', id: 'ID', name: 'NAME', qty: 'QTY' },
    firstThree: 'SELECT ID, NAME FROM DBX_IT.ITEMS ORDER BY ID FETCH FIRST 3 ROWS ONLY',
    slow: 'BEGIN DBMS_SESSION.SLEEP(15); END;',
    rows: async (sql) => text((await system.execute(sql, [], { outFormat: oracledb.OUT_FORMAT_ARRAY })).rows as unknown[][]),
    cleanup: async () => {
      await run("BEGIN FOR s IN (SELECT sid, serial# AS ser FROM v$session WHERE username = 'DBX_IT') LOOP BEGIN EXECUTE IMMEDIATE 'ALTER SYSTEM KILL SESSION ''' || s.sid || ',' || s.ser || ''' IMMEDIATE'; EXCEPTION WHEN OTHERS THEN NULL; END; END LOOP; END;").catch(() => undefined);
      await run("BEGIN EXECUTE IMMEDIATE 'DROP USER DBX_IT CASCADE'; EXCEPTION WHEN OTHERS THEN NULL; END;").catch(() => undefined);
      await system.close().catch(() => undefined);
    },
  };
}

async function section(api: ExtensionApi, f: Fixture, name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    check(`${f.label}: ${name} ran to the end`, false, err instanceof Error ? (err.stack ?? err.message) : String(err));
  }
  await closeViewers(api).catch(() => undefined);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// ---- the tree ------------------------------------------------------------------------------------------------------------

async function tree(api: ExtensionApi, f: Fixture): Promise<void> {
  const { explorer, manager } = api;
  const label = (node: Node): string => String(explorer.getTreeItem(node).label);
  const icon = (node: Node): string | undefined => (explorer.getTreeItem(node).iconPath as vscode.ThemeIcon | undefined)?.id;
  const root = (await explorer.getChildren()).find((n) => n.kind === 'connection' && n.conn === f.profile.id);
  check(`${f.label}: the connection is listed`, root !== undefined);
  if (!root) return;
  const started = performance.now();
  const schemas = await explorer.getChildren(root);
  metrics[`${f.label}: connect and list schemas (ms)`] = round(performance.now() - started);
  const state = manager.state(f.profile.id);
  check(`${f.label}: connected, and the server says its version`, state.kind === 'connected' && state.serverVersion.length > 0, state);
  check(`${f.label}: the schema is listed`, schemas.some((n) => label(n) === f.schema), schemas.map(label));
  const schema = schemas.find((n) => label(n) === f.schema)!;
  const folders = await explorer.getChildren(schema);
  check(`${f.label}: one table and one view`, same(folders.map((n) => `${label(n)}=${explorer.getTreeItem(n).description}`), ['Tables=1', 'Views=1']), folders.map(label));
  const tables = await explorer.getChildren(folders[0]);
  check(`${f.label}: the table is there`, tables.length === 1 && label(tables[0]) === f.names.table, tables.map(label));
  const columns = await explorer.getChildren(tables[0]);
  check(`${f.label}: seven columns, the key first and marked`, columns.length === 7 && label(columns[0]) === f.names.id && icon(columns[0]) === 'key', columns.map(label));
  const defs = await manager.columns(f.profile.id, f.schema, f.names.table);
  check(`${f.label}: columns come with a type and a kind`, defs.every((c) => c.type !== '' && c.kind !== undefined) && defs[0].kind === 'number', defs.map((c) => `${c.name}:${c.type}:${c.kind}`));
  const keys = await manager.foreignKeys(f.profile.id, f.schema, f.names.table);
  check(`${f.label}: no foreign keys`, keys.length === 0, keys);
}

// ---- the viewer -----------------------------------------------------------------------------------------------------------

async function viewer(api: ExtensionApi, f: Fixture): Promise<void> {
  const view = await openViewer(api, f.profile.id, f.schema, f.names.table);
  const first = await view.until('the first rows', (p) => p.cells.length > 0 && !p.loading);
  const id = first.columns.indexOf(f.names.id);
  const name = first.columns.indexOf(f.names.name);
  check(`${f.label}: the viewer shows the columns and the first rows`, first.columns.length === 7 && first.cells[0][id] === '1' && first.cells[0][name] === 'item 1' && first.cells[2][id] === '3', { columns: first.columns, row: first.cells[0] });
  const total = await exact(view);
  check(`${f.label}: the row count is exact`, total.rowCount.value === 1000 && total.rowCount.exact, total.rowCount);
  const jumped = await view.goto(899, 0);
  check(`${f.label}: a jump to row 900 shows it`, jumped.cells.some((r) => r[id] === '900' && r[name] === 'item 900'), jumped.cells.slice(0, 3));
  await view.goto(0, 0);

  await view.header(f.names.name, {});
  await view.header(f.names.name, {});
  const sorted = await view.until('the rows sorted by name, descending', (p) => p.view.sort.length === 1 && p.view.sort[0].desc && !p.loading && p.cells[0]?.[name] === 'item 999', 60_000);
  check(`${f.label}: sorting by a column (descending) puts item 999 first`, sorted.cells[0][name] === 'item 999', sorted.cells.slice(0, 2));
  await view.header(f.names.name, {});
  await view.until('the sort off', (p) => p.view.sort.length === 0 && !p.loading && p.cells[0]?.[id] === '1', 60_000);

  const filtered = await view.filter(`${f.names.qty} = 3`);
  const counted = await view.until('the filtered rows', (p) => p.view.filter !== '' && !p.loading && p.cells.length > 0);
  await view.count();
  const exactFiltered = await view.until('the filtered count', (p) => p.rowCount.exact, 60_000);
  check(`${f.label}: a filter keeps the rows that match (100 of 1000)`, exactFiltered.rowCount.value === 100 && counted.cells.every((r) => r[first.columns.indexOf(f.names.qty)] === '3'), { rows: exactFiltered.rowCount, sample: filtered.cells.slice(0, 2) });
  await view.filter('', true);
  const bad = await view.filter(`${f.names.qty} = = 3`);
  check(`${f.label}: a condition the server refuses says why and keeps the rows`, bad.filterBar.error !== '' && bad.cells.length > 0, bad.filterBar);
  await view.filter('', true);
}

// ---- writes and queries ---------------------------------------------------------------------------------------------------

async function writes(api: ExtensionApi, f: Fixture): Promise<void> {
  const { manager } = api;
  const opened = await manager.openTable(f.profile.id, f.schema, f.names.table, 4096);
  check(`${f.label}: the table can be written (key, privileges)`, opened.keyKind === 'primary' && opened.keyColumns[0] === f.names.id && opened.write.privileges.update && opened.write.privileges.insert && opened.write.privileges.delete, opened.write);
  const update: WriteOp = { type: 'update', key: ['1'], cells: [{ column: f.names.name, original: 'item 1', value: { t: 'v', v: 'renamed' } }] };
  const preview = await manager.previewWrite(opened.session, [update]);
  check(`${f.label}: the preview is the statement, with the values in it`, /UPDATE/i.test(preview) && preview.includes("'renamed'"), preview);
  const applied = await manager.apply(opened.session, [update]);
  check(`${f.label}: the update is applied`, applied.ok, applied);
  check(`${f.label}: and it is in the table`, same(await f.rows(`SELECT ${f.names.name} FROM ${f.schema}.${f.names.table} WHERE ${f.names.id} = 1`), [['renamed']]));
  const stale = await manager.apply(opened.session, [update]);
  check(`${f.label}: the same update again is a conflict (the row is not as it was)`, !stale.ok && stale.kind === 'conflict', stale);
  const insert: WriteOp = { type: 'insert', cells: [{ column: f.names.name, value: { t: 'v', v: 'added' } }, { column: f.names.qty, value: { t: 'v', v: '42' } }] };
  const inserted = await manager.apply(opened.session, [insert]);
  check(`${f.label}: a row is inserted (the key takes its default)`, inserted.ok, inserted);
  check(`${f.label}: and it is there`, same(await f.rows(`SELECT ${f.names.qty} FROM ${f.schema}.${f.names.table} WHERE ${f.names.name} = 'added'`), [['42']]));
  const bad = await manager.apply(opened.session, [{ type: 'delete', key: ['1'] }, { type: 'update', key: ['2'], cells: [{ column: f.names.name, original: 'item 2', value: { t: 'null' } }] }]);
  check(`${f.label}: a failure undoes the whole save`, !bad.ok && same(await f.rows(`SELECT COUNT(*) FROM ${f.schema}.${f.names.table} WHERE ${f.names.id} = 1`), [['1']]), bad);
  const deleted = await manager.apply(opened.session, [{ type: 'delete', key: ['3'] }]);
  check(`${f.label}: a row is deleted`, deleted.ok && same(await f.rows(`SELECT COUNT(*) FROM ${f.schema}.${f.names.table} WHERE ${f.names.id} = 3`), [['0']]), deleted);
  await manager.closeSession(opened.session);
}

async function queries(api: ExtensionApi, f: Fixture): Promise<void> {
  const { manager } = api;
  const query = await manager.openQuery(f.profile.id);
  let run = 1;
  const ok = await manager.runQuery(query, run++, [f.firstThree], LIMITS);
  check(`${f.label}: a query ends done`, ok.status === 'done', ok);
  const window = await manager.queryWindow(query, 0, 0, 10);
  check(`${f.label}: its rows can be read`, window.buffer.byteLength > 0);
  check(`${f.label}: the first cell is the first id`, (await manager.queryCell(query, 0, 0, 0)) === '1');
  const failed = await manager.runQuery(query, run++, ['SELECT 1', 'THIS IS NOT SQL'], LIMITS);
  check(`${f.label}: a statement the server refuses fails, and says which one and why`, failed.status === 'failed' && failed.error?.statement === 1 && failed.error.message.length > 0, failed);
  const started = performance.now();
  const slow = manager.runQuery(query, run++, [f.slow], LIMITS);
  await sleep(700);
  await manager.cancelQuery(query);
  const cancelled = await slow;
  const took = performance.now() - started;
  metrics[`${f.label}: cancelling a query that would run a minute (ms)`] = round(took);
  check(`${f.label}: Cancel reaches the server: the long statement ends cancelled, quickly`, cancelled.status === 'cancelled' && took < 8000, { cancelled, took });
  const after = await manager.runQuery(query, run++, ['SELECT 1'.concat(f.profile.engine === 'oracle' ? ' FROM dual' : '')], LIMITS);
  check(`${f.label}: the session works again after a cancel`, after.status === 'done', after);
  await manager.closeQuery(query);
}

// ---- Script as --------------------------------------------------------------------------------------------------------------

async function scripts(api: ExtensionApi, f: Fixture): Promise<void> {
  const node: Node = { kind: 'object', conn: f.profile.id, schema: f.schema, name: f.names.table, objectKind: 'table', estimatedRows: null };
  const read = async (command: string): Promise<string> => {
    await vscode.commands.executeCommand(command, node);
    const editor = await until(`the script of ${command}`, () => (vscode.window.activeTextEditor?.document.getText() ? vscode.window.activeTextEditor : undefined), 20_000);
    const body = editor.document.getText();
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    return body;
  };
  const create = await read('dbx.script.create');
  check(`${f.label}: Script as CREATE writes the table`, /CREATE TABLE/i.test(create) && create.toLowerCase().includes(f.names.table.toLowerCase()) && create.toLowerCase().includes(f.names.qty.toLowerCase()), create.slice(0, 400));
  const select = await read('dbx.script.select');
  check(`${f.label}: Script as SELECT writes a query with the columns`, /SELECT/i.test(select) && select.toLowerCase().includes(f.names.name.toLowerCase()), select);
  const def = await api.manager.tableDefinition(f.profile.id, f.schema, f.names.table);
  check(`${f.label}: the definition has the key and every column`, def.columns.length === 7 && def.primaryKey?.columns[0].name === f.names.id, def);
}

/** Export… from the tree: a page for what was clicked, and the files it writes (a table, some columns, a folder, SQL, a sample, Cancel). */
async function exports(api: ExtensionApi, f: Fixture): Promise<void> {
  const impl = api.export.load();
  const confirm = impl.hooks.confirm;
  impl.hooks.confirm = async () => true;
  const dir = mkdtempSync(path.join(tmpdir(), 'dbx-export-it-'));
  const { table, view, id, name } = f.names;
  const node = (n: string, objectKind: 'table' | 'view'): Node => ({ kind: 'object', conn: f.profile.id, schema: f.schema, name: n, objectKind, estimatedRows: null });
  const item = (n: string, kind: 'table' | 'view', columns?: string[]) => ({ schema: f.schema, name: n, kind, ...(columns ? { columns } : {}) });
  const base = { header: true, nullText: '', data: true, structure: false } as const;
  try {
    check(`${f.label}: the export command is registered`, (await vscode.commands.getCommands(true)).includes('dbx.export.open'));
    const session = await impl.open(node(table, 'table'));
    check(`${f.label}: Export… on a table opens a page`, session !== undefined && impl.sessions.size === 1 && session.panel.title.includes(table));
    if (!session) return;
    // the real page, in the real webview, asked what it draws: the table that was clicked is the one that is chosen, and nothing else
    const drawn = await until(`${f.label}: the page to draw what was clicked`, async () => {
      const p = await session.probe(2000);
      return p && p.checked.length > 0 ? p : undefined;
    }, 60_000).catch(() => undefined);
    check(`${f.label}: the page draws the table that was clicked as chosen, and nothing else`, drawn?.checked.length === 1 && drawn.checked[0] === `${f.schema}.${table}` && drawn.selected.length === 1 && drawn.selected[0].name === table && drawn.path.includes(table), drawn);  // (the format is the one used last: the page remembers it)
    const init = await session.pageInit();
    check(`${f.label}: the page starts with what was clicked chosen, the table and nothing else`, init.target.scope === 'object' && init.target.schema === f.schema && init.target.object === table && init.schemas.includes(f.schema) && init.engine === f.profile.engine, init);

    // a table to a file
    const file = path.join(dir, 'items.csv');
    const one = await session.run({ ...base, format: 'csv', items: [item(table, 'table')], layout: 'file', path: file });
    const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\r\n') : [];
    check(`${f.label}: a table is written to a CSV file`, one?.rows === 1000 && lines.length === 1002 && lines[0].startsWith(`${id},${name},`), { rows: one?.rows, lines: lines.length, head: lines[0] });
    // the same table cut in parts that are read at once (on threads of the packaged worker), through the extension's own call
    const cutFile = path.join(dir, 'items-cut.csv');
    const cut = await api.manager.exportJob(f.profile.id, 900_001, { format: 'csv', csv: { delimiter: ',', header: true, nullText: '', bom: false, newline: '\r\n' }, items: [item(table, 'table')], data: true, structure: false, layout: 'file', path: cutFile, parallel: 3, sliceAbove: 100 });
    const sortedLines = (p: string): string => readFileSync(p, 'utf8').split('\r\n').filter((l) => l !== '').sort().join('|');
    check(`${f.label}: a table cut in parts read at once is the same table`, cut.rows === 1000 && cut.errors.length === 0 && existsSync(cutFile) && sortedLines(cutFile) === sortedLines(file) && readdirSync(dir).every((n) => !n.includes('.dbx-slice-')), { rows: cut.rows, errors: cut.errors });
    check(`${f.label}: no part file is left behind`, readdirSync(dir).every((n) => !n.endsWith('.dbx-part')), readdirSync(dir));

    // some of the columns, a sample of the rows
    const part = path.join(dir, 'part.tsv');
    const sample = await session.run({ ...base, format: 'tsv', items: [item(table, 'table', [name, id])], layout: 'file', path: part, rowLimit: 25 });
    const partLines = readFileSync(part, 'utf8').trimEnd().split('\r\n');
    check(`${f.label}: some columns and a row limit`, sample?.rows === 25 && partLines.length === 26 && partLines[0] === `${id}	${name}`, partLines.slice(0, 2));

    // a folder: the table and the view, side by side
    const folder = path.join(dir, 'folder');
    const many = await session.run({ ...base, format: 'ndjson', items: [item(table, 'table'), item(view, 'view')], layout: 'folder', path: folder, parallel: 2 });
    const names = existsSync(folder) ? readdirSync(folder).sort() : [];
    check(`${f.label}: a folder gets a file for each table and view`, many !== undefined && names.length === 2 && many.errors.length === 0 && many.files.length === 2, { names, errors: many?.errors });
    const viewSession = await api.manager.openTable(f.profile.id, f.schema, view, 4096);
    const viewRows = String((await api.manager.count(viewSession.session)).count);
    await api.manager.closeSession(viewSession.session);
    check(`${f.label}: the view's file has the rows of the view`, many !== undefined && many.rows === 1000 + Number(viewRows), { rows: many?.rows, viewRows });

    // SQL, with the structure
    const dump = path.join(dir, 'items.sql');
    const sql = await session.run({ ...base, format: 'sql', structure: true, items: [item(table, 'table'), item(view, 'view')], layout: 'file', path: dump });
    const text = existsSync(dump) ? readFileSync(dump, 'utf8') : '';
    const parts = [sql?.rows === 1000, /CREATE TABLE/i.test(text), /INSERT/i.test(text), /CREATE[^;]*VIEW/i.test(text), text.indexOf('CREATE TABLE') < text.indexOf('INSERT')];
    check(`${f.label}: SQL has the CREATE statements and the rows`, parts.every(Boolean), JSON.stringify({ parts, rows: sql?.rows, type: typeof sql?.rows }));

    // what cannot run is refused with a reason, and nothing is written
    const refused = await session.run({ ...base, format: 'csv', items: [item(table, 'table'), item(view, 'view')], layout: 'file', path: path.join(dir, 'two.csv') });
    check(`${f.label}: CSV does not put two tables in one file`, refused === undefined && !existsSync(path.join(dir, 'two.csv')));

    // Cancel with a number that is no job is ignored
    await api.manager.cancelExportJob(1_000_000);
    check(`${f.label}: Cancel with an unknown job number does nothing`, true);

    // a column clicked: the table is chosen with that column only; a schema clicked: all that is in it
    const columnNode: Node = { kind: 'column', conn: f.profile.id, schema: f.schema, object: table, column: { name, type: 'text', nullable: false, isKey: false, kind: 'text' } };
    const columnSession = await impl.open(columnNode);
    const column = await until(`${f.label}: the page to draw the column that was clicked`, async () => {
      const p = await columnSession?.probe(2000);
      return p && p.columns.length > 0 ? p : undefined;
    }, 60_000).catch(() => undefined);
    check(`${f.label}: a column clicked is the one that is chosen`, column?.checked.length === 1 && column.columns.length === 1 && column.columns[0] === name && column.selected[0]?.columns?.length === 1 && column.selected[0].columns[0] === name, column);
    columnSession?.panel.dispose();
    const schemaSession = await impl.open({ kind: 'schema', conn: f.profile.id, schema: f.schema });
    const whole = await until(`${f.label}: the page to draw the schema that was clicked`, async () => {
      const p = await schemaSession?.probe(2000);
      return p && p.checked.length > 0 ? p : undefined;
    }, 60_000).catch(() => undefined);
    check(`${f.label}: a schema clicked has everything in it chosen`, whole !== undefined && whole.checked.includes(`${f.schema}.${table}`) && whole.checked.includes(`${f.schema}.${view}`) && whole.selected.length === whole.checked.length, whole);
    schemaSession?.panel.dispose();

    session.panel.dispose();
    await until('the export page to be closed', () => impl.sessions.size === 0, 5_000).catch(() => undefined);
    check(`${f.label}: closing the page forgets the session`, impl.sessions.size === 0);
  } finally {
    impl.hooks.confirm = confirm;
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function run(): Promise<void> {
  const out = process.env.DBX_BENCH_OUT;
  if (!out) throw new Error('DBX_BENCH_OUT is not set');
  let fatal: string | undefined;
  const fixtures: Fixture[] = [];
  try {
    const extension = vscode.extensions.getExtension<ExtensionApi>('CayetanoLopez.dbx');
    if (!extension) throw new Error('extension CayetanoLopez.dbx not found');
    const api = await extension.activate();
    const env = devEnv(extension.extensionPath);
    const only = (process.env.DBX_BENCH_ONLY ?? '').split(',').filter(Boolean);
    const wants = (name: string): boolean => only.length === 0 || only.includes(name);
    if (wants('sqlite')) fixtures.push(sqliteFixture());
    // (these two are for the export checks only: they are asked for by name)
    if (only.includes('postgres') && (await reachable(55432))) fixtures.push(await serverFixture('pg', env.DBX_PG_PASSWORD));
    if (only.includes('mssql') && (await reachable(41433))) fixtures.push(await serverFixture('mssql', env.DBX_MSSQL_PASSWORD));
    if (wants('mysql') && (await reachable(43306))) fixtures.push(await mysqlFixture('MySQL', 43306, env.DBX_MYSQL_PASSWORD));
    if (wants('mariadb') && (await reachable(43307))) fixtures.push(await mysqlFixture('MariaDB', 43307, env.DBX_MYSQL_PASSWORD));
    if (wants('oracle') && (await reachable(41521))) fixtures.push(await oracleFixture(env.DBX_ORACLE_PASSWORD));
    check('there is at least one engine to test', fixtures.length > 0);

    for (const f of fixtures) {
      await api.store.add(f.profile, f.password);
      const sections = (process.env.DBX_BENCH_SECTIONS ?? '').split(',').filter(Boolean);
      const runs = (name: string): boolean => sections.length === 0 || sections.includes(name);
      if (runs('tree')) await section(api, f, 'the tree', () => tree(api, f));
      if (runs('viewer')) await section(api, f, 'the table viewer', () => viewer(api, f));
      if (runs('writes')) await section(api, f, 'writes', () => writes(api, f));
      if (runs('sql')) await section(api, f, 'SQL', () => queries(api, f));
      if (runs('scripts')) await section(api, f, 'Script as', () => scripts(api, f));
      if (runs('export')) await section(api, f, 'export', () => exports(api, f));
    }
    for (const f of fixtures) {
      await api.manager.disconnect(f.profile.id);
      await api.store.remove(f.profile.id);
    }
  } catch (err) {
    fatal = err instanceof Error ? err.stack : String(err);
  } finally {
    for (const f of fixtures) await f.cleanup().catch(() => undefined);
  }
  const failed = checks.filter((c) => !c.ok);
  writeFileSync(out, JSON.stringify({ passed: checks.length - failed.length, failed: failed.length, fatal, failures: failed, metrics, checks: checks.map((c) => c.name) }, null, 2));
  if (fatal || failed.length > 0) throw new Error(fatal ?? `${failed.length} checks failed: ${failed.map((c) => `${c.name} (${c.detail ?? ''})`).join('; ')}`);
}
