import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hoverAt } from '../src/intellisense/hover.ts';
import { makeSignature, signatureAt, splitParams } from '../src/intellisense/signature.ts';
import type { Dialect } from '../src/sql/tokenize.ts';
import { fakeCatalog, sampleData } from './intelli.ts';

async function hover(sqlWithBar: string, dialect: Dialect = 'pg', ready = true) {
  const offset = sqlWithBar.indexOf('|');
  const text = sqlWithBar.slice(0, offset) + sqlWithBar.slice(offset + 1);
  // the mouse points at the character after the bar; the editor hands over the position after it
  return hoverAt(text, offset + 1, dialect, fakeCatalog(dialect, sampleData(dialect), ready));
}

async function signature(sqlWithBar: string, dialect: Dialect = 'pg') {
  const offset = sqlWithBar.indexOf('|');
  const text = sqlWithBar.slice(0, offset) + sqlWithBar.slice(offset + 1);
  return signatureAt(text, offset, dialect, fakeCatalog(dialect));
}

test('hovering a table says what it is and lists its columns', async () => {
  const h = await hover('select * from us|ers');
  assert.equal(h?.kind, 'table');
  assert.equal(h?.title, 'public.users');
  assert.equal(h?.subtitle, 'table · ~1.2K rows');
  assert.deepEqual(h?.lines, ['id  integer  not null  key', 'name  text  not null', 'email  text']);
  assert.equal((await hover('select * from active_us|ers'))?.kind, 'view');
  assert.equal((await hover('select * from public.us|ers'))?.title, 'public.users');
  assert.equal((await hover('select * from sales.inv|oices'))?.title, 'sales.invoices');
  assert.equal((await hover('select * from nothing|here')), undefined);
});

test('hovering a schema or an alias', async () => {
  const schema = await hover('select * from pub|lic.users');
  assert.equal(schema?.kind, 'schema');
  assert.equal(schema?.title, 'public');
  assert.match(schema!.subtitle!, /schema · 7 objects/);
  const alias = await hover('select o.id from orders |o');
  assert.equal(alias?.title, 'public.orders'); // the alias where it is defined: the table it stands for
  assert.match(alias!.subtitle!, /alias of public.orders/);
  const use = await hover('select |o.id from orders o');
  assert.equal(use?.kind, 'table');
  assert.equal(use?.title, 'public.orders');
  assert.match(use!.subtitle!, /alias of public\.orders/);
});

test('hovering a column says its type, from a qualified or a bare name', async () => {
  const qualified = await hover('select u.na|me from users u');
  assert.equal(qualified?.kind, 'column');
  assert.equal(qualified?.title, 'u.name');
  assert.equal(qualified?.subtitle, 'text · not null');
  const bare = await hover('select tot|al from orders o join users u on true');
  assert.equal(bare?.title, 'o.total');
  assert.equal(bare?.subtitle, 'numeric(10,2)');
  const key = await hover('select i|d from users');
  assert.equal(key?.subtitle, 'integer · not null · key');
  assert.equal(await hover('select zzz| from users'), undefined);
  const viaCte = await hover('with a as (select * from users) select a.em|ail from a');
  assert.equal(viaCte?.title, 'a.email');
});

test('hovering a function shows its signature', async () => {
  const known = await hover('select coal|esce(a, b)');
  assert.equal(known?.kind, 'function');
  assert.equal(known?.title, 'coalesce(value, ...) → same as input');
  const aggregate = await hover('select cou|nt(*) from users');
  assert.equal(aggregate?.subtitle, 'aggregate function');
  const own = await hover('select my_f|unc(1)');
  assert.equal(own?.kind, 'function');
  assert.match(own!.title, /public\.my_func\(a integer, b text\) → integer/);
  assert.equal(own!.lines.length, 1); // the other overload
  assert.equal((await hover('select unknown_f|n(1)')), undefined);
});

test('without a connection only what is known without it is described', async () => {
  assert.equal(await hover('select * from us|ers', 'pg', false), undefined);
  assert.equal((await hover('select coal|esce(1)', 'pg', false))?.kind, 'function');
});

test('SQL Server: variables and bracketed names', async () => {
  const v = await hover('declare @total int; select @tot|al', 'mssql');
  assert.equal(v?.kind, 'variable');
  const t = await hover('select * from dbo.[us|ers]', 'mssql');
  assert.equal(t?.title, 'dbo.users');
});

test('parameters are split at the commas that separate them', () => {
  assert.deepEqual(splitParams('a integer, b text'), ['a integer', 'b text']);
  assert.deepEqual(splitParams('a numeric(10, 2), b text DEFAULT \'x, y\''), ['a numeric(10, 2)', "b text DEFAULT 'x, y'"]);
  assert.deepEqual(splitParams(''), []);
  assert.deepEqual(splitParams('*'), ['*']);
  assert.deepEqual(splitParams('value, ...'), ['value', '...']);
  const s = makeSignature('f', 'a integer, b text', 'integer');
  assert.equal(s.label, 'f(a integer, b text) → integer');
  assert.deepEqual(s.params.map(([from, to]) => s.label.slice(from, to)), ['a integer', 'b text']);
});

test('signature help follows the argument the cursor is at', async () => {
  const first = await signature('select coalesce(|');
  assert.equal(first?.signatures[0].label, 'coalesce(value, ...) → same as input');
  assert.equal(first?.param, 0);
  const later = await signature('select coalesce(a, b, c, |');
  assert.equal(later?.param, 1); // the last parameter is `...`: it stays on it
  const nested = await signature('select round(coalesce(a, 1), |');
  assert.equal(nested?.signatures[0].label, 'round(x, scale) → numeric');
  assert.equal(nested?.param, 1);
  const inner = await signature('select round(coalesce(a, |');
  assert.match(inner!.signatures[0].label, /^coalesce/);
  assert.equal(await signature('select a + |'), undefined);
  assert.equal(await signature('select x in (|'), undefined);
  assert.equal(await signature('select nothing_known(|'), undefined);
});

test('a function of the system schema is described once if the built-in list has it, from the catalog if it does not', async () => {
  const data = sampleData('pg');
  data.functions.pg_catalog = [
    { name: 'round', kind: 'function', args: 'numeric, integer', returns: 'numeric' },
    { name: 'round', kind: 'function', args: 'double precision', returns: 'double precision' },
    { name: 'pg_get_indexdef', kind: 'function', args: 'oid', returns: 'text' },
  ];
  const at = async (sql: string) => {
    const offset = sql.indexOf('|');
    return signatureAt(sql.slice(0, offset) + sql.slice(offset + 1), offset, 'pg', fakeCatalog('pg', data));
  };
  assert.deepEqual((await at('select round(|'))?.signatures.map((s) => s.label), ['round(x, scale) → numeric']);
  assert.deepEqual((await at('select pg_get_indexdef(|'))?.signatures.map((s) => s.label), ['pg_get_indexdef(oid) → text']);
  assert.equal((await at('select pg_catalog.round(|'))?.signatures.length, 2, 'asking for the system schema by name lists what it has');
});

test('signature help for the functions of the schema: one signature per overload, the one that fits first', async () => {
  const one = await signature('select my_func(|');
  assert.deepEqual(one?.signatures.map((s) => s.label), ['my_func(a integer, b text) → integer', 'my_func(a integer) → integer']);
  assert.equal(one?.active, 0);
  const two = await signature('select my_func(1, |');
  assert.equal(two?.active, 0);
  assert.equal(two?.param, 1);
  const third = await signature('select public.my_func(1, 2, |');
  assert.equal(third?.signatures.length, 2);
  const ms = await signature('select dbo.my_func(|', 'mssql');
  assert.equal(ms?.signatures[0].label, 'my_func(@a int, @b nvarchar(50)) → integer');
});
