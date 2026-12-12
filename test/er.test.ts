import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layout } from '../src/er/layout.ts';
import { xmlSafe } from '../src/webview/xml.ts';
import { buildModel, labels, neighbourhood, subset, tableId, toMermaid, type ErModel } from '../src/er/model.ts';
import type { ColumnInfo, ForeignKeyInfo } from '../src/worker/protocol.ts';

const col = (name: string, type = 'integer', extra: Partial<ColumnInfo> = {}): ColumnInfo => ({ name, type, nullable: false, isKey: false, kind: 'number', ...extra });
const fk = (schema: string, table: string, columns: string[], refSchema: string, refTable: string, refColumns: string[], name = `fk_${table}_${refTable}`): ForeignKeyInfo => ({ name, schema, table, columns, refSchema, refTable, refColumns });

// a small shop: customers ← orders ← order_items → products, a self reference on employees, and a table that stands alone
const TABLES = [
  { schema: 'public', name: 'customers', columns: [col('id', 'integer', { isKey: true }), col('name', 'character varying(80)')] },
  { schema: 'public', name: 'orders', columns: [col('id', 'integer', { isKey: true }), col('customer_id', 'integer', { nullable: true }), col('placed', 'timestamp')] },
  { schema: 'public', name: 'order_items', columns: [col('order_id', 'integer', { isKey: true }), col('product_id', 'integer', { isKey: true }), col('qty')] },
  { schema: 'public', name: 'products', columns: [col('id', 'integer', { isKey: true }), col('title', 'text')] },
  { schema: 'public', name: 'employees', columns: [col('id', 'integer', { isKey: true }), col('boss_id', 'integer', { nullable: true })] },
  { schema: 'public', name: 'settings', columns: [col('key', 'text', { isKey: true }), col('value', 'text')] },
];
const FKS = [
  fk('public', 'orders', ['customer_id'], 'public', 'customers', ['id']),
  fk('public', 'order_items', ['order_id'], 'public', 'orders', ['id']),
  fk('public', 'order_items', ['product_id'], 'public', 'products', ['id']),
  fk('public', 'employees', ['boss_id'], 'public', 'employees', ['id']),
];

const shop = (): ErModel => buildModel('pg', TABLES, FKS);
const id = (name: string): string => tableId('public', name);

test('the model has the tables, which columns are keys and which point elsewhere, and what each relation allows', () => {
  const m = shop();
  assert.equal(m.tables.length, 6);
  assert.deepEqual(m.schemas, ['public']);
  const orders = m.tables.find((t) => t.name === 'orders')!;
  assert.deepEqual(orders.columns.map((c) => [c.name, c.pk, c.fk]), [['id', true, false], ['customer_id', false, true], ['placed', false, false]]);
  const byName = new Map(m.relations.map((r) => [r.name, r]));
  assert.equal(byName.get('fk_orders_customers')!.optional, true, 'customer_id accepts NULL');
  assert.equal(byName.get('fk_order_items_orders')!.optional, false);
  assert.equal(byName.get('fk_order_items_orders')!.one, false, 'part of a two-column key: many items per order');
  assert.equal(m.relations.length, 4);
});

test('a key that is the whole primary key makes the relation one to one', () => {
  const m = buildModel('pg', [TABLES[0], { schema: 'public', name: 'profile', columns: [col('customer_id', 'integer', { isKey: true }), col('bio', 'text')] }], [fk('public', 'profile', ['customer_id'], 'public', 'customers', ['id'])]);
  assert.equal(m.relations[0].one, true);
});

test('a key that points outside the tables given adds the table it points to as an outside table with the columns pointed at', () => {
  const m = buildModel('pg', [TABLES[1]], [fk('public', 'orders', ['customer_id'], 'crm', 'customers', ['id'])]);
  const outside = m.tables.find((t) => t.external)!;
  assert.deepEqual([outside.schema, outside.name, outside.columns.map((c) => c.name)], ['crm', 'customers', ['id']]);
  assert.deepEqual(m.schemas, ['public'], 'an outside table is not one of the schemas of the diagram');
  assert.equal(labels(m).get(outside.id), 'crm.customers', 'and it is named with its schema');
  assert.equal(labels(m).get(id('orders')), 'orders');
});

test('a foreign key of a table that is not in the model is left out', () => {
  assert.equal(buildModel('pg', [TABLES[0]], [fk('public', 'ghost', ['x'], 'public', 'customers', ['id'])]).relations.length, 0);
});

test('the neighbourhood of a table, to one step and to two', () => {
  const m = shop();
  const one = neighbourhood(m, id('orders'), 1);
  assert.deepEqual(one.tables.map((t) => t.name).sort(), ['customers', 'order_items', 'orders']);
  assert.equal(one.relations.length, 2);
  assert.equal(one.omitted, 3, 'what was left out is counted');
  const two = neighbourhood(m, id('orders'), 2);
  assert.deepEqual(two.tables.map((t) => t.name).sort(), ['customers', 'order_items', 'orders', 'products']);
  assert.equal(neighbourhood(m, id('settings'), 3).tables.length, 1, 'a table with no relations is alone');
  assert.equal(subset(m, new Set([id('customers')])).relations.length, 0);
});

test('Mermaid: entities with their columns and keys, and the cardinality of every relation', () => {
  const text = toMermaid(shop());
  assert.match(text, /^erDiagram\n/);
  assert.match(text, /  customers \{\n    integer id PK\n    character_varying name\n  \}/);
  assert.match(text, /    integer customer_id FK/);
  assert.match(text, /    integer order_id PK, FK/);
  assert.match(text, /customers \|o--o\{ orders : "fk_orders_customers"/, 'a child may have no parent: zero or one on the parent end');
  assert.match(text, /orders \|\|--o\{ order_items : "fk_order_items_orders"/);
  assert.match(text, /employees \|o--o\{ employees : "fk_employees_employees"/);
});

test('Mermaid names are made safe, and two names that come to the same one are told apart', () => {
  const m = buildModel(
    'pg',
    [
      { schema: 'public', name: 'Order Items', columns: [col('line-no', 'numeric(10,2)', { isKey: true })] },
      { schema: 'public', name: 'order_items', columns: [col('id')] },
      { schema: 'public', name: '2024 data', columns: [col('x')] },
    ],
    [],
  );
  const text = toMermaid(m);
  assert.match(text, /^  Order_Items \{\n    numeric line_no PK/m);
  assert.match(text, /^  order_items \{/m);
  assert.match(text, /^  t_2024_data \{/m);
  const same = buildModel('pg', [{ schema: 'a', name: 't', columns: [col('x')] }, { schema: 'b', name: 't', columns: [col('x')] }], []);
  assert.match(toMermaid(same), /a_t \{[\s\S]*b_t \{/, 'two schemas: named with their schema');
});

test('the saved diagram cannot carry a table id\u2019s NUL separator into the SVG file (issue #2)', () => {
  // A table id is `schema\\u0000name` (model.ts), and that id rides in the drawn edges\u2019 and tables\u2019 data-* attributes.
  // The export leaves those attributes out and drops what XML 1.0 forbids; this pins the second half of that: a serialized
  // fragment that still held the id must come out with no character left that an XML parser would refuse at sight.
  const markup = `<g data-from="${id('orders')}" data-to="${id('customers')}"><text>${id('orders')}</text></g>`;
  // eslint-disable-next-line no-control-regex
  assert.equal(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(xmlSafe(markup)), false);
  assert.equal(xmlSafe(markup), '<g data-from="publicorders" data-to="publiccustomers"><text>publicorders</text></g>');
});

// ---- layout ----

const overlap = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

test('parents go left of the tables that point to them, and no two tables overlap', () => {
  const l = layout(shop(), { columns: 'all' });
  const box = (n: string) => l.boxes.find((b) => b.id === id(n))!;
  assert.ok(box('customers').x + box('customers').w < box('orders').x, 'customers left of orders');
  assert.ok(box('orders').x + box('orders').w < box('order_items').x, 'orders left of order_items');
  assert.ok(box('products').x + box('products').w < box('order_items').x, 'products left of order_items');
  for (let i = 0; i < l.boxes.length; i++) for (let j = i + 1; j < l.boxes.length; j++) assert.equal(overlap(l.boxes[i], l.boxes[j]), false, `${l.boxes[i].label} and ${l.boxes[j].label}`);
  assert.ok(l.width > 0 && l.height > 0);
  for (const b of l.boxes) assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= l.width + 1 && b.y + b.h <= l.height + 1, `${b.label} inside the picture`);
});

test('a table with no relations goes below the groups, and the same model always gives the same picture', () => {
  const a = layout(shop(), { columns: 'all' });
  const b = layout(shop(), { columns: 'all' });
  assert.deepEqual(a, b);
  const settings = a.boxes.find((x) => x.id === id('settings'))!;
  const others = a.boxes.filter((x) => ['customers', 'orders', 'order_items', 'products'].some((n) => x.id === id(n)));
  assert.ok(settings.y >= Math.max(...others.map((o) => o.y + o.h)), 'below everything else');
});

test('every relation has a line from the foreign key row to the key row, on the sides that face each other', () => {
  const l = layout(shop(), { columns: 'all' });
  assert.equal(l.edges.length, 4);
  const e = l.edges.find((x) => x.relation === 'fk_orders_customers')!;
  const orders = l.boxes.find((b) => b.id === id('orders'))!;
  const customers = l.boxes.find((b) => b.id === id('customers'))!;
  assert.deepEqual([e.start.side, e.end.side], ['left', 'right']);
  assert.equal(e.start.x, orders.x);
  assert.equal(e.end.x, customers.x + customers.w);
  // the line leaves the row of customer_id (the second row of orders), not the header
  assert.ok(e.start.y > orders.y + 28 && e.start.y < orders.y + orders.h);
  assert.match(e.d, /^M [\d.]+ [\d.]+ C /);
  assert.equal(l.edges.find((x) => x.relation === 'fk_employees_employees')!.self, true);
});

test('with the columns hidden, lines meet the header and the boxes are smaller; with keys only, only keys are drawn', () => {
  const all = layout(shop(), { columns: 'all' });
  const none = layout(shop(), { columns: 'none' });
  const keys = layout(shop(), { columns: 'keys' });
  const h = (l: typeof all, n: string): number => l.boxes.find((b) => b.id === id(n))!.h;
  assert.ok(h(none, 'orders') < h(keys, 'orders') && h(keys, 'orders') < h(all, 'orders'));
  assert.deepEqual(keys.boxes.find((b) => b.id === id('orders'))!.rows.map((r) => r.name), ['id', 'customer_id']);
  const e = none.edges.find((x) => x.relation === 'fk_orders_customers')!;
  const orders = none.boxes.find((b) => b.id === id('orders'))!;
  assert.ok(e.start.y < orders.y + 28, 'at the header');
});

test('a cycle of references does not break the layout', () => {
  const t = (name: string) => ({ schema: 'public', name, columns: [col('id', 'integer', { isKey: true }), col('other_id')] });
  const m = buildModel('pg', [t('a'), t('b'), t('c')], [fk('public', 'a', ['other_id'], 'public', 'b', ['id']), fk('public', 'b', ['other_id'], 'public', 'c', ['id']), fk('public', 'c', ['other_id'], 'public', 'a', ['id'])]);
  const l = layout(m, { columns: 'all' });
  assert.equal(l.boxes.length, 3);
  assert.equal(l.edges.length, 3);
  for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) assert.equal(overlap(l.boxes[i], l.boxes[j]), false);
});

test('two tables in the same layer that point at each other route round the outside', () => {
  const t = (name: string) => ({ schema: 'public', name, columns: [col('id', 'integer', { isKey: true }), col('p')] });
  const m = buildModel('pg', [t('root'), t('x'), t('y')], [fk('public', 'x', ['p'], 'public', 'root', ['id']), fk('public', 'y', ['p'], 'public', 'root', ['id']), fk('public', 'x', ['p'], 'public', 'y', ['id'], 'sideways')]);
  const l = layout(m, { columns: 'all' });
  for (const e of l.edges) assert.match(e.d, /^M /);
  assert.equal(l.edges.length, 3);
});

test('a big schema lays out quickly and without overlaps', () => {
  const tables = Array.from({ length: 300 }, (_, i) => ({ schema: 'public', name: `t${i}`, columns: [col('id', 'integer', { isKey: true }), col('parent_id', 'integer', { nullable: true }), col('data', 'text')] }));
  const fks = tables.slice(1).map((t, i) => fk('public', t.name, ['parent_id'], 'public', `t${Math.floor(i / 3)}`, ['id']));
  const started = performance.now();
  const l = layout(buildModel('pg', tables, fks), { columns: 'all' });
  assert.ok(performance.now() - started < 1500, `took ${Math.round(performance.now() - started)} ms`);
  assert.equal(l.boxes.length, 300);
  assert.equal(l.edges.length, 299);
  let clashes = 0;
  for (let i = 0; i < l.boxes.length; i++) for (let j = i + 1; j < l.boxes.length; j++) if (overlap(l.boxes[i], l.boxes[j])) clashes++;
  assert.equal(clashes, 0);
});
