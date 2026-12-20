import { tr } from '../shared/translate.ts';
// What MySQL's and MariaDB's catalogs say about a table, a view, a routine or a trigger, put into the shapes the scripts and the
// table designer use (src/ddl/model.ts). Both servers keep it in information_schema (with small differences, which `Flavor` tells
// apart); a view, a routine and a trigger are scripted by the server itself (`SHOW CREATE ...`).
import type { CheckDef, ColumnDef, DefinitionInfo, DefinitionKind, ForeignKeyDef, IndexDef, KeyColumn, KeyDef, RefAction, TableDef } from '../ddl/model.ts';
import { emptyTable, unwrapParens } from '../ddl/model.ts';
import type { FunctionInfo, TriggerInfo } from './protocol.ts';
import { hasChecks, hasFunctionalIndexes, hasIndexVisibility, type Flavor } from './mysqlSql.ts';
import { quoteMysql } from './sql.ts';

/** Runs a statement with `?` parameters and gives the rows back as text (null for NULL). */
export type MysqlRun = (sql: string, params?: string[]) => Promise<(string | null)[][]>;

const yes = (value: string | null): boolean => value === 'YES' || value === '1' || value === 'true';

// ---- defaults ---------------------------------------------------------------------------------------------------------------

/** What a column says about its default, as information_schema gives it. */
export interface DefaultSource {
  typeName: string;
  nullable: boolean;
  /** `COLUMN_DEFAULT`: MySQL gives the value (no quotes) or, with DEFAULT_GENERATED, an expression; MariaDB gives SQL text (`'x'`, `NULL`, `current_timestamp()`). */
  value: string | null;
  extra: string;
}

const TIMESTAMP_FUNCTION = /^(current_timestamp|now|localtime|localtimestamp)(\(\d*\))?$/i;
const NUMERIC_TYPES = new Set(['tinyint', 'smallint', 'mediumint', 'int', 'bigint', 'decimal', 'float', 'double', 'year', 'bit']);

/**
 * The default as a column definition writes it (what follows DEFAULT), or undefined when there is none. An ON UPDATE clause goes
 * with it: the model has nowhere else to keep it.
 */
export function mysqlDefault(flavor: Flavor, source: DefaultSource): string | undefined {
  if (/\b(STORED|VIRTUAL) GENERATED\b/.test(source.extra)) return undefined; // a generated column has an expression, not a default
  const { value } = source;
  if (value === null || (flavor.mariadb && value === 'NULL')) return undefined;
  let text: string;
  if (flavor.mariadb) text = value;
  else if (source.extra.includes('DEFAULT_GENERATED')) text = TIMESTAMP_FUNCTION.test(value) ? value : `(${value})`;
  else if (NUMERIC_TYPES.has(source.typeName)) text = value;
  else text = `'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;
  const onUpdate = /on update (\S+)/i.exec(source.extra);
  return onUpdate ? `${text} ON UPDATE ${onUpdate[1]}` : text;
}

// ---- tables -----------------------------------------------------------------------------------------------------------------

const ACTIONS: Record<string, RefAction> = { 'NO ACTION': 'no action', RESTRICT: 'restrict', CASCADE: 'cascade', 'SET NULL': 'set null', 'SET DEFAULT': 'set default' };

const RELATION = `
  SELECT t.engine, t.table_collation, t.create_options, t.table_comment, t.table_type, s.default_collation_name
  FROM information_schema.tables t
  JOIN information_schema.schemata s ON s.schema_name = t.table_schema
  WHERE t.table_schema = ? AND t.table_name = ?`;

const COLUMNS = `
  SELECT column_name, data_type, column_type, is_nullable, column_default, extra, generation_expression, collation_name, column_comment
  FROM information_schema.columns
  WHERE table_schema = ? AND table_name = ?
  ORDER BY ordinal_position`;

const PARTITIONS = `
  SELECT partition_method, partition_expression, COUNT(*)
  FROM information_schema.partitions
  WHERE table_schema = ? AND table_name = ? AND partition_name IS NOT NULL
  GROUP BY partition_method, partition_expression`;

const FOREIGN_KEYS = `
  SELECT kcu.constraint_name, kcu.column_name, kcu.referenced_table_schema, kcu.referenced_table_name, kcu.referenced_column_name, rc.update_rule, rc.delete_rule
  FROM information_schema.key_column_usage kcu
  JOIN information_schema.referential_constraints rc
    ON rc.constraint_schema = kcu.constraint_schema AND rc.constraint_name = kcu.constraint_name AND rc.table_name = kcu.table_name
  WHERE kcu.table_schema = ? AND kcu.table_name = ? AND kcu.referenced_table_name IS NOT NULL
  ORDER BY kcu.constraint_name, kcu.ordinal_position`;

/** One row per column of each index; the expression (a functional key part) and the visibility only exist in MySQL 8. */
const indexesSql = (flavor: Flavor): string => `
  SELECT index_name, non_unique, column_name, collation, sub_part, index_type,
         ${hasFunctionalIndexes(flavor) ? 'expression' : 'NULL'}, ${hasIndexVisibility(flavor) ? 'is_visible' : "'YES'"}
  FROM information_schema.statistics
  WHERE table_schema = ? AND table_name = ?
  ORDER BY index_name, seq_in_index`;

/** MariaDB names a check constraint's rows by table too (two tables may have a check of the same name); MySQL has no column for it, and says whether it is enforced. */
const checksSql = (flavor: Flavor): string => `
  SELECT cc.constraint_name, cc.check_clause, ${flavor.mariadb ? "'YES'" : 'tc.enforced'}
  FROM information_schema.table_constraints tc
  JOIN information_schema.check_constraints cc ON cc.constraint_schema = tc.constraint_schema AND cc.constraint_name = tc.constraint_name${flavor.mariadb ? ' AND cc.table_name = tc.table_name' : ''}
  WHERE tc.table_schema = ? AND tc.table_name = ? AND tc.constraint_type = 'CHECK'
  ORDER BY cc.constraint_name`;

interface IndexPart {
  column: string | null;
  desc: boolean;
  prefix: boolean;
  expression: boolean;
}

interface IndexRows {
  unique: boolean;
  type: string;
  visible: boolean;
  parts: IndexPart[];
}

/** An auto-made name: MySQL calls a unique key after its first column (`name`, `name_2`). */
const autoUniqueName = (name: string, first: string): boolean => name === first || new RegExp(`^${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_\\d+$`).test(name);

export async function mysqlTableDefinition(run: MysqlRun, flavor: Flavor, schema: string, object: string): Promise<TableDef> {
  const args = [schema, object];
  const [relation, columns, indexRows, foreignKeys, partitions, checks] = await Promise.all([
    run(RELATION, args),
    run(COLUMNS, args),
    run(indexesSql(flavor), args),
    run(FOREIGN_KEYS, args),
    run(PARTITIONS, args),
    hasChecks(flavor) ? run(checksSql(flavor), args) : Promise.resolve([]),
  ]);
  if (relation.length === 0) throw new Error(tr("Table '{0}.{1}' doesn't exist", schema, object));
  const table = emptyTable(schema, object);
  const [engine, tableCollation, createOptions, comment, tableType, databaseCollation] = relation[0];
  if (tableType !== 'VIEW' && comment) table.comment = comment;
  if (engine && engine !== 'InnoDB') table.notes.push(tr('The storage engine is {0}; that is not included.', engine));
  if (tableCollation && tableCollation !== databaseCollation) table.notes.push(tr("The table's collation is {0}; that is not included.", tableCollation));
  if (createOptions) table.notes.push(tr('Table options ({0}) are not included.', createOptions));
  for (const [method, expression, count] of partitions) table.notes.push(tr('It is partitioned by {0} ({1}) into {2} partitions; that is not included.', method, expression, count));

  for (const [name, typeName, type, nullable, defaultValue, extra, generation, collation, columnComment] of columns as string[][]) {
    const column: ColumnDef = { name, type, nullable: yes(nullable) };
    const generated = /\b(STORED|VIRTUAL) GENERATED\b/.exec(extra);
    if (generated && generation) column.generated = { expr: unwrapParens(generation), stored: generated[1] === 'STORED' };
    if (/\bauto_increment\b/i.test(extra)) column.identity = { mode: 'by default', start: '1', increment: '1' };
    const text = mysqlDefault(flavor, { typeName, nullable: column.nullable, value: defaultValue, extra });
    if (text !== undefined) column.default = text;
    else if (/on update/i.test(extra)) table.notes.push(tr('Column {0} has an ON UPDATE clause without a default; that is not included.', name));
    if (collation !== null && collation !== tableCollation) column.collation = collation;
    if (columnComment) column.comment = columnComment;
    if (/\bINVISIBLE\b/i.test(extra)) table.notes.push(tr('Column {0} is invisible; that is not included.', name));
    table.columns.push(column);
  }

  // the indexes, a row for each of their columns, in order
  const indexes = new Map<string, IndexRows>();
  for (const [name, nonUnique, column, collation, prefix, type, expression, visible] of indexRows as string[][]) {
    const index = indexes.get(name) ?? indexes.set(name, { unique: nonUnique === '0', type, visible: yes(visible), parts: [] }).get(name)!;
    index.parts.push({ column, desc: collation === 'D', prefix: prefix !== null, expression: expression !== null });
  }
  for (const [name, index] of indexes) {
    const plain = index.parts.every((p) => p.column !== null && !p.prefix && !p.expression);
    const columnsOf: KeyColumn[] = index.parts.map((p) => ({ name: p.column ?? '', ...(p.desc ? { desc: true } : {}) }));
    if (!plain || (index.type !== 'BTREE' && index.type !== 'HASH') || !index.visible) {
      const why = !plain ? tr('with prefixes or expressions') : !index.visible ? tr('invisible') : index.type.toLowerCase();
      table.notes.push(tr('Index {0} ({1}) is not included.', name, why));
      continue;
    }
    if (name === 'PRIMARY') table.primaryKey = { name, columns: columnsOf, systemNamed: true };
    else if (index.unique) {
      const key: KeyDef = { name, columns: columnsOf };
      if (autoUniqueName(name, columnsOf[0].name)) key.systemNamed = true;
      table.uniques.push(key);
    } else {
      const entry: IndexDef = { name, unique: false, columns: columnsOf, include: [] };
      if (index.type === 'HASH') entry.method = 'hash';
      table.indexes.push(entry);
    }
  }

  for (const [name, clause, enforced] of checks as string[][]) {
    const check: CheckDef = { name, expr: unwrapParens(clause) };
    // names the server makes up: MySQL `table_chk_1`; MariaDB the column's name (a check on one column) or `CONSTRAINT_1`
    if (name.startsWith(`${object}_chk_`) || /^CONSTRAINT_\d+$/.test(name) || table.columns.some((c) => c.name === name)) check.systemNamed = true;
    if (!yes(enforced)) check.unchecked = true;
    table.checks.push(check);
  }

  const keys = new Map<string, ForeignKeyDef>();
  for (const [name, column, refSchema, refTable, refColumn, updateRule, deleteRule] of foreignKeys as string[][]) {
    let key = keys.get(name);
    if (!key) {
      key = { name, columns: [], refSchema, refTable, refColumns: [], onDelete: ACTIONS[deleteRule] ?? 'no action', onUpdate: ACTIONS[updateRule] ?? 'no action' };
      if (/_ibfk_\d+$/.test(name)) key.systemNamed = true;
      keys.set(name, key);
    }
    key.columns.push(column);
    key.refColumns.push(refColumn);
  }
  table.foreignKeys.push(...keys.values());
  return table;
}

// ---- views, routines, triggers ----------------------------------------------------------------------------------------------

/** The text is the third column of SHOW CREATE for routines and triggers, the second for views. */
const CREATE_TEXT: Partial<Record<DefinitionKind, { statement: string; column: number }>> = {
  view: { statement: 'VIEW', column: 1 },
  function: { statement: 'FUNCTION', column: 2 },
  procedure: { statement: 'PROCEDURE', column: 2 },
  trigger: { statement: 'TRIGGER', column: 2 },
};

export async function mysqlDefinition(run: MysqlRun, schema: string, name: string, kind: DefinitionKind): Promise<DefinitionInfo> {
  const create = CREATE_TEXT[kind];
  if (!create) return { text: null, note: kind === 'aggregate' ? tr('Aggregates cannot be scripted.') : tr('MySQL has no {0}.', kind) };
  const rows = await run(`SHOW CREATE ${create.statement} ${quoteMysql(schema)}.${quoteMysql(name)}`);
  if (rows.length === 0) throw new Error(tr('There is no {0} named {1}.{2}', kind, schema, name));
  // a user who may not read the routine's text is given the row with the text empty
  const text = rows[0][create.column];
  return text === null || text === '' ? { text: null, note: tr('The server does not show the definition to this user.') } : { text };
}

const TRIGGERS = `
  SELECT trigger_name, event_object_table, action_timing, event_manipulation
  FROM information_schema.triggers
  WHERE trigger_schema = ?
  ORDER BY event_object_table, trigger_name`;

export async function mysqlTriggers(run: MysqlRun, schema: string): Promise<TriggerInfo[]> {
  // the id is the name: a trigger's name is unique in its database, and SHOW CREATE TRIGGER asks for it
  return (await run(TRIGGERS, [schema])).map(([name, table, timing, event]) => ({ id: name!, name: name!, table: table!, enabled: true, summary: `${timing} ${event}` }));
}

// A row for each parameter of each routine, one with NULLs for a routine that has none (the result of a function is parameter 0): one round trip.
const ROUTINES = `
  SELECT r.routine_name, r.routine_type, r.dtd_identifier, p.ordinal_position, p.parameter_mode, p.parameter_name, p.dtd_identifier
  FROM information_schema.routines r
  LEFT JOIN information_schema.parameters p
    ON p.specific_schema = r.routine_schema AND p.specific_name = r.specific_name AND p.routine_type = r.routine_type
  WHERE r.routine_schema = ?
  ORDER BY r.routine_name, r.routine_type, p.ordinal_position`;

export async function mysqlFunctions(run: MysqlRun, schema: string): Promise<FunctionInfo[]> {
  const routines = new Map<string, FunctionInfo>();
  for (const [name, type, returns, position, mode, parameter, parameterType] of await run(ROUTINES, [schema])) {
    const id = `${type}:${name}`;
    const routine = routines.get(id) ?? routines.set(id, { name: name!, kind: type === 'PROCEDURE' ? 'procedure' : 'function', args: '', returns: type === 'PROCEDURE' ? '' : (returns ?? ''), id }).get(id)!;
    if (position === null || Number(position) === 0) continue;
    // a procedure's parameters say how they are passed; a function's are all IN
    const entry = `${type === 'PROCEDURE' && mode ? `${mode} ` : ''}${parameter} ${parameterType}`;
    routine.args = routine.args === '' ? entry : `${routine.args}, ${entry}`;
  }
  return [...routines.values()];
}
