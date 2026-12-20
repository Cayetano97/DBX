import { tr } from './translate.ts';
// What a view of a table is made of beyond the table: how it is sorted and which rows it keeps. Pure (the page, the host, the
// worker and the tests all use it): what may be sorted by, whether a filter is one condition and nothing else, and the SQL
// for each.
import { quoteRef } from '../sql/dialect.ts';
import { tokenize, type Dialect } from '../sql/tokenize.ts';
import type { ColumnInfo, SortKey, ViewSpec } from '../worker/protocol.ts';

/** A filter longer than this is not a condition anybody typed. */
export const MAX_FILTER_CHARS = 10_000;

/** Most columns the rows can be sorted by at once. */
export const MAX_SORT_COLUMNS = 8;

export const NO_VIEW: ViewSpec = { sort: [], filter: '' };

export const isPlain = (view: ViewSpec): boolean => view.sort.length === 0 && view.filter.trim() === '';

export const sameView = (a: ViewSpec, b: ViewSpec): boolean =>
  a.filter.trim() === b.filter.trim() && a.sort.length === b.sort.length && a.sort.every((s, i) => s.column === b.sort[i].column && s.desc === b.sort[i].desc);

/** The type without its length or its array brackets: `character varying(20)[]` is `character varying`. */
const baseType = (type: string): string => type.replace(/\[\]$/, '').replace(/\(.*$/, '').trim().toLowerCase();

const UNSORTABLE: Record<Dialect, ReadonlySet<string>> = {
  // no ordering operator: ORDER BY on them is an error
  pg: new Set(['json', 'xml', 'point', 'lseg', 'line', 'box', 'path', 'polygon', 'circle']),
  mssql: new Set(['text', 'ntext', 'image', 'xml', 'geography', 'geometry']),
  // spatial values have no order; JSON is ordered but not in a way that means anything
  mysql: new Set(['json', 'geometry', 'point', 'linestring', 'polygon', 'multipoint', 'multilinestring', 'multipolygon', 'geometrycollection']),
  // every value of every type can be compared
  sqlite: new Set(),
  // LOBs and XML cannot be sorted (ORA-00932)
  oracle: new Set(['clob', 'nclob', 'blob', 'bfile', 'long', 'long raw', 'xmltype', 'sdo_geometry']),
};

/** Whether the server can sort by a column of this type. */
export const isSortable = (engine: Dialect, type: string): boolean => !UNSORTABLE[engine].has(baseType(type));

/**
 * Why a filter is not accepted, or undefined when it is: a filter is one condition, so it has no `;` (which would end it and
 * start another statement) and its parentheses close (or the condition would close the ones it is put inside of). What the
 * condition says about the table is for the server to judge.
 */
export function checkFilter(text: string, dialect: Dialect): string | undefined {
  if (text.length > MAX_FILTER_CHARS) return tr('A filter is a condition: this one is more than {0} characters.', MAX_FILTER_CHARS.toLocaleString('en'));
  let depth = 0;
  for (const token of tokenize(text, dialect)) {
    // MySQL and MariaDB run what is inside `/*! … */` and `/*M! … */`: it is code that only looks like a comment, and what is in
    // it (a parenthesis that closes the condition, say) would not be seen here.
    if (token.kind === 'comment' && dialect === 'mysql' && /^\/\*M?!/i.test(text.slice(token.start, token.start + 4))) return tr('A filter cannot contain an executable comment ("/*! … */").');
    if (token.kind !== 'punct') continue;
    const ch = text[token.start];
    if (ch === ';') return tr('A filter is one condition: it cannot contain ";".');
    if (ch === '(') depth++;
    else if (ch === ')' && --depth < 0) return tr('There is a ")" with no "(" before it.');
  }
  return depth > 0 ? tr('A "(" is never closed.') : undefined;
}

/** `WHERE (condition)` for a filter, or nothing: the condition goes on a line of its own so that a `--` comment cannot swallow the closing parenthesis. */
export const whereSql = (filter: string): string => (filter.trim() === '' ? '' : `WHERE (\n${filter.trim()}\n)`);

/**
 * The columns a sort asks for, with the key columns after them so that the order is the same every time it is asked for. The columns
 * are said with the table in front (`qualifier`): a bare name in an ORDER BY means the column of the select list that is called that,
 * and a select list that cuts long text or writes dates and decimals as text would be sorted by what it cut or wrote.
 */
export function orderBySql(engine: Dialect, sort: readonly SortKey[], tieBreakers: readonly string[], qualifier = ''): string {
  const quote = (name: string): string => quoteRef(engine, name, qualifier);
  const used = new Set(sort.map((s) => s.column));
  return [...sort.map((s) => `${quote(s.column)} ${s.desc ? 'DESC' : 'ASC'}`), ...tieBreakers.filter((c) => !used.has(c)).map(quote)].join(', ');
}

/** Why a sort cannot be applied to these columns, or undefined when it can. */
export function checkSort(engine: Dialect, sort: readonly SortKey[], columns: readonly ColumnInfo[]): string | undefined {
  if (sort.length > MAX_SORT_COLUMNS) return tr('Rows can be sorted by up to {0} columns.', MAX_SORT_COLUMNS);
  const seen = new Set<string>();
  for (const { column } of sort) {
    const info = columns.find((c) => c.name === column);
    if (!info) return tr('There is no column "{0}".', column);
    if (seen.has(column)) return tr('"{0}" is in the sort twice.', column);
    seen.add(column);
    if (!isSortable(engine, info.type)) return tr('"{0}" is {1}, which cannot be sorted.', column, info.type);
  }
  return undefined;
}
