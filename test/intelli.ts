// Helpers for the IntelliSense tests: SQL with a `|` where the cursor is.
import { analyze, ctesOf, scopeOf, outputsOf, type Analysis, type Name, type SourceRef } from '../src/intellisense/analyze.ts';
import type { Dialect } from '../src/sql/tokenize.ts';

export function cursor(sqlWithBar: string, dialect: Dialect = 'pg', options: { keepWord?: boolean } = {}): Analysis {
  const offset = sqlWithBar.indexOf('|');
  if (offset < 0) throw new Error('no cursor in the test SQL');
  return analyze(sqlWithBar.slice(0, offset) + sqlWithBar.slice(offset + 1), offset, dialect, options);
}

const path = (names: Name[]): string => names.map((n) => (n.quoted ? `"${n.text}"` : n.text)).join('.');

/** What a source is called in the statement: its alias, or its name. */
export const label = (source: SourceRef): string => (source.alias ? source.alias.text : source.kind === 'subquery' ? '(subquery)' : path(source.path));

/** `alias=table` for each source in scope, innermost first; sources of an outer block are marked with `^`. */
export const scope = (a: Analysis): string[] =>
  scopeOf(a).map(({ source, depth }) => `${'^'.repeat(depth)}${source.alias ? `${source.alias.text}=` : ''}${source.kind === 'subquery' ? '(subquery)' : path(source.path)}${source.kind === 'function' ? '()' : ''}`);

export const cteNames = (a: Analysis): string[] => ctesOf(a.block).map((c) => c.name.text);

export const outputNames = (a: Analysis, index = 0): string[] =>
  outputsOf(a.parsed, a.block.children[index] ?? a.block).map((o) => (o.star ? `${path(o.star)}${o.star.length ? '.' : ''}*` : (o.name ?? '?')));

// ---- a catalog in memory ----------------------------------------------------------------------------------------------------

import type { CatalogView } from '../src/intellisense/resolve.ts';
import type { CatalogContext, ColumnInfo, ForeignKeyInfo, FunctionInfo, ObjectInfo } from '../src/worker/protocol.ts';

const col = (name: string, type: string, nullable = true, isKey = false): ColumnInfo => ({ name, type, nullable, isKey, kind: 'text' });

export interface FakeData {
  searchPath: string[];
  schemas: string[];
  objects: Record<string, ObjectInfo[]>;
  columns: Record<string, ColumnInfo[]>;
  functions: Record<string, FunctionInfo[]>;
  keys: Record<string, ForeignKeyInfo[]>;
}

export function sampleData(dialect: Dialect): FakeData {
  const schema = dialect === 'pg' ? 'public' : 'dbo';
  const fk = (name: string, table: string, columns: string[], refTable: string, refColumns: string[]): ForeignKeyInfo => ({ name, schema, table, columns, refSchema: schema, refTable, refColumns });
  const orderUser = fk('orders_user_fk', 'orders', ['user_id'], 'users', ['id']);
  const itemOrder = fk('items_order_fk', 'order_items', ['order_id'], 'orders', ['id']);
  const itemProduct = fk('items_product_fk', 'order_items', ['product_id'], 'products', ['id']);
  return {
    searchPath: dialect === 'pg' ? ['pg_catalog', 'public'] : ['dbo'],
    schemas: [schema, 'sales'],
    objects: {
      [schema]: [
        { name: 'users', kind: 'table', estimatedRows: 1200 },
        { name: 'orders', kind: 'table', estimatedRows: 48000 },
        { name: 'order_items', kind: 'table', estimatedRows: 150000 },
        { name: 'products', kind: 'table', estimatedRows: 300 },
        { name: 'active_users', kind: 'view', estimatedRows: null },
        { name: 'Mixed Case', kind: 'table', estimatedRows: 1 },
        { name: 'order', kind: 'table', estimatedRows: 1 },
      ],
      sales: [{ name: 'invoices', kind: 'table', estimatedRows: 10 }],
    },
    columns: {
      [`${schema}.users`]: [col('id', 'integer', false, true), col('name', 'text', false), col('email', 'text')],
      [`${schema}.orders`]: [col('id', 'integer', false, true), col('user_id', 'integer'), col('total', 'numeric(10,2)'), col('status', 'text')],
      [`${schema}.order_items`]: [col('order_id', 'integer', false, true), col('product_id', 'integer', false, true), col('qty', 'integer')],
      [`${schema}.products`]: [col('id', 'integer', false, true), col('name', 'text'), col('price', 'numeric(10,2)')],
      [`${schema}.active_users`]: [col('id', 'integer'), col('name', 'text')],
      [`${schema}.Mixed Case`]: [col('Some Column', 'integer')],
      [`sales.invoices`]: [col('number', 'integer'), col('amount', 'numeric')],
    },
    functions: {
      [schema]: [
        { name: 'my_func', kind: 'function', args: dialect === 'pg' ? 'a integer, b text' : '@a int, @b nvarchar(50)', returns: 'integer' },
        { name: 'my_func', kind: 'function', args: dialect === 'pg' ? 'a integer' : '@a int', returns: 'integer' },
        { name: 'do_it', kind: 'procedure', args: '', returns: '' },
      ],
      sales: [],
    },
    keys: {
      [`${schema}.orders`]: [orderUser, itemOrder],
      [`${schema}.users`]: [orderUser],
      [`${schema}.order_items`]: [itemOrder, itemProduct],
      [`${schema}.products`]: [itemProduct],
    },
  };
}

/** A catalog over `FakeData`; it counts what it was asked, and its arrays are stable between calls like the real cache's. */
export function fakeCatalog(dialect: Dialect, data: FakeData = sampleData(dialect), ready = true): CatalogView & { asked: string[] } {
  const asked: string[] = [];
  const context: CatalogContext = { database: 'db', searchPath: data.searchPath };
  return {
    ready,
    asked,
    context: async () => (asked.push('context'), ready ? context : undefined),
    schemas: async () => (asked.push('schemas'), ready ? data.schemas : []),
    objects: async (schema) => (asked.push(`objects ${schema}`), ready ? (data.objects[schema] ?? []) : []),
    columns: async (schema, object) => (asked.push(`columns ${schema}.${object}`), ready ? (data.columns[`${schema}.${object}`] ?? []) : []),
    functions: async (schema) => (asked.push(`functions ${schema}`), ready ? (data.functions[schema] ?? []) : []),
    foreignKeys: async (schema, object) => (asked.push(`fks ${schema}.${object}`), ready ? (data.keys[`${schema}.${object}`] ?? []) : []),
  };
}

// ---- generated text ---------------------------------------------------------------------------------------------------------

/** A small seeded generator, so a failing case can be found again. */
export function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A statement that is valid enough in shape (SELECT with joins and conditions, INSERT, UPDATE, DELETE, WITH, UNION). */
export function randomStatement(rand: () => number, depth = 0): string {
  const pick = <T>(list: T[]): T => list[Math.floor(rand() * list.length)];
  const name = () => pick(['a', 'b', 'id', 'name', 't.id', 'u.total', '"Odd Name"', 'count(*)', 'coalesce(a, 0)', "'x,y'", '1', '-1', '1.5e3', 'a::int', 'a || b', 'f(x, g(y))', 'case when a > 1 then 2 else 3 end', 'a /* c */', '(select 1)']);
  const cond = (): string => pick([`${name()} = ${name()}`, `${name()} in (1, 2, 3)`, `${name()} between 1 and 2`, `not ${name()} is null`, `(${name()} < 1 or ${name()} > 2)`, `exists (select 1 from z where z.a = ${name()})`, `${name()} like 'x%'`]);
  const list = (n: number, item: () => string = name) => Array.from({ length: n }, item).join(pick([', ', ',', ' , ', ',\n']));
  const kinds = [
    () => `select ${pick(['', 'distinct '])}${list(1 + Math.floor(rand() * 4))} from ${pick(['t', 't x', 'public.t as x', 'a, b'])}${rand() < 0.5 ? ` ${pick(['join', 'left join', 'inner join'])} u on ${cond()}${rand() < 0.3 ? ` and ${cond()}` : ''}` : ''}${rand() < 0.7 ? ` where ${cond()}${rand() < 0.5 ? ` ${pick(['and', 'or'])} ${cond()}` : ''}` : ''}${rand() < 0.3 ? ` group by ${list(2)}` : ''}${rand() < 0.3 ? ` order by ${list(2)} ${pick(['asc', 'desc'])}` : ''}${rand() < 0.2 ? ' limit 5' : ''}`,
    () => `insert into t (${list(2, () => pick(['a', 'b', 'c']))}) values (${list(2)})${rand() < 0.3 ? `, (${list(2)})` : ''}`,
    () => `update t set ${list(2, () => `${pick(['a', 'b'])} = ${name()}`)} where ${cond()}`,
    () => `delete from t where ${cond()}`,
    () => `with c as (${randomStatement(rand, depth + 1)}) select * from c`,
    () => `${randomStatement(rand, depth + 1)} ${pick(['union', 'union all'])} ${randomStatement(rand, depth + 1)}`,
  ];
  return (depth > 1 ? kinds[0] : pick(kinds))();
}
