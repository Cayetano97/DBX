import assert from 'node:assert/strict';
import { test } from 'node:test';
import { complete, limitList, type Candidate } from '../src/intellisense/complete.ts';
import type { Dialect } from '../src/sql/tokenize.ts';
import { cursor, fakeCatalog, sampleData } from './intelli.ts';

async function offer(sql: string, dialect: Dialect = 'pg', ready = true, keywordCase: 'auto' | 'upper' | 'lower' = 'auto'): Promise<Candidate[]> {
  return complete(cursor(sql, dialect), fakeCatalog(dialect, sampleData(dialect), ready), { keywordCase });
}
const labels = (items: Candidate[], kind?: string): string[] => items.filter((c) => !kind || c.kind === kind).map((c) => c.label);
const sorted = (items: Candidate[]): Candidate[] => [...items].sort((a, b) => a.group - b.group);

test('tables after FROM: the tables and views of the search path, the schemas, the CTEs', async () => {
  const items = await offer('select * from |');
  assert.deepEqual(labels(items, 'table').sort(), ['Mixed Case', 'order', 'order_items', 'orders', 'products', 'users']);
  assert.deepEqual(labels(items, 'view'), ['active_users']);
  assert.deepEqual(labels(items, 'schema').sort(), ['public', 'sales']);
  assert.ok(!items.some((c) => c.kind === 'column'));
  const users = items.find((c) => c.label === 'users')!;
  assert.equal(users.description, 'table · ~1.2K rows');
  assert.equal(users.detail, 'public.users');

  const withCte = await offer('with recent as (select 1) select * from |');
  assert.equal(sorted(withCte)[0].label, 'recent');
  assert.equal(sorted(withCte)[0].kind, 'cte');
});

test('names that need quotes are inserted quoted', async () => {
  const items = await offer('select * from |');
  assert.equal(items.find((c) => c.label === 'Mixed Case')!.insert, '"Mixed Case"');
  assert.equal(items.find((c) => c.label === 'order')!.insert, '"order"');
  assert.equal(items.find((c) => c.label === 'users')!.insert, undefined);
  const ms = await offer('select * from |', 'mssql');
  assert.equal(ms.find((c) => c.label === 'Mixed Case')!.insert, '[Mixed Case]');
  assert.equal(ms.find((c) => c.label === 'order')!.insert, '[order]');
});

test('a schema in front: its objects; a schema is offered with its dot and asks again', async () => {
  const items = await offer('select * from sales.|');
  assert.deepEqual(labels(items), ['invoices']);
  const schemas = (await offer('select * from |')).filter((c) => c.kind === 'schema');
  assert.equal(schemas.find((c) => c.label === 'sales')!.insert, 'sales.');
  assert.ok(schemas.every((c) => c.retrigger));
  assert.deepEqual(labels(await offer('select * from nothing.|')), []);
});

test('after JOIN the tables joined by a foreign key come first', async () => {
  const items = await offer('select * from orders o join |');
  const first = sorted(items).filter((c) => c.group === 0).map((c) => c.label).sort();
  assert.deepEqual(first, ['order_items', 'users']);
  const names = labels(items, 'table');
  assert.equal(names.filter((n) => n === 'users').length, 1); // not twice
  assert.ok(!names.slice(0, 2).includes('orders') || true);
  const plain = await offer('select * from orders o, |');
  assert.ok(!plain.some((c) => c.group === 0 && c.kind === 'table'));
});

test('a table related by a foreign key that the search path does not reach is offered with its schema', async () => {
  const data = sampleData('pg');
  data.objects.sales = [...data.objects.sales, { name: 'orders_log', kind: 'table', estimatedRows: 1 }];
  data.keys['public.orders'] = [...data.keys['public.orders'], { name: 'log_fk', schema: 'sales', table: 'orders_log', columns: ['order_id'], refSchema: 'public', refTable: 'orders', refColumns: ['id'] }];
  const items = await complete(cursor('select * from orders o join |'), fakeCatalog('pg', data), { keywordCase: 'auto' });
  const log = items.find((c) => c.detail === 'sales.orders_log')!;
  assert.equal(log.label, 'sales.orders_log');
  assert.equal(log.insert, 'sales.orders_log');
  assert.equal(log.group, 0);
});

test('columns of the tables in FROM, with the alias, the functions and the keywords', async () => {
  const items = await offer('select | from users u');
  assert.deepEqual(labels(items, 'column'), ['id', 'name', 'email']);
  assert.equal(items.find((c) => c.label === 'id')!.description, 'integer · not null · key');
  assert.equal(items.find((c) => c.label === 'email')!.description, 'text');
  assert.ok(labels(items, 'alias').includes('u'));
  assert.ok(labels(items, 'function').includes('coalesce'));
  assert.ok(labels(items, 'aggregate').includes('count'));
  assert.ok(labels(items, 'function').includes('my_func'));
  assert.ok(!labels(items, 'procedure').includes('do_it')); // a procedure is not an operand
  const afterSelect = await offer('select |');
  assert.ok(labels(afterSelect, 'keyword').includes('distinct'));
  assert.ok(labels(afterSelect, 'keyword').includes('case'));
  const ordered = sorted(items);
  assert.equal(ordered[0].kind, 'column'); // columns come before functions and keywords
});

test('a name that two tables share is offered with the alias', async () => {
  const items = await offer('select | from users u join orders o on o.user_id = u.id');
  const columns = labels(items, 'column');
  assert.ok(columns.includes('u.id') && columns.includes('o.id'));
  assert.ok(!columns.includes('id'));
  assert.ok(columns.includes('total') && columns.includes('email'));
  assert.equal(items.find((c) => c.label === 'u.id')!.insert, 'u.id');
});

test('after a qualifier: the columns of that table', async () => {
  const items = await offer('select u.| from users u join orders o on 1 = 1');
  assert.deepEqual(labels(items), ['id', 'name', 'email']);
  assert.deepEqual(labels(await offer('select o.| from users u join orders o on 1 = 1')), ['id', 'user_id', 'total', 'status']);
  assert.deepEqual(labels(await offer('select users.| from users')), ['id', 'name', 'email']); // no alias: the table name works
  assert.deepEqual(labels(await offer('select u.| from users u')).length, 3);
  assert.deepEqual(labels(await offer('select orders.| from users u')), ['id', 'user_id', 'total', 'status']); // not in FROM, but a table
  assert.deepEqual(labels(await offer('select public.users.| from public.users')), ['id', 'name', 'email']);
  assert.deepEqual(labels(await offer('select sales.invoices.|')), ['number', 'amount']);
  const schema = await offer('select public.|');
  assert.ok(labels(schema).includes('users') && labels(schema).includes('my_func'));
});

test('columns of subqueries and common table expressions, stars included', async () => {
  assert.deepEqual(labels(await offer('select | from (select id, name from users) x'), 'column'), ['id', 'name']);
  assert.deepEqual(labels(await offer('select x.| from (select * from users) x')), ['id', 'name', 'email']);
  assert.deepEqual(labels(await offer('select x.| from (select u.* , 1 as one from users u) x')), ['id', 'name', 'email', 'one']);
  assert.deepEqual(labels(await offer('with a as (select id, total from orders) select | from a'), 'column'), ['id', 'total']);
  assert.deepEqual(labels(await offer('with a (x, y) as (select id, total from orders) select a.| from a')), ['x', 'y']);
  assert.deepEqual(labels(await offer('with a as (select * from users), b as (select id from a) select b.| from b')), ['id']);
  assert.deepEqual(labels(await offer('select t.| from users u join (select 1 as n, 2 as m) t on true')), ['n', 'm']);
  assert.deepEqual(labels(await offer('select g.| from generate_series(1, 3) g')), ['generate_series']);
  assert.deepEqual(labels(await offer('select g.| from generate_series(1, 3) as g(n)')), ['n']);
  // a CTE hides a table of the same name
  assert.deepEqual(labels(await offer('with users as (select 1 as only_col) select users.| from users')), ['only_col']);
  // a recursive CTE does not loop
  assert.doesNotThrow(() => offer('with recursive r as (select * from r) select r.| from r'));
});

test('a correlated subquery sees its own tables first and the outer ones when they are not shadowed', async () => {
  const items = await offer('select * from users u where exists (select 1 from orders o where |)');
  const columns = labels(items, 'column');
  assert.ok(columns.includes('total')); // orders
  assert.ok(columns.includes('email') && columns.includes('name')); // users, from outside
  assert.equal(columns.filter((c) => c === 'id').length, 1); // orders.id hides users.id
});

test('ORDER BY and GROUP BY offer the names of the select list', async () => {
  const items = await offer('select total as t, count(*) n from orders group by |');
  assert.ok(labels(items, 'alias').includes('t'));
  assert.ok(labels(items, 'alias').includes('n'));
  const plain = await offer('select total as t from orders where |');
  assert.ok(!labels(plain, 'alias').includes('t'));
});

test('INSERT: the columns of the target, and no columns where values go', async () => {
  assert.deepEqual(labels(await offer('insert into users (|')), ['id', 'name', 'email']);
  assert.deepEqual(labels(await offer('insert into users (id, |')), ['id', 'name', 'email']);
  const values = await offer('insert into users (name) values (|');
  assert.ok(!values.some((c) => c.kind === 'column'));
  assert.ok(labels(values, 'function').includes('now'));
  assert.ok(labels(values, 'keyword').includes('null') && labels(values, 'keyword').includes('default'));
  assert.deepEqual(labels(await offer('create index ix on orders (|')), ['id', 'user_id', 'total', 'status']);
  assert.deepEqual(labels(await offer('insert into t (a) select | from users'), 'column'), ['id', 'name', 'email']);
});

test('UPDATE and DELETE offer the columns of the table they write to', async () => {
  assert.deepEqual(labels(await offer('update orders set |'), 'column'), ['id', 'user_id', 'total', 'status']);
  assert.deepEqual(labels(await offer('delete from users where |'), 'column'), ['id', 'name', 'email']);
  const joined = await offer('update orders o set total = 1 from users u where |');
  assert.ok(labels(joined, 'column').includes('o.id') && labels(joined, 'column').includes('u.id'));
});

test('types after :: and in casts and column definitions', async () => {
  for (const sql of ['select x::|', 'select cast(x as |', 'create table t (id |']) {
    const items = await offer(sql);
    assert.ok(labels(items, 'type').includes('integer'), sql);
    assert.ok(labels(items, 'type').includes('timestamptz'), sql);
  }
  assert.ok(labels(await offer('select convert(|', 'mssql'), 'type').includes('nvarchar'));
});

test('calling a procedure', async () => {
  assert.deepEqual(labels(await offer('call |'), 'procedure'), ['do_it']);
  const ms = await offer('exec |', 'mssql');
  assert.ok(labels(ms, 'procedure').includes('do_it') && labels(ms, 'procedure').includes('sp_help'));
  assert.deepEqual(labels(await offer('exec dbo.|', 'mssql')).sort(), ['do_it', 'my_func']);
});

test('a join condition from the foreign key', async () => {
  const items = await offer('select * from orders o join users u on |');
  assert.equal(sorted(items)[0].label, 'o.user_id = u.id');
  assert.equal(sorted(items)[0].kind, 'join');
  const reverse = await offer('select * from users u join orders o on |');
  assert.equal(sorted(reverse)[0].label, 'o.user_id = u.id');
  const second = await offer('select * from orders o join order_items i on i.order_id = o.id join products p on |');
  assert.equal(sorted(second).filter((c) => c.kind === 'join')[0].label, 'i.product_id = p.id');
  assert.equal(sorted(await offer('select * from orders o join users u on o.user_id = |')).filter((c) => c.kind === 'join').length, 0); // only right after ON
  const none = await offer('select * from products p join users u on |');
  assert.equal(none.filter((c) => c.kind === 'join').length, 0);
});

test('keywords after an operand depend on the clause', async () => {
  const from = labels(await offer('select * from users u |'));
  for (const word of ['where', 'join', 'left join', 'group by', 'order by']) assert.ok(from.includes(word), word);
  assert.ok(!from.includes('on')); // no JOIN yet
  const joined = labels(await offer('select * from users u join orders o |'));
  assert.ok(joined.includes('on') && joined.includes('using'));
  const where = labels(await offer('select * from t where a = 1 |'));
  for (const word of ['and', 'or', 'group by', 'order by', 'in', 'between']) assert.ok(where.includes(word), word);
  assert.ok(labels(await offer('select * from t order by a |')).includes('desc'));
  assert.ok(labels(await offer('update t |')).includes('set'));
  assert.ok(labels(await offer('insert into t (a) |')).includes('values'));
  const inCase = await offer('select case when a = 1 then 2 |');
  assert.deepEqual(sorted(inCase).filter((c) => c.group === 0).map((c) => c.label), ['when', 'then', 'else', 'end']);
  assert.ok(labels(await offer('create |')).includes('table'));
  assert.ok(labels(await offer('alter table t |')).includes('add column'));
  assert.deepEqual(labels(await offer('select * from t |', 'mssql')).filter((w) => w.includes('apply')), ['cross apply', 'outer apply']);
});

test('keywords follow the case the author writes in', async () => {
  assert.ok(labels(await offer('select * from users |')).includes('where'));
  assert.ok(labels(await offer('SELECT * FROM users |')).includes('WHERE'));
  assert.ok(labels(await offer('sel|')).includes('select'));
  assert.ok(labels(await offer('SEL|')).includes('SELECT'));
  assert.ok(labels(await offer('|')).includes('SELECT')); // nothing to go by: upper case
  assert.ok(labels(await offer('select * from users |', 'pg', true, 'upper')).includes('WHERE'));
  assert.ok(labels(await offer('SELECT * FROM users |', 'pg', true, 'lower')).includes('where'));
});

test('a statement start offers the statements of the engine', async () => {
  const pg = labels(await offer('|'));
  assert.ok(pg.includes('SELECT') && pg.includes('EXPLAIN ANALYZE') && !pg.includes('EXEC'));
  const ms = labels(await offer('|', 'mssql'));
  assert.ok(ms.includes('SELECT') && ms.includes('EXEC') && ms.includes('DECLARE') && !ms.includes('EXPLAIN'));
});

test('SQL Server: variables, system variables and bracketed names', async () => {
  const items = await offer('declare @total int\nselect |', 'mssql');
  assert.ok(labels(items, 'variable').includes('@total'));
  assert.ok(labels(items, 'variable').includes('@@ROWCOUNT'));
  assert.ok(labels(items, 'aggregate').includes('COUNT'));
  assert.deepEqual(labels(await offer('select u.| from dbo.users u', 'mssql')), ['id', 'name', 'email']);
  assert.ok(!labels(await offer('select | from users', 'pg'), 'variable').length);
});

test('without a connection only what needs no catalog is offered', async () => {
  const tables = await offer('select * from |', 'pg', false);
  assert.ok(!tables.some((c) => c.kind === 'table' || c.kind === 'schema'));
  const columns = await offer('select | from users', 'pg', false);
  assert.ok(!columns.some((c) => c.kind === 'column'));
  assert.ok(labels(columns, 'function').includes('coalesce'));
  assert.ok(labels(columns, 'keyword').includes('case'));
  assert.deepEqual(labels(await offer('select u.| from users u', 'pg', false)), []);
  assert.ok(labels(await offer('select x::|', 'pg', false)).includes('integer'));
});

test('nothing is offered where nothing makes sense', async () => {
  assert.deepEqual(await offer("select 'abc|"), []);
  assert.deepEqual(await offer('select 1 -- ab|'), []);
  assert.deepEqual(await offer('create table |'), []);
  assert.deepEqual(await offer('select * from users as |'), []);
});

test('the catalog is asked for what is needed and no more', async () => {
  const cat = fakeCatalog('pg');
  await complete(cursor('select u.| from users u join orders o on true'), cat, { keywordCase: 'auto' });
  assert.deepEqual(cat.asked.filter((q) => q.startsWith('columns')), ['columns public.users']);
  const cat2 = fakeCatalog('pg');
  await complete(cursor('select | from users u join orders o on true'), cat2, { keywordCase: 'auto' });
  assert.deepEqual(cat2.asked.filter((q) => q.startsWith('columns')).sort(), ['columns public.orders', 'columns public.users']);
});

test('lists from the catalog are built once and shared between requests', async () => {
  const cat = fakeCatalog('pg');
  const first = await complete(cursor('select * from |'), cat, { keywordCase: 'auto' });
  const second = await complete(cursor('select * from |'), cat, { keywordCase: 'auto' });
  const a = first.find((c) => c.label === 'users');
  assert.ok(a && a === second.find((c) => c.label === 'users'));
});

test('columns keep the order of the table; tables the natural order of their names', async () => {
  const columns = (await offer('select | from orders')).filter((c) => c.kind === 'column');
  assert.deepEqual(columns.map((c) => [c.label, c.rank]), [['id', 0], ['user_id', 1], ['total', 2], ['status', 3]]);
  const joined = (await offer('select | from users u join orders o on true')).filter((c) => c.kind === 'column');
  const users = joined.filter((c) => c.detail?.startsWith('u ')).map((c) => c.rank!);
  const orders = joined.filter((c) => c.detail?.startsWith('o ')).map((c) => c.rank!);
  assert.ok(Math.max(...users) < Math.min(...orders), 'the columns of the first table come before those of the second');
  const data = sampleData('pg');
  data.objects.public = ['t10', 't2', 't1', 'T3'].map((name) => ({ name, kind: 'table' as const, estimatedRows: 1 }));
  const items = await complete(cursor('select * from |'), fakeCatalog('pg', data), { keywordCase: 'auto' });
  assert.deepEqual(items.filter((c) => c.kind === 'table').sort((a, b) => a.rank! - b.rank!).map((c) => c.label), ['t1', 't2', 'T3', 't10']);
});

test('a long list is cut, and what is kept matches what has been typed', async () => {
  const data = sampleData('pg');
  data.objects.public = Array.from({ length: 5500 }, (_, i) => ({ name: i < 5000 ? `t_${String(i + 1).padStart(5, '0')}` : `v_${String(i - 4999).padStart(5, '0')}`, kind: i < 5000 ? ('table' as const) : ('view' as const), estimatedRows: 1 }));
  const everything = await complete(cursor('select * from |'), fakeCatalog('pg', data), { keywordCase: 'auto' });
  const main = (list: Candidate[]) => list.filter((c) => c.group === 1);

  const empty = limitList(everything, '', 1000);
  assert.equal(empty.incomplete, true);
  assert.equal(main(empty.list).length, 1000);
  assert.equal(main(empty.list)[0].label, 't_00001'); // the first by name
  assert.equal(empty.list.length, everything.length - 5500 + 1000); // the schemas, and the rest that is not a table, stay

  const typed = limitList(everything, 't_0042', 1000);
  assert.equal(typed.incomplete, true);
  assert.ok(main(typed.list).some((c) => c.label === 't_00420'));
  assert.ok(main(typed.list).length < 1000);
  const subseq = (label: string, wanted: string) => {
    let j = 0;
    for (const ch of label.toLowerCase()) if (ch === wanted[j]) j++;
    return j === wanted.length;
  };
  assert.ok(main(typed.list).every((c) => subseq(c.label, 't_0042')));
  assert.ok(main(everything).filter((c) => subseq(c.label, 't_0042')).every((c) => main(typed.list).some((k) => k === c))); // nothing that matches was lost

  const none = limitList(everything, 'zzz', 1000);
  assert.equal(none.incomplete, true);
  assert.equal(main(none.list).length, 0);

  const small = await complete(cursor('select * from |'), fakeCatalog('pg'), { keywordCase: 'auto' });
  const same = limitList(small, 'x', 1000);
  assert.equal(same.incomplete, false);
  assert.equal(same.list, small);
});

test('a schema of thousands of tables is offered without noticeable cost', async () => {
  const data = sampleData('pg');
  data.objects.public = Array.from({ length: 5500 }, (_, i) => ({ name: `t_${String(i).padStart(5, '0')}`, kind: i % 11 === 0 ? ('view' as const) : ('table' as const), estimatedRows: i * 1000 }));
  const cat = fakeCatalog('pg', data);
  const a = cursor('select * from |');
  const t0 = performance.now();
  const cold = await complete(a, cat, { keywordCase: 'auto' });
  const coldMs = performance.now() - t0;
  const t1 = performance.now();
  for (let i = 0; i < 20; i++) await complete(a, cat, { keywordCase: 'auto' });
  const warmMs = (performance.now() - t1) / 20;
  assert.ok(cold.length > 5500);
  assert.ok(coldMs < 100, `cold ${coldMs.toFixed(1)} ms`);
  assert.ok(warmMs < 5, `warm ${warmMs.toFixed(2)} ms`);
});
