// The table designer's working copy of a table, the tables it starts from, and the edits it makes: each one is a function on
// the copy that leaves it consistent (a column that goes takes with it the keys and indexes that were made from it), so that
// the page has little to decide and the rules can be tested without a page. Pure: no VS Code.
import { dialectInfo } from '../sql/dialect.ts';
import { quoteName } from '../sql/names.ts';
import type { Dialect } from '../sql/tokenize.ts';
import { cloneTable, emptyTable, type CheckDef, type ColumnDef, type ForeignKeyDef, type IndexDef, type KeyDef, type TableDef } from './model.ts';

/** A copy to edit: every element that exists in the database remembers its name there, so that a rename is not taken for a drop and an add. */
export function startDesign(table: TableDef): TableDef {
  const copy = cloneTable(table);
  for (const column of copy.columns) column.origin = column.name;
  if (copy.primaryKey) copy.primaryKey.origin = copy.primaryKey.name;
  for (const list of [copy.uniques, copy.checks, copy.foreignKeys, copy.indexes, copy.others]) for (const item of list) item.origin = item.name;
  return copy;
}

/** The table without the designer's bookkeeping: what the database would say about it. */
export function withoutOrigins(table: TableDef): TableDef {
  const copy = cloneTable(table);
  for (const column of copy.columns) delete column.origin;
  delete copy.primaryKey?.origin;
  for (const list of [copy.uniques, copy.checks, copy.foreignKeys, copy.indexes, copy.others]) for (const item of list) delete item.origin;
  return copy;
}

/**
 * The names a designer gives what it makes, in the style of the engine: PostgreSQL's own (`t_pkey`, `t_a_fkey`), SQL Server's prefixes
 * (`PK_t`), the same prefixes for MySQL and SQLite, and Oracle's in capitals (a lower case name there has to be quoted everywhere).
 */
function nameStyle(dialect: Dialect): {
  base: string;
  column: string;
  primaryKey: (table: string) => string;
  unique: (table: string, columns: string) => string;
  check: (table: string) => string;
  foreignKey: (table: string, columns: string) => string;
  index: (table: string, columns: string) => string;
} {
  if (dialect === 'pg') {
    return { base: 'new_table', column: 'column', primaryKey: (t) => `${t}_pkey`, unique: (t, c) => `${t}_${c}_key`, check: (t) => `${t}_check`, foreignKey: (t, c) => `${t}_${c}_fkey`, index: (t, c) => `${t}_${c}_idx` };
  }
  const prefixed = { primaryKey: (t: string) => `PK_${t}`, unique: (t: string, c: string) => `UQ_${t}_${c}`, check: (t: string) => `CK_${t}`, foreignKey: (t: string, c: string) => `FK_${t}_${c}`, index: (t: string, c: string) => `ix_${t}_${c}` };
  if (dialect === 'oracle') {
    const up = (f: (...a: string[]) => string) => (...a: string[]): string => f(...a).toUpperCase();
    return { base: 'NEW_TABLE', column: 'NEW_COLUMN', primaryKey: up(prefixed.primaryKey), unique: up(prefixed.unique), check: up(prefixed.check), foreignKey: up(prefixed.foreignKey), index: up(prefixed.index) };
  }
  // a MySQL primary key is always called PRIMARY
  return { base: 'new_table', column: 'column', ...prefixed, primaryKey: dialect === 'mysql' ? () => 'PRIMARY' : prefixed.primaryKey };
}

/** What a new table starts as: a name, and a key column. */
export function newTable(schema: string, dialect: Dialect, taken: readonly string[] = []): TableDef {
  const style = nameStyle(dialect);
  const name = freeName(dialect, taken, style.base);
  const table = emptyTable(schema, name);
  const identity = { mode: dialect === 'pg' || dialect === 'oracle' ? ('always' as const) : ('by default' as const), start: '1', increment: '1' };
  const type = { pg: 'integer', mssql: 'int', mysql: 'int', sqlite: 'INTEGER', oracle: 'NUMBER(10)' }[dialect];
  table.columns = [{ name: dialect === 'oracle' ? 'ID' : 'id', type, nullable: false, identity }];
  table.primaryKey = { name: style.primaryKey(name), columns: [{ name: table.columns[0].name }], ...(dialect === 'mssql' ? { clustered: true } : {}) };
  return table;
}

// ---- names ---------------------------------------------------------------------------------------------------------------------

/** How the engine compares names: PostgreSQL and Oracle tell upper from lower case, the others do not. */
export const foldName = (dialect: Dialect, name: string): string => (dialectInfo(dialect).caseSensitiveQuoted ? name : name.toLowerCase());

/** `base`, or `base_2`, `base_3`... whichever of them is not in `taken`. */
export function freeName(dialect: Dialect, taken: Iterable<string>, base: string): string {
  const used = new Set([...taken].map((name) => foldName(dialect, name)));
  let name = base;
  for (let n = 2; used.has(foldName(dialect, name)); n++) name = `${base}_${n}`;
  return name;
}

/** The names the table's constraints have: they share one list. */
const constraintNames = (table: TableDef): string[] => [
  ...(table.primaryKey ? [table.primaryKey.name] : []),
  ...table.uniques.map((k) => k.name),
  ...table.checks.map((k) => k.name),
  ...table.foreignKeys.map((k) => k.name),
  ...table.others.map((k) => k.name),
];

const joined = (columns: readonly string[]): string => columns.join('_').replace(/[^A-Za-z0-9_]/g, '_');

// ---- what says a column ----------------------------------------------------------------------------------------------------------

/** Whether an expression says the column (as a word, in brackets, in double quotes or in backticks), leaving what is inside string literals out. */
export function mentionsColumn(expr: string, column: string): boolean {
  const code = expr.replace(/'(?:[^']|'')*'/g, "''");
  const escaped = column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_@#$])(\\[${escaped}\\]|"${escaped}"|\`${escaped}\`|${escaped})($|[^A-Za-z0-9_])`, 'i').test(code);
}

/**
 * An expression with some columns, wherever they are said (in brackets, in double quotes, in backticks or as plain words), said by other
 * names: all at once, so that two columns that swap names do not end up with one.
 */
export function renameColumnsInExpression(expr: string, renames: ReadonlyMap<string, string>, dialect: Dialect): string {
  if (renames.size === 0) return expr;
  const alternatives = [...renames.keys()].sort((a, b) => b.length - a.length).map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const pattern = new RegExp(`\\[(${alternatives})\\]|"(${alternatives})"|\`(${alternatives})\`|(?<![A-Za-z0-9_@#$])(${alternatives})(?![A-Za-z0-9_(])`, 'gi');
  const lookup = new Map([...renames].map(([from, to]) => [from.toLowerCase(), to]));
  // what is inside a string literal is text, not a name
  return expr.replace(/'(?:[^']|'')*'|[^']+/g, (part) =>
    part.startsWith("'")
      ? part
      : part.replace(pattern, (_found, bracketed: string | undefined, quoted: string | undefined, backticked: string | undefined, plain: string | undefined) => {
          const to = lookup.get((bracketed ?? quoted ?? backticked ?? plain)!.toLowerCase())!;
          if (bracketed !== undefined) return `[${to}]`;
          if (backticked !== undefined) return `\`${to.replaceAll('`', '``')}\``;
          return quoted !== undefined ? `"${to.replaceAll('"', '""')}"` : quoteName(dialect, to);
        }),
  );
}

export const renameInExpression = (expr: string, from: string, to: string, dialect: Dialect): string => renameColumnsInExpression(expr, new Map([[from, to]]), dialect);

// ---- edits -----------------------------------------------------------------------------------------------------------------------

export function addColumn(table: TableDef, dialect: Dialect, initial: Partial<ColumnDef> = {}): ColumnDef {
  const column: ColumnDef = { name: freeName(dialect, table.columns.map((c) => c.name), nameStyle(dialect).column), type: { pg: 'integer', mssql: 'int', mysql: 'int', sqlite: 'INTEGER', oracle: 'NUMBER(10)' }[dialect], nullable: true, ...initial };
  table.columns.push(column);
  return column;
}

/** Drops a column, and with it what was made from it: it is in a key or an index, or a foreign key starts at it, or a check says it. */
export function removeColumn(table: TableDef, dialect: Dialect, name: string): void {
  const same = (other: string): boolean => foldName(dialect, other) === foldName(dialect, name);
  table.columns = table.columns.filter((c) => !same(c.name));
  if (table.primaryKey?.columns.some((c) => same(c.name))) table.primaryKey = undefined;
  table.uniques = table.uniques.filter((k) => !k.columns.some((c) => same(c.name)));
  table.indexes = table.indexes.filter((i) => i.raw !== undefined || ![...i.columns.map((c) => c.name), ...i.include].some(same));
  const self = (k: ForeignKeyDef): boolean => k.refSchema === table.schema && k.refTable === table.name;
  table.foreignKeys = table.foreignKeys.filter((k) => !k.columns.some(same) && !(self(k) && k.refColumns.some(same)));
  table.checks = table.checks.filter((c) => !mentionsColumn(c.expr, name));
}

/** Renames a column, and what says it: a key, an index or a foreign key, the text of a check or of an index's filter. */
export function renameColumn(table: TableDef, dialect: Dialect, from: string, to: string): void {
  const column = table.columns.find((c) => c.name === from);
  if (!column || from === to) return;
  const same = (name: string): boolean => name === from;
  column.name = to;
  const move = (name: string): string => (same(name) ? to : name);
  for (const key of [table.primaryKey, ...table.uniques]) for (const c of key?.columns ?? []) c.name = move(c.name);
  for (const index of table.indexes) {
    for (const c of index.columns) c.name = move(c.name);
    index.include = index.include.map(move);
    if (index.where !== undefined) index.where = renameInExpression(index.where, from, to, dialect);
  }
  for (const key of table.foreignKeys) {
    key.columns = key.columns.map(move);
    if (key.refSchema === table.schema && key.refTable === table.name) key.refColumns = key.refColumns.map(move);
  }
  // (the server follows a rename in the checks it holds by itself; the form says it too, so that what is shown is what will be there)
  for (const check of table.checks) check.expr = renameInExpression(check.expr, from, to, dialect);
}

/** Puts a column in the primary key or takes it out. A key column is NOT NULL, and the key is made (or gone) as its columns are. */
export function setInPrimaryKey(table: TableDef, dialect: Dialect, name: string, inKey: boolean): void {
  const column = table.columns.find((c) => c.name === name);
  if (!column) return;
  if (inKey) {
    column.nullable = false;
    if (!table.primaryKey) table.primaryKey = { name: freeName(dialect, constraintNames(table), nameStyle(dialect).primaryKey(table.name)), columns: [], ...(dialect === 'mssql' ? { clustered: true } : {}) };
    if (!table.primaryKey.columns.some((c) => c.name === name)) table.primaryKey.columns.push({ name });
  } else if (table.primaryKey) {
    table.primaryKey.columns = table.primaryKey.columns.filter((c) => c.name !== name);
    if (table.primaryKey.columns.length === 0) table.primaryKey = undefined;
  }
}

export function addUnique(table: TableDef, dialect: Dialect, columns: readonly string[]): KeyDef {
  const key: KeyDef = { name: freeName(dialect, constraintNames(table), nameStyle(dialect).unique(table.name, joined(columns))), columns: columns.map((name) => ({ name })) };
  table.uniques.push(key);
  return key;
}

export function addCheck(table: TableDef, dialect: Dialect, expr = ''): CheckDef {
  const check: CheckDef = { name: freeName(dialect, constraintNames(table), nameStyle(dialect).check(table.name)), expr };
  table.checks.push(check);
  return check;
}

export function addForeignKey(table: TableDef, dialect: Dialect, columns: readonly string[], ref: { schema: string; table: string; columns: readonly string[] }): ForeignKeyDef {
  const key: ForeignKeyDef = {
    name: freeName(dialect, constraintNames(table), nameStyle(dialect).foreignKey(table.name, joined(columns))),
    columns: [...columns],
    refSchema: ref.schema,
    refTable: ref.table,
    refColumns: [...ref.columns],
    onDelete: 'no action',
    onUpdate: 'no action',
  };
  table.foreignKeys.push(key);
  return key;
}

export function addIndex(table: TableDef, dialect: Dialect, columns: readonly string[], unique = false): IndexDef {
  const index: IndexDef = {
    name: freeName(dialect, table.indexes.map((i) => i.name), nameStyle(dialect).index(table.name, joined(columns))),
    unique,
    columns: columns.map((name) => ({ name })),
    include: [],
  };
  table.indexes.push(index);
  return index;
}

/** Moves a column up or down. Only the columns that are not in the database yet can be put anywhere: the others cannot be reordered. */
export function moveColumn(table: TableDef, name: string, by: -1 | 1): void {
  const at = table.columns.findIndex((c) => c.name === name);
  const to = at + by;
  if (at < 0 || to < 0 || to >= table.columns.length || table.columns[at].origin !== undefined || table.columns[to].origin !== undefined) return;
  [table.columns[at], table.columns[to]] = [table.columns[to], table.columns[at]];
}

/** Renames a table that is not in the database yet: the names of its key, constraints and indexes were made from its name, and follow it. */
export function renameNewTable(table: TableDef, to: string): void {
  const from = table.name;
  table.name = to;
  if (from === '' || to === '' || from === to) return;
  const pattern = new RegExp(`^(PK_|UQ_|CK_|FK_|ix_)?${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=_|$)`);
  const follow = (name: string): string => name.replace(pattern, (_, prefix: string | undefined) => `${prefix ?? ''}${to}`);
  if (table.primaryKey) table.primaryKey.name = follow(table.primaryKey.name);
  for (const list of [table.uniques, table.checks, table.foreignKeys, table.indexes]) for (const item of list) item.name = follow(item.name);
}
