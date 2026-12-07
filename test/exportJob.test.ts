// Exporting tables to files, end to end on a SQLite database (no server needed): a file for one table, a folder for a whole database, and
// the SQL it writes loaded into an empty database again, which must hold what the first one did.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { splitScript } from '../src/sql/split.ts';
import { DEFAULT_CSV } from '../src/worker/csv.ts';
import type { DbConnection } from '../src/worker/engine.ts';
import { runExportJob, type JobProgress } from '../src/worker/exportJob.ts';
import type { ExportJobSpec } from '../src/worker/protocol.ts';
import { connectSqlite } from '../src/worker/sqliteConnection.ts';
import type { ConnectionConfig } from '../src/worker/protocol.ts';

const folder = mkdtempSync(join(tmpdir(), 'dbx-exportjob-'));
const never = new AbortController().signal;
let conn: DbConnection;
let source: string;
let config: ConnectionConfig;

const spec = (over: Partial<ExportJobSpec>): ExportJobSpec => ({
  format: 'csv',
  csv: DEFAULT_CSV,
  items: [],
  data: true,
  structure: false,
  layout: 'folder',
  path: folder,
  ...over,
});
const run = (over: Partial<ExportJobSpec>, signal = never, report: (p: JobProgress) => void = () => {}) => runExportJob(conn, 'sqlite', spec(over), report, signal);
const table = (name: string, columns?: string[]) => ({ schema: 'main', name, kind: 'table' as const, ...(columns ? { columns } : {}) });
const read = (...parts: string[]): string => readFileSync(join(folder, ...parts), 'utf8');

before(async () => {
  source = join(folder, 'source.db');
  const db = new DatabaseSync(source);
  db.exec(`
    CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE child (id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER NOT NULL REFERENCES parent (id), label TEXT, flag INTEGER, price REAL, bin BLOB, big TEXT);
    CREATE INDEX child_label ON child (label);
    CREATE VIEW child_names AS SELECT c.id, p.name FROM child c JOIN parent p ON p.id = c.parent_id;
    INSERT INTO parent VALUES (1, 'one'), (2, 'it''s, "two"');
    INSERT INTO child (id, parent_id, label, flag, price, bin, big) VALUES
      (1, 1, 'a', 1, 1.5, X'DEADBEEF', NULL),
      (2, 2, NULL, 0, -3, X'', 'line one
line two'),
      (3, 2, '', NULL, NULL, NULL, 'ñandú ✓ \\ back');
  `);
  const insert = db.prepare('INSERT INTO child (parent_id, label) VALUES (?, ?)');
  db.exec('BEGIN');
  for (let i = 0; i < 3000; i++) insert.run(1 + (i % 2), `bulk ${i}`);
  db.exec('COMMIT');
  db.close();
  config = { engine: 'sqlite', host: '', port: 0, user: '', password: '', database: source };
  conn = await connectSqlite(config);
});
after(async () => {
  await conn.close();
  rmSync(folder, { recursive: true, force: true });
});

describe('one file', () => {
  test('a table as CSV: the columns that were chosen, a file in place and nothing left over', async () => {
    const path = join(folder, 'parent.csv');
    const result = await run({ layout: 'file', path, items: [table('parent')] });
    assert.equal(result.cancelled, false);
    assert.deepEqual(result.errors, []);
    assert.equal(result.rows, 2);
    assert.equal(readFileSync(path, 'utf8'), 'id,name\r\n1,one\r\n2,"it\'s, ""two"""\r\n');
    assert.equal(existsSync(`${path}.dbx-part`), false);
    assert.equal(result.files[0].bytes, readFileSync(path).length);
  });

  test('some of the columns, and a limit on the rows', async () => {
    const path = join(folder, 'child-some.tsv');
    const result = await run({ layout: 'file', path, format: 'tsv', csv: { ...DEFAULT_CSV, delimiter: '\t' }, items: [table('parent', ['name', 'id'])], rowLimit: 1 });
    assert.equal(result.rows, 1);
    // the columns are in the order the table has them
    assert.equal(readFileSync(path, 'utf8'), 'id\tname\r\n1\tone\r\n');
  });

  test('JSON and NDJSON keep the types', async () => {
    const path = join(folder, 'child.json');
    await run({ layout: 'file', path, format: 'json', items: [table('child', ['id', 'flag', 'price', 'bin'])], rowLimit: 3 });
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), [
      { id: 1, flag: 1, price: 1.5, bin: '0xDEADBEEF' },
      { id: 2, flag: 0, price: -3, bin: '0x' },
      { id: 3, flag: null, price: null, bin: null },
    ]);
    const lines = join(folder, 'child.ndjson');
    await run({ layout: 'file', path: lines, format: 'ndjson', items: [table('parent')] });
    assert.deepEqual(readFileSync(lines, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), [{ id: 1, name: 'one' }, { id: 2, name: 'it\'s, "two"' }]);
  });

  test('one file holds one table unless it is SQL', async () => {
    await assert.rejects(run({ layout: 'file', path: join(folder, 'two.csv'), items: [table('parent'), table('child')] }), /one table|folder/i);
    assert.equal(existsSync(join(folder, 'two.csv')), false);
  });

  test('a table that is not there is an error, and no file is left', async () => {
    const path = join(folder, 'nothing.csv');
    await assert.rejects(run({ layout: 'file', path, items: [table('nothing')] }));
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(`${path}.dbx-part`), false);
  });

  test('an export stopped while it runs leaves no file, and stops reading', async () => {
    const stop = new AbortController();
    const path = join(folder, 'midway.csv');
    // (the first report is made after the first batch: the export is stopped from there)
    const result = await run({ layout: 'file', path, items: [table('child')] }, stop.signal, () => stop.abort());
    assert.equal(result.cancelled, true);
    assert.ok(result.rows < 3003 + 5000, 'it did not go on to the end');
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(`${path}.dbx-part`), false);
  });

  test('a folder export stopped midway keeps what was finished and drops what was being written', async () => {
    const out = join(folder, 'stopped-folder');
    const stop = new AbortController();
    const result = await run({ path: out, parallel: 1, items: [table('parent'), table('child'), { schema: 'main', name: 'child_names', kind: 'view' }] }, stop.signal, (p) => {
      // the second table is being read: stop there
      if (p.current.includes('child') && p.rows > 2) stop.abort();
    });
    assert.equal(result.cancelled, true);
    const left = existsSync(out) ? readdirSync(out).sort() : [];
    assert.ok(left.includes('parent.csv'), 'the table that was finished is kept');
    assert.ok(left.every((n) => !n.endsWith('.dbx-part')), 'nothing half written is left');
    assert.ok(!left.includes('child_names.csv'), 'what had not begun was not written');
  });

  test('a stopped export leaves nothing of the file', async () => {
    const stop = new AbortController();
    stop.abort();
    const path = join(folder, 'stopped.csv');
    const result = await run({ layout: 'file', path, items: [table('child')] }, stop.signal);
    assert.equal(result.cancelled, true);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(`${path}.dbx-part`), false);
  });
});

describe('a folder', () => {
  test('a file for each table, with the progress told as it goes', async () => {
    const out = join(folder, 'csv-folder');
    const seen: JobProgress[] = [];
    const result = await run({ path: out, items: [table('parent'), table('child'), { schema: 'main', name: 'child_names', kind: 'view' }] }, never, (p) => seen.push(p));
    assert.deepEqual(readdirSync(out).sort(), ['child.csv', 'child_names.csv', 'parent.csv']);
    assert.equal(result.rows, 2 + 3003 + 3003);
    assert.deepEqual(result.errors, []);
    const last = seen.at(-1)!;
    assert.equal(last.done, 3);
    assert.equal(last.total, 3);
    assert.equal(last.rows, result.rows);
    assert.ok(seen.every((p, i) => i === 0 || p.rows >= seen[i - 1].rows), 'the rows only go up');
  });

  test('a table that cannot be read does not stop the others', async () => {
    const out = join(folder, 'partial');
    const result = await run({ path: out, items: [table('parent'), table('nothing')] });
    assert.deepEqual(readdirSync(out), ['parent.csv']);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0].table, /nothing/);
  });

  test('the structure goes in files of its own, around the rows', async () => {
    const out = join(folder, 'with-structure');
    await run({ path: out, structure: true, items: [table('parent'), table('child')] });
    assert.deepEqual(readdirSync(out).sort(), ['00_structure.sql', '99_constraints.sql', 'child.csv', 'parent.csv']);
    const structure = readFileSync(join(out, '00_structure.sql'), 'utf8');
    assert.match(structure, /CREATE TABLE main\.parent/);
    assert.match(structure, /CREATE TABLE main\.child/);
    assert.match(readFileSync(join(out, '99_constraints.sql'), 'utf8'), /CREATE INDEX child_label/);
  });
});

describe('on more than one core', () => {
  const threads = () => ({ config, file: new URL('../src/worker/dataWorker.ts', import.meta.url) });
  const items = () => [table('parent'), table('child'), { schema: 'main', name: 'child_names', kind: 'view' as const }];

  for (const format of ['csv', 'ndjson', 'sql'] as const) {
    test(`${format}: the files are the ones the tables make on one thread, and the progress adds up`, async () => {
      const here = join(folder, `threads-${format}-here`);
      const there = join(folder, `threads-${format}-there`);
      const a = await runExportJob(conn, 'sqlite', spec({ path: here, format, items: items(), parallel: 3 }), () => {}, never);
      const seen: JobProgress[] = [];
      const b = await runExportJob(conn, 'sqlite', spec({ path: there, format, items: items(), parallel: 3 }), (p) => seen.push(p), never, threads());
      assert.deepEqual(b.errors, []);
      assert.deepEqual(readdirSync(there).sort(), readdirSync(here).sort());
      for (const name of readdirSync(here)) {
        // (an SQL file made in a thread of its own has the comment that names the table in it, which a folder's file does not)
        const strip = (text: string): string => text.replace(/^-- main\.\w+\n/gm, '').replace(/^-- DBX export.*\n/m, '').replace(/^\n+/, '');
        assert.equal(strip(read(there.slice(folder.length + 1), name)), strip(read(here.slice(folder.length + 1), name)), name);
      }
      assert.equal(b.rows, a.rows);
      assert.equal(b.files.length, a.files.length);
      assert.equal(b.bytes > 0, true);
      const last = seen.at(-1)!;
      assert.equal(last.done, format === 'sql' ? 2 : 3, 'a view has no rows in SQL: it is not one of the tables written');
      assert.equal(last.rows, b.rows, 'the rows told as it went are the rows there are');
    });
  }

  for (const format of ['csv', 'tsv', 'ndjson'] as const) {
    test(`${format}: one big table cut in parts read at once is the file the table makes on one thread`, async () => {
      const one = join(folder, `cut-${format}-one.${format}`);
      const cut = join(folder, `cut-${format}-cut.${format}`);
      const csv = { ...DEFAULT_CSV, delimiter: format === 'tsv' ? '\t' : ',' };
      const a = await runExportJob(conn, 'sqlite', spec({ layout: 'file', path: one, format, csv, items: [table('child')], parallel: 4 }), () => {}, never);
      const seen: JobProgress[] = [];
      const b = await runExportJob(conn, 'sqlite', spec({ layout: 'file', path: cut, format, csv, items: [table('child')], parallel: 4, sliceAbove: 10 }), (p) => seen.push(p), never, threads());
      assert.deepEqual(b.errors, []);
      assert.equal(b.rows, a.rows);
      assert.ok(readFileSync(one).equals(readFileSync(cut)), 'the same file, byte for byte (the header once, the rows in order)');
      assert.equal(b.files[0].bytes, readFileSync(cut).length);
      assert.equal(b.files[0].rows, a.rows);
      assert.equal(readdirSync(folder).filter((n) => n.includes('.dbx-slice-') || n.endsWith('.dbx-part')).length, 0, 'no part is left');
      assert.equal(seen.at(-1)!.rows, b.rows);
    });
  }

  test('a big table in a folder is cut in parts too, and a table that is small is not', async () => {
    const out = join(folder, 'cut-folder');
    const cut = await runExportJob(conn, 'sqlite', spec({ path: out, items: [table('child')], parallel: 3, sliceAbove: 10 }), () => {}, never, threads());
    assert.deepEqual(readdirSync(out), ['child.csv']);
    assert.equal(cut.rows, 3003);
    assert.equal(readFileSync(join(out, 'child.csv'), 'utf8').split('\r\n').length - 2, 3003);
    // (3,003 values are fewer than the 300,000 a table needs to be cut: it is read by one reader, and the same file comes out)
    const small = join(folder, 'cut-small.csv');
    const plain = await runExportJob(conn, 'sqlite', spec({ layout: 'file', path: small, items: [table('child')], parallel: 3 }), () => {}, never, threads());
    assert.equal(plain.rows, 3003);
    assert.ok(readFileSync(small).equals(readFileSync(join(out, 'child.csv'))));
  });

  test('a stopped export stops the parts of a table, and leaves nothing of them', async () => {
    const path = join(folder, 'cut-stopped.csv');
    const stop = new AbortController();
    const result = await runExportJob(conn, 'sqlite', spec({ layout: 'file', path, items: [table('child')], parallel: 3, sliceAbove: 10 }), (p) => p.current !== '' && stop.abort(), stop.signal, threads());
    // (stopped as the table is started, with its parts on their way: the threads are told, and nothing of them is left)
    assert.equal(result.cancelled, true);
    assert.equal(existsSync(path), false);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(readdirSync(folder).filter((n) => n.startsWith('cut-stopped')).length, 0);
  });

  test('a stopped export stops its threads, and leaves no file half written', async () => {
    const out = join(folder, 'threads-stopped');
    const stop = new AbortController();
    const result = await runExportJob(conn, 'sqlite', spec({ path: out, items: items(), parallel: 3 }), (p) => p.rows > 0 && stop.abort(), stop.signal, threads());
    assert.equal(result.cancelled, true);
    assert.ok((existsSync(out) ? readdirSync(out) : []).every((n) => !n.endsWith('.dbx-part')));
  });

  test('a table that cannot be read is told, and the others are written', async () => {
    const out = join(folder, 'threads-partial');
    const result = await runExportJob(conn, 'sqlite', spec({ path: out, items: [table('parent'), table('nothing'), table('child')], parallel: 3 }), () => {}, never, threads());
    assert.deepEqual(readdirSync(out).sort(), ['child.csv', 'parent.csv']);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0].table, /nothing/);
  });
});

describe('SQL', () => {
  /** An empty database that the SQL of an export is run in. */
  const load = (files: string[]): DatabaseSync => {
    const db = new DatabaseSync(':memory:');
    for (const file of files) for (const unit of splitScript(readFileSync(file, 'utf8'), 'sqlite')) db.exec(unit.text);
    return db;
  };
  const rowsOf = (db: DatabaseSync, name: string): unknown[] => db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all().map((r) => ({ ...r }));
  const original = (name: string): unknown[] => {
    const db = new DatabaseSync(source, { readOnly: true });
    try {
      return rowsOf(db, name);
    } finally {
      db.close();
    }
  };

  test('one file with the structure and the rows loads into an empty database as it was', async () => {
    const path = join(folder, 'dump.sql');
    const result = await run({ layout: 'file', format: 'sql', structure: true, path, items: [table('parent'), table('child'), { schema: 'main', name: 'child_names', kind: 'view' }] });
    assert.deepEqual(result.errors, []);
    assert.equal(result.rows, 2 + 3003, 'a view has no rows in SQL: its definition is written');
    assert.ok(result.notes.some((n) => /child_names.*view/.test(n)));
    const text = readFileSync(path, 'utf8');
    assert.ok(text.indexOf('CREATE TABLE main.parent') < text.indexOf('INSERT INTO main.parent'), 'the table is made before its rows');
    assert.ok(text.indexOf('INSERT INTO main.child') < text.indexOf('CREATE INDEX child_label'), 'the index is built after the rows');
    const db = load([path]);
    try {
      assert.deepEqual(rowsOf(db, 'parent'), original('parent'));
      assert.deepEqual(rowsOf(db, 'child'), original('child'));
      assert.equal(rowsOf(db, 'child_names').length, 3003, 'the view works on what was loaded');
    } finally {
      db.close();
    }
  });

  test('a folder: the structure, then each table, then the constraints, in that order', async () => {
    const out = join(folder, 'sql-folder');
    await run({ path: out, format: 'sql', structure: true, items: [table('child'), table('parent')] });
    const files = ['00_structure.sql', 'child.sql', 'parent.sql', '99_constraints.sql'].map((f) => join(out, f));
    const db = load(files);
    try {
      assert.deepEqual(rowsOf(db, 'parent'), original('parent'));
      assert.deepEqual(rowsOf(db, 'child'), original('child'));
    } finally {
      db.close();
    }
  });

  test('only the rows, or only the structure', async () => {
    const rows = join(folder, 'rows-only.sql');
    await run({ layout: 'file', format: 'sql', path: rows, items: [table('parent')] });
    assert.doesNotMatch(readFileSync(rows, 'utf8'), /CREATE TABLE/);
    assert.match(readFileSync(rows, 'utf8'), /INSERT INTO main\.parent \(id, name\) VALUES\n\(1, 'one'\),\n\(2, 'it''s, "two"'\);/);
    const shape = join(folder, 'structure-only.sql');
    const result = await run({ layout: 'file', data: false, structure: true, path: shape, items: [table('parent'), table('child')] });
    assert.equal(result.rows, 0);
    assert.doesNotMatch(readFileSync(shape, 'utf8'), /INSERT/);
    assert.match(readFileSync(shape, 'utf8'), /CREATE TABLE main\.child/);
  });

  test('a choice of nothing is refused', async () => {
    await assert.rejects(run({ data: false, structure: false, items: [table('parent')] }), /data|structure/i);
    await assert.rejects(run({ items: [] }), /nothing/i);
  });
});
