import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planChanges, planScript, validate } from '../src/ddl/alter.ts';
import { newTable, renameNewTable, startDesign, withoutOrigins } from '../src/ddl/design.ts';
import { emptyTable, type ColumnDef, type TableDef } from '../src/ddl/model.ts';

const column = (name: string, type: string, extra: Partial<ColumnDef> = {}): ColumnDef => ({ name, type, nullable: true, ...extra });

function pgItems(): TableDef {
  const t = emptyTable('shop', 'items');
  t.columns = [
    column('id', 'integer', { nullable: false, identity: { mode: 'by default', start: '1', increment: '1' } }),
    column('name', 'character varying(20)', { nullable: false, default: "'x'::character varying" }),
    column('qty', 'integer'),
    column('note', 'text'),
  ];
  t.primaryKey = { name: 'items_pkey', columns: [{ name: 'id' }] };
  t.uniques = [{ name: 'items_name_key', columns: [{ name: 'name' }] }];
  t.checks = [{ name: 'items_qty_check', expr: 'qty > 0' }];
  t.indexes = [{ name: 'items_qty_idx', unique: false, columns: [{ name: 'qty' }], include: [] }];
  return t;
}

function mssqlItems(): TableDef {
  const t = emptyTable('shop', 'items');
  t.columns = [
    column('id', 'int', { nullable: false, identity: { mode: 'by default', start: '1', increment: '1' } }),
    column('name', 'nvarchar(20)', { nullable: false, default: "(N'x')", defaultName: 'DF_items_name' }),
    column('qty', 'int'),
    column('note', 'nvarchar(max)'),
  ];
  t.primaryKey = { name: 'PK_items', columns: [{ name: 'id' }], clustered: true };
  t.uniques = [{ name: 'UQ_items_name', columns: [{ name: 'name' }] }];
  t.checks = [{ name: 'CK_items_qty', expr: '[qty]>(0)' }];
  t.indexes = [{ name: 'ix_items_qty', unique: false, columns: [{ name: 'qty' }], include: [] }];
  return t;
}

/** The statements that turn the table into what `edit` makes of a copy of it. */
function plan(dialect: 'pg' | 'mssql', edit: (t: TableDef) => void, source = dialect === 'pg' ? pgItems() : mssqlItems()) {
  const current = startDesign(source);
  edit(current);
  return planChanges(source, current, dialect);
}
const sql = (p: ReturnType<typeof plan>): string[] => p.steps.map((s) => s.sql);
const col = (t: TableDef, name: string): ColumnDef => t.columns.find((c) => c.name === name)!;

test('a table that was not edited has nothing to change', () => {
  for (const dialect of ['pg', 'mssql'] as const) {
    const p = plan(dialect, () => {});
    assert.deepEqual([p.steps, p.problems], [[], []]);
  }
});

test('PostgreSQL: adding, dropping and renaming columns', () => {
  const added = plan('pg', (t) => t.columns.push(column('price', 'numeric(10,2)', { default: '0' })));
  assert.deepEqual(sql(added), ['ALTER TABLE shop.items ADD COLUMN price numeric(10,2) DEFAULT 0;']);
  const dropped = plan('pg', (t) => (t.columns = t.columns.filter((c) => c.name !== 'note')));
  assert.deepEqual(sql(dropped), ['ALTER TABLE shop.items DROP COLUMN note;']);
  assert.equal(dropped.steps[0].risky, 'Dropping the column "note" deletes its data.');
  // renaming a column the index, the check and the key are on: they follow by themselves, so only the rename is said
  const renamed = plan('pg', (t) => {
    col(t, 'qty').name = 'quantity';
    t.indexes[0].columns[0].name = 'quantity';
  });
  assert.deepEqual(sql(renamed), ['ALTER TABLE shop.items RENAME COLUMN qty TO quantity;']);
  assert.deepEqual(plan('pg', (t) => (col(t, 'name').name = 'title', (t.uniques[0].columns[0].name = 'title'))).steps.map((s) => s.sql), ['ALTER TABLE shop.items RENAME COLUMN name TO title;']);
  assert.equal(planScript(renamed), '-- Rename the column qty to quantity\nALTER TABLE shop.items RENAME COLUMN qty TO quantity;\n');
});

test('PostgreSQL: type, nullability and default of a column', () => {
  const widened = plan('pg', (t) => (col(t, 'name').type = 'character varying(50)'));
  assert.deepEqual(sql(widened), ['ALTER TABLE shop.items ALTER COLUMN name TYPE character varying(50);']);
  assert.equal(widened.steps[0].risky, undefined);
  const recast = plan('pg', (t) => (col(t, 'name').type = 'integer'));
  assert.deepEqual(sql(recast), [
    'ALTER TABLE shop.items ALTER COLUMN name DROP DEFAULT;',
    'ALTER TABLE shop.items ALTER COLUMN name TYPE integer USING name::integer;',
    "ALTER TABLE shop.items ALTER COLUMN name SET DEFAULT 'x'::character varying;",
  ]);
  assert.match(recast.steps[1].risky ?? '', /Changing "name" from character varying\(20\) to integer can fail, or lose values/);
  assert.deepEqual(sql(plan('pg', (t) => (col(t, 'qty').type = 'bigint'))), ['ALTER TABLE shop.items ALTER COLUMN qty TYPE bigint;']);
  assert.deepEqual(sql(plan('pg', (t) => (col(t, 'qty').type = 'int8'))), ['ALTER TABLE shop.items ALTER COLUMN qty TYPE int8;']);
  assert.deepEqual(sql(plan('pg', (t) => (col(t, 'qty').type = 'int4'))), [], 'a spelling of the same type is not a change');
  assert.deepEqual(sql(plan('pg', (t) => (col(t, 'qty').nullable = false))), ['ALTER TABLE shop.items ALTER COLUMN qty SET NOT NULL;']);
  assert.deepEqual(sql(plan('pg', (t) => (col(t, 'name').nullable = true))), ['ALTER TABLE shop.items ALTER COLUMN name DROP NOT NULL;']);
  assert.deepEqual(sql(plan('pg', (t) => (col(t, 'qty').default = '0'))), ['ALTER TABLE shop.items ALTER COLUMN qty SET DEFAULT 0;']);
  assert.deepEqual(sql(plan('pg', (t) => (col(t, 'name').default = "'y'"))), ["ALTER TABLE shop.items ALTER COLUMN name SET DEFAULT 'y';"]);
  assert.deepEqual(sql(plan('pg', (t) => delete col(t, 'name').default)), ['ALTER TABLE shop.items ALTER COLUMN name DROP DEFAULT;']);
  const collated = plan('pg', (t) => (col(t, 'note').collation = 'pg_catalog."C"'));
  assert.deepEqual(sql(collated), ['ALTER TABLE shop.items ALTER COLUMN note TYPE text COLLATE pg_catalog."C";']);
});

test('PostgreSQL: identity can be added, dropped and tuned', () => {
  assert.deepEqual(sql(plan('pg', (t) => ((col(t, 'qty').nullable = false), (col(t, 'qty').identity = { mode: 'always', start: '100', increment: '10' })))), [
    'ALTER TABLE shop.items ALTER COLUMN qty SET NOT NULL;',
    'ALTER TABLE shop.items ALTER COLUMN qty ADD GENERATED ALWAYS AS IDENTITY (START WITH 100 INCREMENT BY 10);',
  ]);
  assert.deepEqual(sql(plan('pg', (t) => delete col(t, 'id').identity)), ['ALTER TABLE shop.items ALTER COLUMN id DROP IDENTITY;']);
  assert.deepEqual(sql(plan('pg', (t) => (col(t, 'id').identity = { mode: 'always', start: '1', increment: '5', max: '1000', cycle: true }))), [
    'ALTER TABLE shop.items ALTER COLUMN id SET GENERATED ALWAYS;',
    'ALTER TABLE shop.items ALTER COLUMN id SET INCREMENT BY 5;',
    'ALTER TABLE shop.items ALTER COLUMN id SET MAXVALUE 1000;',
    'ALTER TABLE shop.items ALTER COLUMN id SET CYCLE;',
  ]);
  // identity off and a default on, in that order: a default cannot be set while the column is an identity
  assert.deepEqual(sql(plan('pg', (t) => (delete col(t, 'id').identity, (col(t, 'id').default = '0')))), [
    'ALTER TABLE shop.items ALTER COLUMN id DROP IDENTITY;',
    'ALTER TABLE shop.items ALTER COLUMN id SET DEFAULT 0;',
  ]);
});

test('PostgreSQL: keys, checks, foreign keys and indexes', () => {
  // a key that changes is dropped and made again, with the other columns done in between
  assert.deepEqual(sql(plan('pg', (t) => (t.primaryKey!.columns = [{ name: 'id' }, { name: 'name' }]))), [
    'ALTER TABLE shop.items DROP CONSTRAINT items_pkey;',
    'ALTER TABLE shop.items ADD CONSTRAINT items_pkey PRIMARY KEY (id, name);',
  ]);
  assert.deepEqual(sql(plan('pg', (t) => (t.primaryKey!.name = 'items_pk'))), ['ALTER TABLE shop.items RENAME CONSTRAINT items_pkey TO items_pk;']);
  assert.deepEqual(sql(plan('pg', (t) => (t.primaryKey = undefined))), ['ALTER TABLE shop.items DROP CONSTRAINT items_pkey;']);
  assert.deepEqual(sql(plan('pg', (t) => t.uniques.push({ name: 'items_note_key', columns: [{ name: 'note' }] }))), ['ALTER TABLE shop.items ADD CONSTRAINT items_note_key UNIQUE (note);']);
  assert.deepEqual(sql(plan('pg', (t) => (t.checks[0].expr = 'qty >= 0'))), [
    'ALTER TABLE shop.items DROP CONSTRAINT items_qty_check;',
    'ALTER TABLE shop.items ADD CONSTRAINT items_qty_check CHECK (qty >= 0);',
  ]);
  const fk = plan('pg', (t) => t.foreignKeys.push({ name: 'items_fk', columns: ['qty'], refSchema: 'shop', refTable: 'units', refColumns: ['id'], onDelete: 'cascade', onUpdate: 'no action', unchecked: true }));
  assert.deepEqual(sql(fk), ['ALTER TABLE shop.items ADD CONSTRAINT items_fk FOREIGN KEY (qty) REFERENCES shop.units (id) ON DELETE CASCADE NOT VALID;']);
  assert.deepEqual(sql(plan('pg', (t) => (t.indexes = []))), ['DROP INDEX shop.items_qty_idx;']);
  assert.deepEqual(sql(plan('pg', (t) => (t.indexes[0].name = 'items_q'))), ['ALTER INDEX shop.items_qty_idx RENAME TO items_q;']);
  assert.deepEqual(sql(plan('pg', (t) => (t.indexes[0].unique = true))), ['DROP INDEX shop.items_qty_idx;', 'CREATE UNIQUE INDEX items_qty_idx ON shop.items (qty);']);
  assert.deepEqual(sql(plan('pg', (t) => t.indexes.push({ name: 'items_note_idx', unique: false, method: 'hash', columns: [{ name: 'note' }], include: [] }))), ['CREATE INDEX items_note_idx ON shop.items USING hash (note);']);
});

test('PostgreSQL: the order is out of the way, columns, back, table and comments', () => {
  const p = plan('pg', (t) => {
    t.name = 'things';
    t.comment = 'all of them';
    t.indexes = [];
    t.columns = t.columns.filter((c) => c.name !== 'note');
    t.columns.push(column('price', 'integer', { comment: 'what it costs' }));
    col(t, 'qty').comment = 'how many';
    t.uniques.push({ name: 'items_price_key', columns: [{ name: 'price' }] });
  });
  assert.deepEqual(sql(p), [
    'DROP INDEX shop.items_qty_idx;',
    'ALTER TABLE shop.items DROP COLUMN note;',
    'ALTER TABLE shop.items ADD COLUMN price integer;',
    'ALTER TABLE shop.items ADD CONSTRAINT items_price_key UNIQUE (price);',
    'ALTER TABLE shop.items RENAME TO things;',
    "COMMENT ON TABLE shop.things IS 'all of them';",
    "COMMENT ON COLUMN shop.things.qty IS 'how many';",
    "COMMENT ON COLUMN shop.things.price IS 'what it costs';",
  ]);
  const removed = plan('pg', (t) => {
    t.comment = undefined;
    col(t, 'qty').comment = undefined;
  }, Object.assign(pgItems(), { comment: 'old' }));
  assert.deepEqual(sql(removed), ['COMMENT ON TABLE shop.items IS NULL;']);
});

test('SQL Server: a column is lengthened in place, with everything on it left alone', () => {
  assert.deepEqual(sql(plan('mssql', (t) => (col(t, 'name').type = 'nvarchar(50)'))), ['ALTER TABLE [shop].[items] ALTER COLUMN [name] nvarchar(50) NOT NULL;']);
  // the nullability is said again, and so is the collation, or the column would get the database's
  assert.deepEqual(sql(plan('mssql', (t) => ((col(t, 'note').collation = 'Latin1_General_BIN'), (col(t, 'note').nullable = false), (col(t, 'note').type = 'nvarchar(max)')))), [
    'ALTER TABLE [shop].[items] ALTER COLUMN [note] nvarchar(max) COLLATE Latin1_General_BIN NOT NULL;',
  ]);
});

test('SQL Server: when the type changes, what depends on the column is taken off and put back', () => {
  const p = plan('mssql', (t) => (col(t, 'qty').type = 'bigint'));
  assert.deepEqual(sql(p), [
    'ALTER TABLE [shop].[items] DROP CONSTRAINT [CK_items_qty];',
    'DROP INDEX [ix_items_qty] ON [shop].[items];',
    'ALTER TABLE [shop].[items] ALTER COLUMN [qty] bigint NULL;',
    'ALTER TABLE [shop].[items] ADD CONSTRAINT [CK_items_qty] CHECK ([qty]>(0));',
    'CREATE NONCLUSTERED INDEX [ix_items_qty] ON [shop].[items] ([qty]);',
  ]);
  // the default and the unique constraint on a column whose type changes too
  const name = plan('mssql', (t) => (col(t, 'name').type = 'int'));
  assert.deepEqual(sql(name), [
    'ALTER TABLE [shop].[items] DROP CONSTRAINT [UQ_items_name];',
    'ALTER TABLE [shop].[items] DROP CONSTRAINT [DF_items_name];',
    'ALTER TABLE [shop].[items] ALTER COLUMN [name] int NOT NULL;',
    'ALTER TABLE [shop].[items] ADD CONSTRAINT [DF_items_name] DEFAULT (N\'x\') FOR [name];',
    'ALTER TABLE [shop].[items] ADD CONSTRAINT [UQ_items_name] UNIQUE NONCLUSTERED ([name]);',
  ]);
  assert.match(name.steps[2].risky ?? '', /can fail, or lose values/);
});

test('SQL Server: a column that becomes NOT NULL gets its indexes taken off and put back, and nothing else', () => {
  assert.deepEqual(sql(plan('mssql', (t) => (col(t, 'qty').nullable = false))), [
    'DROP INDEX [ix_items_qty] ON [shop].[items];',
    'ALTER TABLE [shop].[items] ALTER COLUMN [qty] int NOT NULL;',
    'CREATE NONCLUSTERED INDEX [ix_items_qty] ON [shop].[items] ([qty]);',
  ]);
  assert.deepEqual(sql(plan('mssql', (t) => (col(t, 'note').nullable = false))), ['ALTER TABLE [shop].[items] ALTER COLUMN [note] nvarchar(max) NOT NULL;']);
  assert.deepEqual(sql(plan('mssql', (t) => (t.columns[0].nullable = true && false))), []);
  const looser = plan('mssql', (t) => (col(t, 'name').nullable = true));
  assert.deepEqual(sql(looser), ['ALTER TABLE [shop].[items] ALTER COLUMN [name] nvarchar(20) NULL;']);
});

test('SQL Server: defaults are constraints with names', () => {
  assert.deepEqual(sql(plan('mssql', (t) => (col(t, 'name').default = "(N'y')"))), [
    'ALTER TABLE [shop].[items] DROP CONSTRAINT [DF_items_name];',
    'ALTER TABLE [shop].[items] ADD CONSTRAINT [DF_items_name] DEFAULT (N\'y\') FOR [name];',
  ]);
  assert.deepEqual(sql(plan('mssql', (t) => delete col(t, 'name').default)), ['ALTER TABLE [shop].[items] DROP CONSTRAINT [DF_items_name];']);
  assert.deepEqual(sql(plan('mssql', (t) => (col(t, 'qty').default = '((0))'))), ["ALTER TABLE [shop].[items] ADD CONSTRAINT [DF_items_qty] DEFAULT ((0)) FOR [qty];"]);
  // a name the server made up is not kept
  const made = mssqlItems();
  Object.assign(col(made, 'name'), { defaultName: 'DF__items__name__3B75D760', defaultSystemNamed: true });
  assert.deepEqual(sql(plan('mssql', (t) => (col(t, 'name').default = "(N'y')"), made)), [
    'ALTER TABLE [shop].[items] DROP CONSTRAINT [DF__items__name__3B75D760];',
    'ALTER TABLE [shop].[items] ADD CONSTRAINT [DF_items_name] DEFAULT (N\'y\') FOR [name];',
  ]);
});

test('SQL Server: a column goes after its default, renames use sp_rename, the table is renamed last', () => {
  const dropped = plan('mssql', (t) => {
    t.columns = t.columns.filter((c) => c.name !== 'name');
    t.uniques = [];
  });
  assert.deepEqual(sql(dropped), [
    'ALTER TABLE [shop].[items] DROP CONSTRAINT [UQ_items_name];',
    'ALTER TABLE [shop].[items] DROP CONSTRAINT [DF_items_name];',
    'ALTER TABLE [shop].[items] DROP COLUMN [name];',
  ]);
  const renamed = plan('mssql', (t) => {
    col(t, 'note').name = 'remark';
    t.indexes[0].name = 'ix_q';
    t.checks[0].name = 'CK_q';
    t.name = 'things';
  });
  assert.deepEqual(sql(renamed), [
    "EXEC sp_rename N'[shop].[items].[note]', N'remark', N'COLUMN';",
    "EXEC sp_rename N'[shop].[CK_items_qty]', N'CK_q', N'OBJECT';",
    "EXEC sp_rename N'[shop].[items].[ix_items_qty]', N'ix_q', N'INDEX';",
    "EXEC sp_rename N'[shop].[items]', N'things';",
  ]);
});

test('SQL Server: comments are extended properties, added, changed and dropped', () => {
  const source = mssqlItems();
  source.comment = 'old';
  col(source, 'qty').comment = 'gone';
  col(source, 'note').comment = 'was';
  const p = plan('mssql', (t) => {
    t.comment = 'new';
    delete col(t, 'qty').comment;
    col(t, 'note').comment = 'is';
    col(t, 'name').comment = 'fresh';
  }, source);
  assert.deepEqual(sql(p), [
    "EXEC sp_updateextendedproperty N'MS_Description', N'new', N'SCHEMA', N'shop', N'TABLE', N'items';",
    // the columns in the order of the table
    "EXEC sp_addextendedproperty N'MS_Description', N'fresh', N'SCHEMA', N'shop', N'TABLE', N'items', N'COLUMN', N'name';",
    "EXEC sp_dropextendedproperty N'MS_Description', N'SCHEMA', N'shop', N'TABLE', N'items', N'COLUMN', N'qty';",
    "EXEC sp_updateextendedproperty N'MS_Description', N'is', N'SCHEMA', N'shop', N'TABLE', N'items', N'COLUMN', N'note';",
  ]);
});

test('what this designer cannot do is said, and then nothing is planned', () => {
  const identity = plan('mssql', (t) => delete col(t, 'id').identity);
  assert.deepEqual(identity.steps, []);
  assert.match(identity.problems[0], /SQL Server cannot add or remove IDENTITY on a column that exists/);
  const generated = plan('pg', (t) => (col(t, 'qty').generated = { expr: 'id * 2', stored: true }));
  assert.match(generated.problems[0], /cannot be changed here/);
  const serial = plan('pg', (t) => (col(t, 'qty').type = 'serial'));
  assert.match(serial.problems.join(), /serial is only for new columns/);
  const moved = plan('pg', (t) => (t.schema = 'other'));
  assert.match(moved.problems[0], /another schema/);
  const added = plan('pg', (t) => t.others.push({ name: 'x', definition: 'EXCLUDE ...' }));
  assert.match(added.problems[0], /cannot be added here/);
});

test('a table that makes no sense is told so', () => {
  const t = pgItems();
  t.name = ' ';
  t.columns.push(column('qty', 'integer'), column('', 'integer'), column('typeless', ''));
  t.primaryKey!.columns = [{ name: 'nope' }];
  t.uniques.push({ name: 'items_pkey', columns: [] });
  t.checks[0].expr = ' ';
  t.foreignKeys = [{ name: 'f', columns: ['qty'], refSchema: 's', refTable: 'u', refColumns: ['a', 'b'], onDelete: 'no action', onUpdate: 'no action' }];
  t.indexes.push({ name: 'items_qty_idx', unique: false, columns: [], include: [] });
  const problems = validate(t, 'pg');
  for (const expected of [
    'The table needs a name.',
    'There are two columns called "qty".',
    'A column has no name.',
    'Column "typeless" has no type.',
    'The primary key uses the column "nope", which the table does not have.',
    'The name "items_pkey" is used by a primary key and by a unique constraint.',
    'The unique constraint "items_pkey" has no columns.',
    'The check "items_qty_check" has no condition.',
    'The foreign key "f" has 1 column(s) and points to 2.',
    'There are two indexes called "items_qty_idx".',
    'The index "items_qty_idx" has no columns.',
  ]) assert.ok(problems.includes(expected), `${expected}\n${problems.join('\n')}`);
  assert.deepEqual(planChanges(pgItems(), t, 'pg').steps, []);
});

test('identity rules', () => {
  const t = pgItems();
  col(t, 'qty').identity = { mode: 'always', start: '1', increment: '1' };
  col(t, 'name').identity = { mode: 'always', start: '1', increment: '1' };
  col(t, 'note').identity = { mode: 'always', start: '1', increment: '1' };
  const pg = validate(t, 'pg');
  assert.ok(pg.some((p) => /"name" is an identity, so it cannot have a default/.test(p)));
  assert.ok(pg.some((p) => /"note" is an identity, which needs a whole-number type/.test(p)));
  assert.ok(pg.some((p) => /"qty" is an identity, so it cannot be NULL/.test(p)));
  const ms = mssqlItems();
  col(ms, 'qty').identity = { mode: 'by default', start: '1', increment: '1' };
  col(ms, 'qty').nullable = false;
  assert.deepEqual(validate(ms, 'mssql'), ['SQL Server allows one identity column per table.']);
  col(ms, 'qty').nullable = true;
  ms.columns[0].nullable = true;
  assert.ok(validate(ms, 'mssql').some((p) => /primary key, so it cannot be NULL/.test(p)));
});

test('a new table: its statements, and its own tests', () => {
  const t = newTable('shop', 'pg', ['new_table']);
  assert.equal(t.name, 'new_table_2');
  t.columns.push(column('name', 'text', { nullable: false }));
  t.indexes.push({ name: 'ix_name', unique: true, columns: [{ name: 'name' }], include: [] });
  const created = planChanges(undefined, t, 'pg');
  assert.deepEqual(created.problems, []);
  assert.deepEqual(created.steps.map((s) => s.note), ['Create the table new_table_2', 'Create the index ix_name']);
  assert.equal(created.steps[0].sql, 'CREATE TABLE shop.new_table_2 (\n  id integer NOT NULL GENERATED ALWAYS AS IDENTITY,\n  name text NOT NULL,\n  CONSTRAINT new_table_2_pkey PRIMARY KEY (id)\n);');
  const ms = newTable('shop', 'mssql');
  assert.match(planChanges(undefined, ms, 'mssql').steps[0].sql, /^CREATE TABLE \[shop\]\.\[new_table\] \(\n {2}\[id\] int IDENTITY\(1,1\) NOT NULL,\n {2}CONSTRAINT \[PK_new_table\] PRIMARY KEY CLUSTERED \(\[id\]\)\n\);$/);
  ms.columns = [];
  ms.primaryKey = undefined;
  const empty = planChanges(undefined, ms, 'mssql');
  assert.deepEqual([empty.steps, empty.problems], [[], ['The table needs at least one column.']]);
});

test('the working copy remembers the names, and the bookkeeping can be taken off', () => {
  const t = startDesign(pgItems());
  assert.ok(t.columns.every((c) => c.origin === c.name) && t.primaryKey?.origin === 'items_pkey' && t.indexes[0].origin === 'items_qty_idx');
  assert.deepEqual(withoutOrigins(t), pgItems());
});

test('a new table that is renamed takes the names made from its name along, and an existing one does not', () => {
  const t = newTable('shop', 'pg');
  t.columns.push(column('name', 'text'));
  addUniqueFor(t);
  renameNewTable(t, 'orders');
  assert.deepEqual([t.name, t.primaryKey?.name, t.uniques[0].name, t.indexes[0].name], ['orders', 'orders_pkey', 'orders_name_key', 'orders_name_idx']);
  renameNewTable(t, '');
  renameNewTable(t, 'o');
  assert.equal(t.name, 'o');
  const ms = newTable('shop', 'mssql');
  renameNewTable(ms, 'things');
  assert.equal(ms.primaryKey?.name, 'PK_things');
  // names that only happen to contain the old one are left alone
  const odd = newTable('shop', 'pg');
  odd.uniques.push({ name: 'a_new_table_x', columns: [{ name: 'id' }] }, { name: 'new_table_extra_key', columns: [{ name: 'id' }] });
  renameNewTable(odd, 'other');
  assert.deepEqual(odd.uniques.map((u) => u.name), ['a_new_table_x', 'other_extra_key']);
});

function addUniqueFor(t: TableDef): void {
  t.uniques.push({ name: `${t.name}_name_key`, columns: [{ name: 'name' }] });
  t.indexes.push({ name: `${t.name}_name_idx`, unique: false, columns: [{ name: 'name' }], include: [] });
}
