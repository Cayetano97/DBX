// SQLite as a test target. There is no server: a file is built from dev/sql/sqlite-*.sql the first time (it is kept in the temporary
// folder, named after what it was built from, so the other test files and the next run only copy it), and each test file works on its own
// copy, removed when the process ends. A second, read-only way into the same copy stands in for the login that may only read.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { splitScript } from '../../../src/sql/split.ts';
import { connectSqlite } from '../../../src/worker/sqliteConnection.ts';
import { formatCell } from '../../../src/worker/sqliteSql.ts';
import type { ConnectionConfig } from '../../../src/worker/protocol.ts';
import type { Raw, Target } from '../helpers.ts';

const SQL_DIR = new URL('../../../dev/sql/', import.meta.url);
const FILES = ['sqlite-edge-cases.sql', 'sqlite-seed.sql'];
/** Bump when what this module adds to the SQL changes. */
const VERSION = 3;

const text = (file: string): string => readFileSync(new URL(file, SQL_DIR), 'utf8');

/** md5 is not a SQLite function: the keys of text_key are made here. */
function fillTextKeys(db: DatabaseSync): void {
  const insert = db.prepare('INSERT INTO text_key VALUES (?, ?)');
  db.exec('BEGIN');
  for (let i = 1; i <= 20_000; i++) insert.run(`K${createHash('md5').update(String(i)).digest('hex')}`, i);
  db.exec('COMMIT');
}

function build(path: string): void {
  const db = new DatabaseSync(path, { timeout: 30_000 });
  try {
    for (const file of FILES) {
      for (const unit of splitScript(text(file), 'sqlite')) {
        db.exec(unit.text);
        if (unit.text.includes('CREATE TABLE text_key')) fillTextKeys(db);
      }
    }
    db.exec('ANALYZE');
  } finally {
    db.close();
  }
}

let copy: { dir: string; file: string } | undefined;

/** A copy of the fixture database for this process (the fixture itself is built, and kept, on the first use). */
export function sqliteFixture(): { dir: string; file: string } {
  if (copy) return copy;
  const hash = createHash('sha1').update(FILES.map(text).join('\n')).update(String(VERSION)).digest('hex').slice(0, 12);
  const cache = join(tmpdir(), 'dbx-sqlite-fixtures');
  mkdirSync(cache, { recursive: true });
  const fixture = join(cache, `${hash}.db`);
  if (!existsSync(fixture)) {
    // built under a name of its own and moved into place, so that a test file that starts meanwhile never sees half of it
    const building = join(cache, `${hash}.${process.pid}.building`);
    rmSync(building, { force: true });
    build(building);
    renameSync(building, fixture);
  }
  const dir = mkdtempSync(join(tmpdir(), 'dbx-sqlite-'));
  const file = join(dir, 'dbx.db');
  copyFileSync(fixture, file);
  copy = { dir, file };
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  return copy;
}

/** A plain connection to the file, for tests to set up data and to look at it without going through the code under test. */
export function rawSqlite(file: string): Raw {
  // a long busy timeout: the engine's own handles may be reading (a read blocks a commit, in SQLite's default journal)
  const db = new DatabaseSync(file, { timeout: 30_000, readBigInts: true, returnArrays: true });
  return {
    async run(sql, params = []) {
      if (params.length === 0) db.exec(sql);
      else db.prepare(sql).run(...params);
    },
    async rows(sql) {
      return (db.prepare(sql).all() as unknown as unknown[][]).map((row) => row.map(formatCell));
    },
    async close() {
      if (db.isOpen) db.close();
    },
  };
}

const SANDBOX_TABLES = ['kids', 'gen', 'checks', 'codes', 'pairs', 'items'];

const SANDBOX = [
  ...SANDBOX_TABLES.map((t) => `DROP TABLE IF EXISTS ${t}`),
  `CREATE TABLE items (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL DEFAULT 'unnamed', qty INTEGER, price DECIMAL(10,2), active BOOLEAN DEFAULT 1,
     born DATE, seen DATETIME, uid UUID, doc JSON, blob BLOB, note VARCHAR(10), ch CHAR(5))`,
  `INSERT INTO items (name, qty, price, active, born, seen, uid, doc, blob, note, ch) VALUES
     ('alpha', 10, 1.50, 1, '2024-01-01', '2024-01-01 10:00:00', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{"a": 1}', x'cafe', 'n1', 'c1'),
     ('beta', 20, 2.50, 0, '2024-02-02', '2024-02-02 11:30:15', 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22', '{"b": 2}', x'beef', 'n2', 'c2'),
     ('gamma', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
     ('delta', 40, 4.00, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
     ('epsilon', 50, 5.50, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
  'CREATE TABLE pairs (a INTEGER NOT NULL, b TEXT NOT NULL, val TEXT, PRIMARY KEY (a, b))',
  "INSERT INTO pairs VALUES (1, 'x', 'one-x'), (1, 'y', 'one-y'), (2, 'x', 'two-x')",
  'CREATE TABLE codes (code VARCHAR(20) NOT NULL PRIMARY KEY, n INTEGER)',
  "INSERT INTO codes VALUES ('A1', 1), ('B2', 2)",
  'CREATE TABLE checks (id INTEGER PRIMARY KEY, name TEXT UNIQUE, qty INTEGER CHECK (qty > 0))',
  "INSERT INTO checks VALUES (1, 'one', 1), (2, 'two', 2)",
  'CREATE TABLE kids (id INTEGER PRIMARY KEY, item_id INTEGER REFERENCES items (id))',
  'INSERT INTO kids VALUES (1, 1)',
  'CREATE TABLE gen (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER, total INTEGER GENERATED ALWAYS AS (a + b) STORED, virt INTEGER AS (a * 2))',
  'INSERT INTO gen (id, a, b) VALUES (1, 1, 2)',
];

export async function sqliteTargets(_env: Record<string, string>): Promise<Target[]> {
  const { file } = sqliteFixture();
  const config: ConnectionConfig = { engine: 'sqlite', host: '', port: 0, user: '', password: '', database: file };
  return [
    {
      name: 'sqlite',
      engine: 'sqlite',
      schema: 'main',
      edge: 'main',
      sandbox: 'main',
      password: '',
      sandboxKit: {
        async reset(raw) {
          for (const sql of SANDBOX) await raw.run(sql);
        },
        async drop(raw) {
          for (const table of SANDBOX_TABLES) await raw.run(`DROP TABLE IF EXISTS ${table}`);
        },
      },
      config,
      open: () => connectSqlite(config),
      // no login to take away from: the same file opened for reading only
      openAs: () => connectSqlite({ ...config, database: `${pathToFileURL(file).href}?mode=ro` }),
      raw: async () => rawSqlite(file),
    },
  ];
}
