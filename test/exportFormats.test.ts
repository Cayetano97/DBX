// The files an export writes: what a row looks like in each format, and how a table is split in what makes it and what waits for the rows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyTable, type ColumnDef, type TableDef } from '../src/ddl/model.ts';
import { DEFAULT_CSV } from '../src/worker/csv.ts';
import { jsonValue, makeFormatter, sqlValue, type FormatterInput, type RowFormatter } from '../src/worker/exportFormats.ts';
import { schemaStatements, tableStructure, viewStatement } from '../src/worker/exportStructure.ts';
import type { ColumnInfo, TypeKind } from '../src/worker/protocol.ts';

const col = (name: string, kind: TypeKind, type = kind): ColumnInfo => ({ name, type, nullable: true, isKey: false, kind });

const input = (over: Partial<FormatterInput> & Pick<FormatterInput, 'format' | 'columns'>): FormatterInput => ({ csv: DEFAULT_CSV, dialect: 'pg', schema: 'public', table: 't', ...over });

/** Everything a formatter writes for these rows, as one text. */
const write = (formatter: RowFormatter, rows: (string | null)[][]): string => formatter.head() + rows.map((r) => formatter.row(r)).join('') + formatter.tail();

test('csv: a header, booleans written the same way, and the options', () => {
  const columns = [col('id', 'number'), col('ok', 'boolean'), col('name', 'text')];
  const text = write(makeFormatter(input({ format: 'csv', columns })), [['1', 't', 'a,b'], ['2', '0', null]]);
  assert.equal(text, 'id,ok,name\r\n1,true,"a,b"\r\n2,false,\r\n');
  const excel = write(makeFormatter(input({ format: 'csv', columns, csv: { ...DEFAULT_CSV, delimiter: ';', bom: true, header: false, newline: '\n' } })), [['1', 't', 'x']]);
  assert.equal(excel, '﻿1;true;x\n');
});

test('json: numbers, booleans and json columns keep their type, and what JSON has no number for stays text', () => {
  assert.equal(jsonValue(col('n', 'number'), '12.50'), '12.50');
  assert.equal(jsonValue(col('n', 'number'), '-3'), '-3');
  assert.equal(jsonValue(col('n', 'number'), 'NaN'), '"NaN"');
  assert.equal(jsonValue(col('n', 'number'), '+1'), '"+1"', 'a plus sign is not JSON');
  assert.equal(jsonValue(col('n', 'number'), '.5'), '".5"');
  assert.equal(jsonValue(col('n', 'number'), '007'), '"007"');
  assert.equal(jsonValue(col('b', 'boolean'), 't'), 'true');
  assert.equal(jsonValue(col('b', 'boolean'), '0'), 'false');
  assert.equal(jsonValue(col('j', 'json'), ' {"a": [1, 2]} '), '{"a": [1, 2]}');
  assert.equal(jsonValue(col('j', 'json'), '{broken'), '"{broken"');
  assert.equal(jsonValue(col('s', 'text'), 'say "hi"\n'), '"say \\"hi\\"\\n"');
  assert.equal(jsonValue(col('s', 'text'), null), 'null');
});

test('json and ndjson: an array of objects, and an object a line', () => {
  const columns = [col('id', 'number'), col('name', 'text')];
  const rows = [['1', 'a'], ['2', null]];
  const array = write(makeFormatter(input({ format: 'json', columns })), rows);
  assert.deepEqual(JSON.parse(array), [{ id: 1, name: 'a' }, { id: 2, name: null }]);
  assert.equal(write(makeFormatter(input({ format: 'json', columns })), []), '[]\n');
  assert.deepEqual(JSON.parse(write(makeFormatter(input({ format: 'json', columns })), [])), []);
  const lines = write(makeFormatter(input({ format: 'ndjson', columns })), rows);
  assert.equal(lines, '{"id":1,"name":"a"}\n{"id":2,"name":null}\n');
  assert.deepEqual(lines.trim().split('\n').map((l) => JSON.parse(l)), [{ id: 1, name: 'a' }, { id: 2, name: null }]);
});

test('sql: a value as each engine reads it', () => {
  const text = col('s', 'text');
  assert.equal(sqlValue('pg', text, "it's"), "'it''s'");
  assert.equal(sqlValue('mssql', text, 'ñ'), "N'ñ'");
  assert.equal(sqlValue('mysql', text, 'a\\b'), "'a\\\\b'", 'MySQL reads a backslash as an escape');
  assert.equal(sqlValue('pg', text, null), 'NULL');
  const number = col('n', 'number');
  assert.equal(sqlValue('pg', number, '12.50'), '12.50');
  assert.equal(sqlValue('pg', number, 'NaN'), "'NaN'", 'a number SQL has no literal for is text the server converts');
  const bool = col('b', 'boolean');
  assert.equal(sqlValue('pg', bool, 't'), 'true');
  assert.equal(sqlValue('mssql', bool, 'true'), '1');
  assert.equal(sqlValue('sqlite', bool, '0'), '0');
  const bin = col('x', 'binary');
  assert.equal(sqlValue('pg', bin, '\\xdeadbeef'), "'\\xdeadbeef'");
  assert.equal(sqlValue('mssql', bin, '0xDEADBEEF'), '0xDEADBEEF');
  assert.equal(sqlValue('mysql', bin, '0xCAFE'), "X'CAFE'");
  assert.equal(sqlValue('sqlite', bin, '0x00ff'), "X'00ff'");
  assert.equal(sqlValue('oracle', bin, '0xCAFE'), "HEXTORAW('CAFE')");
  assert.equal(sqlValue('mssql', bin, '0x'), '0x');
  assert.equal(sqlValue('mysql', bin, 'not hex'), "'not hex'");
  const when = col('d', 'datetime');
  assert.equal(sqlValue('oracle', when, '2026-01-02T03:04:05'), "TIMESTAMP '2026-01-02 03:04:05'");
  assert.equal(sqlValue('oracle', when, '2026-01-02'), "DATE '2026-01-02'");
  assert.equal(sqlValue('pg', when, '2026-01-02 03:04:05'), "'2026-01-02 03:04:05'");
});

test('sql: Oracle writes a long text in pieces (a literal is 4000 bytes at most)', () => {
  const value = sqlValue('oracle', col('s', 'text'), 'x'.repeat(2500));
  const pieces = value.split(' || ');
  assert.equal(pieces.length, 3);
  assert.ok(pieces.every((p) => p.startsWith("TO_CLOB('") && p.length < 1100));
  assert.equal(sqlValue('oracle', col('s', 'text'), 'short'), "'short'");
});

test('sql: rows in statements of a size the engine takes', () => {
  const columns = [col('id', 'number'), col('name', 'text')];
  const rows = Array.from({ length: 600 }, (_, i) => [String(i), `n${i}`]);
  const statements = (dialect: FormatterInput['dialect']) => write(makeFormatter(input({ format: 'sql', columns, dialect })), rows).split(';\n').filter((s) => s !== '');
  const pg = statements('pg');
  assert.equal(pg.length, 3, '250 rows, 250 rows, 100 rows');
  assert.ok(pg[0].startsWith('INSERT INTO public.t (id, name) VALUES\n(0, \'n0\'),\n(1'));
  assert.equal(pg[0].split('\n').length, 251);
  assert.equal(statements('mssql').length, 2, 'SQL Server takes 1000 rows in a VALUES list: 500 here');
  const oracle = statements('oracle');
  assert.equal(oracle.length, 6, 'Oracle has no multi-row VALUES: INSERT ALL, 450 columns of rows at most');
  assert.ok(oracle[0].startsWith('INSERT ALL\n  INTO "public"."t" ("id", "name") VALUES (0, \'n0\')'), 'Oracle folds a name that is not quoted to upper case: lower case names are quoted');
  assert.ok(oracle[0].endsWith('SELECT 1 FROM DUAL'));
  assert.equal(write(makeFormatter(input({ format: 'sql', columns })), []), '', 'a table with no rows writes nothing');
});

test('sql: an identity that is written, and the sequence that follows the rows', () => {
  const columns = [col('id', 'number'), col('name', 'text')];
  const mssql = write(makeFormatter(input({ format: 'sql', columns, dialect: 'mssql', schema: 'dbo', facts: { identityInsert: true } })), [['1', 'a']]);
  assert.equal(mssql, "SET IDENTITY_INSERT [dbo].[t] ON;\nINSERT INTO [dbo].[t] ([id], [name]) VALUES\n(1, N'a');\nSET IDENTITY_INSERT [dbo].[t] OFF;\n");
  const pg = write(makeFormatter(input({ format: 'sql', columns, facts: { overridingSystem: true, sequences: ['id'] } })), [['1', 'a']]);
  assert.match(pg, /INSERT INTO public\.t \(id, name\) OVERRIDING SYSTEM VALUE VALUES\n\(1, 'a'\);\n/);
  assert.match(pg, /SELECT setval\(pg_get_serial_sequence\('public\.t', 'id'\), COALESCE\(MAX\(id\), 1\), MAX\(id\) IS NOT NULL\) FROM public\.t;\n$/);
});

const column = (name: string, type: string, over: Partial<ColumnDef> = {}): ColumnDef => ({ name, type, nullable: false, ...over });

function twoTables(): { parent: TableDef; child: TableDef } {
  const parent = { ...emptyTable('public', 'parent'), columns: [column('id', 'integer')], primaryKey: { name: 'parent_pkey', columns: [{ name: 'id' }] } };
  const child: TableDef = {
    ...emptyTable('public', 'child'),
    columns: [column('id', 'integer'), column('parent_id', 'integer')],
    primaryKey: { name: 'child_pkey', columns: [{ name: 'id' }] },
    foreignKeys: [{ name: 'child_parent_fk', columns: ['parent_id'], refSchema: 'public', refTable: 'parent', refColumns: ['id'], onDelete: 'cascade', onUpdate: 'no action' }],
    indexes: [{ name: 'child_parent_idx', unique: false, columns: [{ name: 'parent_id' }], include: [] }],
  };
  return { parent, child };
}

test('structure: foreign keys and indexes wait for the rows, so tables can be made in any order', () => {
  const { child } = twoTables();
  const pg = tableStructure(child, 'pg');
  assert.match(pg.create, /^CREATE TABLE public\.child \(/);
  assert.doesNotMatch(pg.create, /FOREIGN KEY/);
  assert.equal(pg.after.length, 2);
  assert.match(pg.after[0], /^ALTER TABLE public\.child ADD CONSTRAINT child_parent_fk FOREIGN KEY \(parent_id\) REFERENCES public\.parent \(id\) ON DELETE CASCADE;$/);
  assert.match(pg.after[1], /^CREATE INDEX child_parent_idx ON public\.child \(parent_id\);$/);
});

test('structure: SQLite cannot add a foreign key later, so it stays in CREATE TABLE', () => {
  const { child } = twoTables();
  const sqlite = tableStructure({ ...child, schema: 'main', foreignKeys: child.foreignKeys.map((k) => ({ ...k, refSchema: 'main' })) }, 'sqlite');
  assert.match(sqlite.create, /FOREIGN KEY \(parent_id\) REFERENCES parent \(id\)/, 'and the table it points to has no schema in front of it');
  assert.deepEqual(sqlite.after.map((s) => s.split(' ')[0]), ['CREATE'], 'only the index is left for later');
});

test('structure: comments come after the table, and what the model leaves out is said above it', () => {
  const table: TableDef = { ...emptyTable('public', 't'), columns: [column('id', 'integer', { comment: 'the key' })], comment: 'a table', notes: ['inherits from base'] };
  const parts = tableStructure(table, 'pg');
  assert.ok(parts.create.startsWith('-- inherits from base\nCREATE TABLE'));
  assert.deepEqual(parts.after, ["COMMENT ON TABLE public.t IS 'a table';", "COMMENT ON COLUMN public.t.id IS 'the key';"]);
});

test('structure: the schemas that are not there already', () => {
  assert.deepEqual(schemaStatements('pg', ['public', 'sales']), ['CREATE SCHEMA IF NOT EXISTS sales;']);
  assert.deepEqual(schemaStatements('mssql', ['dbo', 'sales']), ["IF SCHEMA_ID(N'sales') IS NULL EXEC(N'CREATE SCHEMA [sales]');"]);
  assert.deepEqual(schemaStatements('mysql', ['shop']), []);
  assert.deepEqual(schemaStatements('sqlite', ['main']), []);
});

test('structure: a view is its definition, and SQL Server wants it alone in its batch', () => {
  assert.equal(viewStatement('pg', 'view', 'public', 'v', { text: 'SELECT 1' }, 16), 'CREATE OR REPLACE VIEW public.v AS\nSELECT 1;');
  assert.equal(viewStatement('mssql', 'view', 'dbo', 'v', { text: 'CREATE VIEW dbo.v AS SELECT 1' }, 16), 'GO\nCREATE VIEW dbo.v AS SELECT 1\nGO');
  assert.equal(viewStatement('pg', 'view', 'public', 'v', { text: null, note: 'encrypted' }, 16), '-- public.v: encrypted');
});
