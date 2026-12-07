import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addCheck,
  addColumn,
  addForeignKey,
  addIndex,
  addUnique,
  freeName,
  mentionsColumn,
  moveColumn,
  removeColumn,
  renameColumn,
  renameColumnsInExpression,
  renameInExpression,
  setInPrimaryKey,
  startDesign,
} from '../src/ddl/design.ts';
import { emptyTable, type TableDef } from '../src/ddl/model.ts';

function table(dialect: 'pg' | 'mssql' = 'pg'): TableDef {
  const t = emptyTable('shop', 'items');
  for (const name of ['id', 'a', 'b', 'c']) addColumn(t, dialect, { name, type: dialect === 'pg' ? 'integer' : 'int', nullable: name !== 'id' });
  setInPrimaryKey(t, dialect, 'id', true);
  addUnique(t, dialect, ['a', 'b']);
  addUnique(t, dialect, ['c']);
  addIndex(t, dialect, ['b']);
  addIndex(t, dialect, ['c', 'a']);
  addCheck(t, dialect, dialect === 'pg' ? "a > 0 AND b <> 'a'" : "[a]>(0) AND [b]<>'a'");
  addForeignKey(t, dialect, ['c'], { schema: 'shop', table: 'other', columns: ['id'] });
  return t;
}

test('names that are free: the one asked for, or the next that is', () => {
  assert.equal(freeName('pg', ['a', 'b'], 'c'), 'c');
  assert.equal(freeName('pg', ['c', 'c_2'], 'c'), 'c_3');
  assert.equal(freeName('pg', ['C'], 'c'), 'c', 'PostgreSQL tells cases apart');
  assert.equal(freeName('mssql', ['C'], 'c'), 'c_2', 'SQL Server does not');
});

test('the names new things are given are made from the table and the columns, and are free', () => {
  const t = table();
  assert.deepEqual(t.primaryKey?.name, 'items_pkey');
  assert.deepEqual(t.uniques.map((u) => u.name), ['items_a_b_key', 'items_c_key']);
  assert.deepEqual(t.indexes.map((i) => i.name), ['items_b_idx', 'items_c_a_idx']);
  assert.equal(t.checks[0].name, 'items_check');
  assert.equal(addCheck(t, 'pg', 'x').name, 'items_check_2');
  assert.equal(t.foreignKeys[0].name, 'items_c_fkey');
  const ms = table('mssql');
  assert.deepEqual([ms.primaryKey?.name, ms.uniques[0].name, ms.indexes[0].name, ms.checks[0].name, ms.foreignKeys[0].name], ['PK_items', 'UQ_items_a_b', 'ix_items_b', 'CK_items', 'FK_items_c']);
  assert.equal(addColumn(t, 'pg').name, 'column');
  assert.equal(addColumn(t, 'pg').name, 'column_2');
});

test('a key column is NOT NULL, and the key is made and unmade as its columns come and go', () => {
  const t = emptyTable('s', 'k');
  addColumn(t, 'pg', { name: 'x' });
  addColumn(t, 'pg', { name: 'y' });
  setInPrimaryKey(t, 'pg', 'x', true);
  assert.deepEqual([t.primaryKey?.name, t.primaryKey?.columns, t.columns[0].nullable], ['k_pkey', [{ name: 'x' }], false]);
  setInPrimaryKey(t, 'pg', 'y', true);
  assert.deepEqual(t.primaryKey?.columns, [{ name: 'x' }, { name: 'y' }]);
  setInPrimaryKey(t, 'pg', 'x', false);
  setInPrimaryKey(t, 'pg', 'y', false);
  assert.equal(t.primaryKey, undefined);
  const ms = emptyTable('s', 'k');
  addColumn(ms, 'mssql', { name: 'x' });
  setInPrimaryKey(ms, 'mssql', 'x', true);
  assert.equal(ms.primaryKey?.clustered, true);
});

test('dropping a column takes with it what was made from it', () => {
  const t = table();
  removeColumn(t, 'pg', 'a');
  assert.deepEqual(t.columns.map((c) => c.name), ['id', 'b', 'c']);
  assert.deepEqual(t.uniques.map((u) => u.name), ['items_c_key'], 'the unique constraint on (a, b)');
  assert.deepEqual(t.indexes.map((i) => i.name), ['items_b_idx'], 'the index on (c, a)');
  assert.equal(t.checks.length, 0, 'the check that says a');
  assert.equal(t.foreignKeys.length, 1, 'but not the key on c');
  removeColumn(t, 'pg', 'c');
  assert.equal(t.foreignKeys.length, 0);
  removeColumn(t, 'pg', 'id');
  assert.equal(t.primaryKey, undefined);
  // what is in a filter or included in an index goes too
  const u = emptyTable('s', 'u');
  addColumn(u, 'pg', { name: 'x' });
  addColumn(u, 'pg', { name: 'y' });
  u.indexes.push({ name: 'i', unique: false, columns: [{ name: 'x' }], include: ['y'] });
  removeColumn(u, 'pg', 'y');
  assert.deepEqual(u.indexes, []);
  // an index the server wrote is not touched (it says nothing this model can read)
  const r = emptyTable('s', 'r');
  addColumn(r, 'pg', { name: 'x' });
  r.indexes.push({ name: 'raw', unique: false, columns: [], include: [], raw: 'CREATE INDEX raw ON s.r (lower(x))' });
  removeColumn(r, 'pg', 'x');
  assert.equal(r.indexes.length, 1);
});

test('a check says a column as a word, in brackets or in quotes, and what is in a string is not a column', () => {
  assert.equal(mentionsColumn("a > 0 AND b <> 'a'", 'a'), true);
  assert.equal(mentionsColumn("b <> 'a'", 'a'), false);
  assert.equal(mentionsColumn('ab > 0', 'a'), false);
  assert.equal(mentionsColumn('[a]>(0)', 'a'), true);
  assert.equal(mentionsColumn('"a" > 0', 'a'), true);
  assert.equal(mentionsColumn('max(a)', 'a'), true);
  assert.equal(mentionsColumn('a_b > 0', 'a'), false);
  assert.equal(mentionsColumn('x.a > 0', 'a'), true);
  assert.equal(mentionsColumn('[my col] > 0', 'my col'), true);
  assert.equal(mentionsColumn('A > 0', 'a'), true, 'names are matched without regard to case: a column that is not dropped is worse than one that is');
});

test('renaming a column renames what says it, in names and in expressions', () => {
  const t = table();
  renameColumn(t, 'pg', 'a', 'alpha');
  assert.deepEqual(t.columns.map((c) => c.name), ['id', 'alpha', 'b', 'c']);
  assert.deepEqual(t.uniques[0].columns, [{ name: 'alpha' }, { name: 'b' }]);
  assert.deepEqual(t.indexes[1].columns, [{ name: 'c' }, { name: 'alpha' }]);
  assert.equal(t.checks[0].expr, "alpha > 0 AND b <> 'a'", 'what is in the string stays');
  renameColumn(t, 'pg', 'c', 'gamma');
  assert.deepEqual(t.foreignKeys[0].columns, ['gamma']);
  const ms = table('mssql');
  renameColumn(ms, 'mssql', 'a', 'alpha beta');
  assert.equal(ms.checks[0].expr, "[alpha beta]>(0) AND [b]<>'a'");
  // a self-referencing key says the column it points to too
  const s = emptyTable('shop', 'tree');
  addColumn(s, 'pg', { name: 'id' });
  addColumn(s, 'pg', { name: 'parent' });
  addForeignKey(s, 'pg', ['parent'], { schema: 'shop', table: 'tree', columns: ['id'] });
  renameColumn(s, 'pg', 'id', 'key');
  assert.deepEqual(s.foreignKeys[0].refColumns, ['key']);
  // a name that is not there changes nothing
  const before = JSON.stringify(t);
  renameColumn(t, 'pg', 'nothing', 'x');
  assert.equal(JSON.stringify(t), before);
});

test('expressions are renamed all at once, so that two columns can swap names', () => {
  assert.equal(renameInExpression('a + b', 'a', 'c', 'pg'), 'c + b');
  assert.equal(renameInExpression('lower(name) = name', 'name', 'title', 'pg'), 'lower(title) = title', 'a function with the name of a column is a function');
  assert.equal(renameInExpression('"Name" is not null', 'Name', 'Title', 'pg'), '"Title" is not null');
  assert.equal(renameInExpression('x > 0', 'x', 'from', 'pg'), '"from" > 0', 'a new name that has to be quoted is');
  assert.equal(renameInExpression('[x]>(0)', 'x', 'y z', 'mssql'), '[y z]>(0)');
  assert.equal(renameColumnsInExpression('a < b', new Map([['a', 'b'], ['b', 'a']]), 'pg'), 'b < a');
  assert.equal(renameColumnsInExpression("a = 'a'", new Map([['a', 'z']]), 'pg'), "z = 'a'");
  assert.equal(renameColumnsInExpression('x', new Map(), 'pg'), 'x');
});

test('only a column that is not in the database yet can be moved, and only past another that is not', () => {
  const t = startDesign(table());
  addColumn(t, 'pg', { name: 'n1' });
  addColumn(t, 'pg', { name: 'n2' });
  moveColumn(t, 'n2', -1);
  assert.deepEqual(t.columns.map((c) => c.name).slice(-2), ['n2', 'n1']);
  moveColumn(t, 'n2', -1);
  assert.deepEqual(t.columns.map((c) => c.name).slice(0, 5), ['id', 'a', 'b', 'c', 'n2'], 'not past a column that exists');
  moveColumn(t, 'a', 1);
  assert.deepEqual(t.columns.map((c) => c.name).slice(0, 3), ['id', 'a', 'b'], 'and one that exists does not move');
  moveColumn(t, 'n1', 1);
  assert.equal(t.columns[t.columns.length - 1].name, 'n1');
});
