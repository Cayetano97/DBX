import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ForeignKeyInfo } from '../src/worker/protocol.ts';
import { outgoingKeys, outgoingLinks, relatedLinks, type LinkInput } from '../src/webview/table/links.ts';

const orderCustomer: ForeignKeyInfo = { name: 'fk_cust', schema: 'public', table: 'orders', columns: ['customer_id'], refSchema: 'public', refTable: 'customers', refColumns: ['id'] };
const itemOrder: ForeignKeyInfo = { name: 'fk_order', schema: 'public', table: 'items', columns: ['order_id', 'region'], refSchema: 'public', refTable: 'orders', refColumns: ['id', 'region'] };
const parent: ForeignKeyInfo = { name: 'fk_parent', schema: 'public', table: 'orders', columns: ['parent_id'], refSchema: 'public', refTable: 'orders', refColumns: ['id'] };

const columns = [
  { name: 'id', type: 'integer', kind: 'number' as const },
  { name: 'customer_id', type: 'integer', kind: 'number' as const },
  { name: 'parent_id', type: 'integer', kind: 'number' as const },
  { name: 'region', type: 'text', kind: 'text' as const },
];

function input(values: Record<string, string | null | undefined>, table = 'orders', keys: ForeignKeyInfo[] = [orderCustomer, itemOrder, parent]): LinkInput {
  return { dialect: 'pg', schema: 'public', table, foreignKeys: keys, columns, value: (c) => values[c], cut: (raw) => raw.length > 20 };
}

test('a cell in a foreign key column leads to the row it refers to', () => {
  const links = relatedLinks(input({ id: '7', customer_id: '42', region: "O'Hara" }), 'customer_id');
  const out = links.find((l) => l.direction === 'out' && l.name === 'fk_cust')!;
  assert.deepEqual({ table: out.table, columns: out.columns, filter: out.filter, why: out.why }, { table: 'customers', columns: ['id'], filter: '"id" = 42', why: undefined });
});

test('the rows that refer to this one are found from any cell, with every column of a composite key', () => {
  const links = relatedLinks(input({ id: '7', region: "O'Hara" }), 'region');
  const into = links.find((l) => l.name === 'fk_order')!;
  assert.equal(into.direction, 'in');
  assert.equal(into.table, 'items');
  assert.equal(into.filter, `"order_id" = 7 AND "region" = 'O''Hara'`);
  assert.equal(links.some((l) => l.name === 'fk_cust'), false, 'region is not in that key');
});

test('a table that refers to itself is followed both ways', () => {
  const links = relatedLinks(input({ id: '7', parent_id: '3' }), 'parent_id');
  const both = links.filter((l) => l.name === 'fk_parent');
  assert.deepEqual(both.map((l) => [l.direction, l.filter]), [['out', '"id" = 3'], ['in', '"parent_id" = 7']]);
});

test('a NULL, a row that has not loaded and a cut value say why they cannot be followed', () => {
  assert.match(relatedLinks(input({ customer_id: null }), 'customer_id').find((l) => l.name === 'fk_cust')!.why!, /refers to no row/);
  assert.match(relatedLinks(input({ customer_id: undefined }), 'customer_id').find((l) => l.name === 'fk_cust')!.why!, /not loaded/);
  assert.match(relatedLinks(input({ customer_id: 'x'.repeat(30) }), 'customer_id').find((l) => l.name === 'fk_cust')!.why!, /cut off/);
  const none = relatedLinks(input({ customer_id: null }), 'customer_id').find((l) => l.name === 'fk_cust')!;
  assert.equal(none.filter, undefined);
  // one NULL in a composite key is enough
  assert.match(relatedLinks(input({ id: '7', region: null }), 'id').find((l) => l.name === 'fk_order')!.why!, /no row refers to it/);
});

test('nothing is offered where there is no key, and keys that end elsewhere are left out', () => {
  assert.deepEqual(relatedLinks(input({ id: '1' }, 'customers', []), 'id'), []);
  const links = relatedLinks(input({ id: '1', customer_id: '5' }, 'customers'), 'id');
  assert.deepEqual(links.map((l) => [l.direction, l.name]), [['in', 'fk_cust']], 'orders refers to customers; customers has no key of its own');
});

test('only the columns of keys that start in this table are marked as links', () => {
  const byColumn = outgoingKeys([orderCustomer, itemOrder, parent], 'public', 'orders');
  assert.deepEqual([...byColumn.keys()].sort(), ['customer_id', 'parent_id']);
  assert.deepEqual(byColumn.get('parent_id')?.map((k) => k.name), ['fk_parent']);
  assert.equal(outgoingKeys([orderCustomer], 'public', 'customers').size, 0, 'a table on the referenced side has no outgoing column');
});

test('a link from a cell is offered only for the column of its key', () => {
  const fromCustomer = outgoingLinks(input({ id: '7', customer_id: '42' }), 'customer_id');
  assert.deepEqual(fromCustomer.map((l) => [l.direction, l.table, l.columns, l.filter]), [['out', 'customers', ['id'], '"id" = 42']]);
  const fromId = outgoingLinks(input({ id: '7', customer_id: '42' }), 'id');
  assert.equal(fromId.some((l) => l.direction === 'out'), false, 'the primary key itself does not start a key here');
  assert.deepEqual(outgoingLinks(input({ id: '7', region: 'x' }), 'region').map((l) => l.direction), [], 'region is not in the column that starts fk_parent');
});

test('the value is written the way the engine needs it', () => {
  const typed = columns.map((c) => (c.kind === 'text' ? { ...c, type: 'nvarchar(50)' } : c)); // (`text` cannot be compared in SQL Server)
  const mssql = { ...input({ id: '7', customer_id: '42', region: 'Zürich' }), dialect: 'mssql' as const, columns: typed };
  assert.equal(relatedLinks(mssql, 'customer_id').find((l) => l.name === 'fk_cust')!.filter, '[id] = 42');
  assert.equal(relatedLinks(mssql, 'id').find((l) => l.name === 'fk_order')!.filter, "[order_id] = 7 AND [region] = N'Zürich'");
});
