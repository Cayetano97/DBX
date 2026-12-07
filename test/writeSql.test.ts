import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ColumnInfo, ColumnWrite, WriteOp } from '../src/worker/protocol.ts';
import type { MssqlColumn } from '../src/worker/sql.ts';
import { buildStatements, conflictMessage, inlineParams, previewSql, type WriteShape } from '../src/worker/writeSql.ts';

const v = (text: string) => ({ t: 'v', v: text }) as const;
const NULL = { t: 'null' } as const;
const DEFAULT = { t: 'default' } as const;
const open: ColumnWrite = { insertable: true, updatable: true, hasDefault: false };

function pgShape(keyColumns = ['id']): WriteShape {
  const columns: ColumnInfo[] = [
    { name: 'id', type: 'integer', nullable: false, isKey: true, kind: 'number' },
    { name: 'name', type: 'text', nullable: true, isKey: false, kind: 'text' },
    { name: 'qty', type: 'integer', nullable: true, isKey: false, kind: 'number' },
    { name: 'doc', type: 'json', nullable: true, isKey: false, kind: 'json' },
    { name: 'we"ird', type: 'text', nullable: true, isKey: false, kind: 'text' },
    { name: 'region', type: 'text', nullable: false, isKey: false, kind: 'text' },
    { name: 'a$1', type: 'text', nullable: true, isKey: false, kind: 'text' },
  ];
  return { engine: 'pg', rel: '"public"."items"', columns, write: columns.map(() => open), keyColumns, cap: 4096 };
}

const ms = (name: string, typeName: string, type: string, kind: ColumnInfo['kind'], maxLength = 4): MssqlColumn => ({ name, type, kind, typeName, maxLength, nullable: true, isKey: false });

function mssqlShape(keyColumns = ['id']): WriteShape {
  const columns: MssqlColumn[] = [
    ms('id', 'int', 'int', 'number'),
    ms('code', 'varchar', 'varchar(10)', 'text', 10),
    ms('name', 'nvarchar', 'nvarchar(50)', 'text', 100),
    ms('created', 'datetime2', 'datetime2(7)', 'datetime', 8),
    ms('flag', 'bit', 'bit', 'boolean', 1),
    ms('blob', 'varbinary', 'varbinary(max)', 'binary', -1),
    ms('note', 'nvarchar', 'nvarchar(max)', 'text', -1),
    ms('seq', 'int', 'int', 'number'),
    ms('a@p1', 'nvarchar', 'nvarchar(10)', 'text', 20),
  ];
  const write = columns.map((c): ColumnWrite => (c.name === 'seq' ? { insertable: false, updatable: false, hasDefault: true } : open));
  return { engine: 'mssql', rel: '[dbo].[items]', columns, write, keyColumns, cap: 4096 };
}

const only = (shape: WriteShape, op: WriteOp) => {
  const statements = buildStatements(shape, [op]);
  assert.equal(statements.length, 1);
  return statements[0];
};

test('PostgreSQL update: set the cells, find the row by key, and check the values it started from', () => {
  const s = only(pgShape(), {
    type: 'update', key: ['1'],
    cells: [{ column: 'name', original: 'old', value: v('new') }, { column: 'qty', original: '4', value: v('5') }],
  });
  assert.equal(s.sql, 'UPDATE "public"."items" SET "name" = $1, "qty" = $2 WHERE "id" = $3 AND "name" = $4 AND "qty" = $5');
  assert.deepEqual(s.params.map((p) => p.value), ['new', '5', '1', 'old', '4']);
  assert.deepEqual(s.params.map((p) => p.numeric), [false, true, true, false, true]);
  assert.equal(s.label, 'Update row id=1');
});

test('PostgreSQL update: NULL originals are IS NULL, NULL and DEFAULT are written as keywords', () => {
  const a = only(pgShape(), { type: 'update', key: ['1'], cells: [{ column: 'name', original: null, value: v('x') }] });
  assert.equal(a.sql, 'UPDATE "public"."items" SET "name" = $1 WHERE "id" = $2 AND "name" IS NULL');
  assert.deepEqual(a.params.map((p) => p.value), ['x', '1']);
  const b = only(pgShape(), { type: 'update', key: ['1'], cells: [{ column: 'name', original: 'a', value: NULL }, { column: 'qty', original: '1', value: DEFAULT }] });
  assert.equal(b.sql, 'UPDATE "public"."items" SET "name" = NULL, "qty" = DEFAULT WHERE "id" = $1 AND "name" = $2 AND "qty" = $3');
});

test('PostgreSQL update: json has no equality operator, so its text is compared; key columns are not compared twice', () => {
  const a = only(pgShape(), { type: 'update', key: ['1'], cells: [{ column: 'doc', original: '{"a": 1}', value: v('{"a": 2}') }] });
  assert.equal(a.sql, 'UPDATE "public"."items" SET "doc" = $1 WHERE "id" = $2 AND "doc"::text = $3');
  const b = only(pgShape(), { type: 'update', key: ['1'], cells: [{ column: 'id', original: '1', value: v('2') }] });
  assert.equal(b.sql, 'UPDATE "public"."items" SET "id" = $1 WHERE "id" = $2');
  assert.deepEqual(b.params.map((p) => p.value), ['2', '1']);
});

test('composite keys and awkward names', () => {
  const s = only(pgShape(['id', 'region']), { type: 'update', key: ['1', 'eu'], cells: [{ column: 'we"ird', original: 'a', value: v('b') }] });
  assert.equal(s.sql, 'UPDATE "public"."items" SET "we""ird" = $1 WHERE "id" = $2 AND "region" = $3 AND "we""ird" = $4');
  assert.equal(s.label, 'Update row id=1, region=eu');
  assert.equal(only(pgShape(['id', 'region']), { type: 'delete', key: ['1', 'eu'] }).sql, 'DELETE FROM "public"."items" WHERE "id" = $1 AND "region" = $2');
});

test('delete and insert', () => {
  const del = only(pgShape(), { type: 'delete', key: ['7'] });
  assert.equal(del.sql, 'DELETE FROM "public"."items" WHERE "id" = $1');
  assert.deepEqual(del.params, [{ type: 'text', value: '7', numeric: true }]);
  const ins = only(pgShape(), { type: 'insert', cells: [{ column: 'name', value: v('n') }, { column: 'qty', value: NULL }, { column: 'doc', value: DEFAULT }] });
  assert.equal(ins.sql, 'INSERT INTO "public"."items" ("name", "qty") VALUES ($1, NULL)');
  assert.deepEqual(ins.params.map((p) => p.value), ['n']);
  assert.equal(only(pgShape(), { type: 'insert', cells: [] }).sql, 'INSERT INTO "public"."items" DEFAULT VALUES');
  assert.equal(only(pgShape(), { type: 'insert', cells: [{ column: 'name', value: DEFAULT }] }).sql, 'INSERT INTO "public"."items" DEFAULT VALUES');
});

test('deletes run first, then updates, then inserts, and each statement says which operation it came from', () => {
  const ops: WriteOp[] = [
    { type: 'insert', cells: [{ column: 'name', value: v('new') }] },
    { type: 'update', key: ['1'], cells: [{ column: 'name', original: 'a', value: v('b') }] },
    { type: 'delete', key: ['2'] },
    { type: 'delete', key: ['3'] },
  ];
  const statements = buildStatements(pgShape(), ops);
  assert.deepEqual(statements.map((s) => [s.kind, s.op]), [['delete', 2], ['delete', 3], ['update', 1], ['insert', 0]]);
});

test('what cannot be written is refused before any SQL is built', () => {
  const shape = pgShape();
  assert.throws(() => buildStatements(shape, [{ type: 'delete', key: ['1', '2'] }]), /key has 2 values/);
  assert.throws(() => buildStatements(shape, [{ type: 'update', key: ['1'], cells: [{ column: 'nope', original: null, value: v('x') }] }]), /no column "nope"/);
  assert.throws(() => buildStatements(shape, [{ type: 'update', key: ['1'], cells: [] }]), /without changes/);
  const locked: WriteShape = { ...shape, write: shape.write.map((w, i) => (i === 1 ? { insertable: false, updatable: false, hasDefault: true } : w)) };
  assert.throws(() => buildStatements(locked, [{ type: 'update', key: ['1'], cells: [{ column: 'name', original: null, value: v('x') }] }]), /cannot be changed/);
  assert.throws(() => buildStatements(locked, [{ type: 'insert', cells: [{ column: 'name', value: v('x') }] }]), /cannot be given a value/);
  assert.equal(buildStatements(locked, [{ type: 'insert', cells: [{ column: 'name', value: DEFAULT }] }])[0].sql, 'INSERT INTO "public"."items" DEFAULT VALUES', 'DEFAULT for a generated column just leaves it out');
});

test('SQL Server update: dates are compared the way they were read, varchar keys stay varchar, binary is converted from hex', () => {
  const s = only(mssqlShape(['code']), {
    type: 'update', key: ['ab1'],
    cells: [
      { column: 'created', original: '2024-02-29 13:45:10.1234567', value: v('2024-03-01 00:00:00') },
      { column: 'blob', original: '0xCAFE', value: v('0xBEEF') },
      { column: 'note', original: 'x', value: v('y') },
      { column: 'name', original: null, value: NULL },
    ],
  });
  assert.equal(
    s.sql,
    'UPDATE [dbo].[items] SET [created] = @p1, [blob] = CONVERT(varbinary(max), @p2, 1), [note] = @p3, [name] = NULL WHERE [code] = @p4' +
      ' AND CONVERT(nvarchar(40), [created], 121) = @p5 AND CONVERT(varchar(4104), SUBSTRING([blob], 1, 2049), 1) = @p6 AND LEFT([note], 4097) = @p7 AND [name] IS NULL',
  );
  assert.deepEqual(s.params.map((p) => p.type), ['text', 'text', 'text', 'varchar', 'text', 'text', 'text']);
  assert.deepEqual(s.params.map((p) => p.value), ['2024-03-01 00:00:00', '0xBEEF', 'y', 'ab1', '2024-02-29 13:45:10.1234567', '0xCAFE', 'x']);
});

test('SQL Server insert leaves identity columns to the server', () => {
  const s = only(mssqlShape(), { type: 'insert', cells: [{ column: 'name', value: v('n') }, { column: 'seq', value: DEFAULT }, { column: 'flag', value: v('true') }] });
  assert.equal(s.sql, 'INSERT INTO [dbo].[items] ([name], [flag]) VALUES (@p1, @p2)');
  assert.equal(only(mssqlShape(), { type: 'insert', cells: [{ column: 'seq', value: DEFAULT }] }).sql, 'INSERT INTO [dbo].[items] DEFAULT VALUES');
  assert.equal(only(mssqlShape(), { type: 'delete', key: ['3'] }).sql, 'DELETE FROM [dbo].[items] WHERE [id] = @p1');
});

test('the preview writes the values in: quoted text, bare numbers, NULL, and identifiers untouched', () => {
  const pg = only(pgShape(), { type: 'update', key: ['1'], cells: [{ column: 'name', original: null, value: v("it's") }, { column: 'qty', original: '4', value: v('5') }, { column: 'a$1', original: 'o', value: NULL }] });
  assert.equal(inlineParams('pg', pg), `UPDATE "public"."items" SET "name" = 'it''s', "qty" = 5, "a$1" = NULL WHERE "id" = 1 AND "name" IS NULL AND "qty" = 4 AND "a$1" = 'o'`);
  const sql = only(mssqlShape(), { type: 'update', key: ['1'], cells: [{ column: 'a@p1', original: 'o', value: v("it's") }] });
  assert.equal(inlineParams('mssql', sql), `UPDATE [dbo].[items] SET [a@p1] = N'it''s' WHERE [id] = 1 AND [a@p1] = N'o'`);
  const tricky: WriteShape = { ...pgShape(), columns: pgShape().columns.map((c) => (c.name === 'name' ? { ...c, name: 'say "$1"' } : c)) };
  assert.equal(inlineParams('pg', only(tricky, { type: 'update', key: ['1'], cells: [{ column: 'say "$1"', original: null, value: v('x') }] })), `UPDATE "public"."items" SET "say ""$1""" = 'x' WHERE "id" = 1 AND "say ""$1""" IS NULL`);
});

test('the preview is a transaction a person can read and run', () => {
  const statements = buildStatements(pgShape(), [{ type: 'delete', key: ['2'] }, { type: 'insert', cells: [{ column: 'name', value: v('n') }] }]);
  assert.equal(
    previewSql('pg', statements),
    [
      '-- DBX preview. These statements run in one transaction when you save; nothing has been executed.',
      'BEGIN;',
      '-- Delete row id=2',
      'DELETE FROM "public"."items" WHERE "id" = 2;',
      '-- Insert a row',
      `INSERT INTO "public"."items" ("name") VALUES ('n');`,
      'COMMIT;',
      '',
    ].join('\n'),
  );
  assert.match(previewSql('mssql', buildStatements(mssqlShape(), [{ type: 'delete', key: ['2'] }])), /^-- DBX preview.*\nBEGIN TRANSACTION;\n-- Delete row id=2\nDELETE FROM \[dbo\]\.\[items\] WHERE \[id\] = 2;\nCOMMIT TRANSACTION;\n$/);
});

test('conflicts name the row', () => {
  const [update] = buildStatements(pgShape(), [{ type: 'update', key: ['5'], cells: [{ column: 'name', original: 'a', value: v('b') }] }]);
  assert.match(conflictMessage(update), /^Update row id=5: the row was changed or removed/);
  const [del] = buildStatements(pgShape(), [{ type: 'delete', key: ['5'] }]);
  assert.equal(conflictMessage(del), 'Delete row id=5: the row is already gone.');
});
