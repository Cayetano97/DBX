import { tr } from '../shared/translate.ts';
// What Oracle's catalog says about a table, a view, a routine or a trigger, put into the shapes the scripts and the table designer use
// (src/ddl/model.ts). Only the ALL_* views are read (what the connected user may see), never DBA_*.
import type { CheckDef, ColumnDef, DefinitionInfo, DefinitionKind, ForeignKeyDef, IdentityDef, IndexDef, KeyColumn, KeyDef, RefAction, TableDef } from '../ddl/model.ts';
import { emptyTable } from '../ddl/model.ts';
import { oracleTypeDisplay } from './oracleSql.ts';
import type { TriggerInfo } from './protocol.ts';
import { quoteOracle as quote } from './sql.ts';

/** Runs a statement with named binds (`:o`) and gives the rows back as text (null for NULL). */
export type OracleRun = (sql: string, binds?: Record<string, string>) => Promise<(string | null)[][]>;

const yes = (value: string | null): boolean => value === 'Y' || value === 'YES' || value === 'TRUE';

/** `"QTY" IS NOT NULL`: how Oracle keeps a NOT NULL, as a check constraint nobody wrote. */
const NOT_NULL = /^\s*"[^"]+"\s+IS\s+NOT\s+NULL\s*$/i;

const DELETE_RULES: Record<string, RefAction> = { 'NO ACTION': 'no action', CASCADE: 'cascade', 'SET NULL': 'set null' };

const COLUMNS = `
  SELECT column_name, data_type, data_type_owner, data_length, char_length, char_used, data_precision, data_scale, nullable, data_default,
         virtual_column, identity_column, default_on_null, hidden_column
  FROM all_tab_cols
  WHERE owner = :o AND table_name = :t
  ORDER BY internal_column_id`;

const IDENTITY = `
  SELECT column_name, generation_type, identity_options
  FROM all_tab_identity_cols
  WHERE owner = :o AND table_name = :t`;

const CONSTRAINTS = `
  SELECT constraint_name, constraint_type, search_condition, r_owner, r_constraint_name, delete_rule, status, validated, deferrable, deferred, generated, index_name
  FROM all_constraints
  WHERE owner = :o AND table_name = :t AND constraint_type IN ('P', 'U', 'C', 'R')
  ORDER BY constraint_name`;

const CONSTRAINT_COLUMNS = `
  SELECT constraint_name, column_name, position
  FROM all_cons_columns
  WHERE owner = :o AND table_name = :t
  ORDER BY constraint_name, position`;

/** The table and the columns that each foreign key of the table points at. */
const REFERENCED = `
  SELECT c.constraint_name, r.owner, r.table_name, rc.column_name, rc.position
  FROM all_constraints c
  JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
  JOIN all_cons_columns rc ON rc.owner = r.owner AND rc.constraint_name = r.constraint_name
  WHERE c.owner = :o AND c.table_name = :t AND c.constraint_type = 'R'
  ORDER BY c.constraint_name, rc.position`;

const INDEXES = `
  SELECT index_name, uniqueness, index_type, status, partitioned, visibility
  FROM all_indexes
  WHERE table_owner = :o AND table_name = :t
  ORDER BY index_name`;

const INDEX_COLUMNS = `
  SELECT index_name, column_name, column_position, descend
  FROM all_ind_columns
  WHERE table_owner = :o AND table_name = :t
  ORDER BY index_name, column_position`;

const INDEX_EXPRESSIONS = `
  SELECT index_name, column_expression, column_position
  FROM all_ind_expressions
  WHERE table_owner = :o AND table_name = :t
  ORDER BY index_name, column_position`;

const TABLE_INFO = `
  SELECT temporary, partitioned, iot_type, duration, 'T'
  FROM all_tables WHERE owner = :o AND table_name = :t`;

const COMMENT_TABLE = 'SELECT comments FROM all_tab_comments WHERE owner = :o AND table_name = :t';
const COMMENT_COLUMNS = 'SELECT column_name, comments FROM all_col_comments WHERE owner = :o AND table_name = :t AND comments IS NOT NULL';

/** `START WITH: 1, INCREMENT BY: 1, MAX_VALUE: 9999999999999999999999999999, MIN_VALUE: 1, CYCLE_FLAG: N, CACHE_SIZE: 20, ORDER_FLAG: N` */
function identityOf(mode: string | null, options: string | null): IdentityDef {
  const read = (name: string): string | undefined => new RegExp(`${name}:\\s*(-?\\d+)`).exec(options ?? '')?.[1];
  return { mode: mode === 'ALWAYS' ? 'always' : 'by default', start: read('START WITH') ?? '1', increment: read('INCREMENT BY') ?? '1' };
}

/** The numbers an identity has when nothing is said about them: a sequence that is not what the defaults make is the person's. */
export async function oracleTableDefinition(run: OracleRun, schema: string, object: string): Promise<TableDef> {
  const binds = { o: schema, t: object };
  const [columns, identities, constraints, constraintColumns, referenced, indexes, indexColumns, indexExpressions, info, tableComment, columnComments] = await Promise.all([
    run(COLUMNS, binds),
    run(IDENTITY, binds).catch(() => [] as (string | null)[][]),
    run(CONSTRAINTS, binds),
    run(CONSTRAINT_COLUMNS, binds),
    run(REFERENCED, binds),
    run(INDEXES, binds),
    run(INDEX_COLUMNS, binds),
    run(INDEX_EXPRESSIONS, binds),
    run(TABLE_INFO, binds),
    run(COMMENT_TABLE, binds),
    run(COMMENT_COLUMNS, binds),
  ]);
  if (columns.length === 0) throw new Error(tr('Table or view {0}.{1} does not exist.', quote(schema), quote(object)));
  const table = emptyTable(schema, object);
  const identityByColumn = new Map(identities.map((r) => [r[0]!, identityOf(r[1], r[2])]));
  const comments = new Map(columnComments.map((r) => [r[0]!, r[1] ?? '']));

  for (const r of columns) {
    // [name, type, owner, length, charLength, charUsed, precision, scale, nullable, default, virtual, identity, defaultOnNull, hidden]
    if (yes(r[13])) continue;
    const type = oracleTypeDisplay({
      dataType: r[1]!,
      typeOwner: r[2],
      dataLength: Number(r[3] ?? 0),
      charLength: Number(r[4] ?? 0),
      charUsed: r[5],
      precision: r[6] === null ? null : Number(r[6]),
      scale: r[7] === null ? null : Number(r[7]),
    });
    const column: ColumnDef = { name: r[0]!, type, nullable: yes(r[8]) };
    const expression = r[9]?.trim();
    if (yes(r[10])) column.generated = { expr: expression ?? '', stored: false };
    else if (yes(r[11])) column.identity = identityByColumn.get(r[0]!) ?? { mode: 'by default', start: '1', increment: '1' };
    else if (expression) column.default = expression;
    const comment = comments.get(r[0]!);
    if (comment) column.comment = comment;
    table.columns.push(column);
  }

  const columnsOf = new Map<string, string[]>();
  for (const r of constraintColumns) columnsOf.set(r[0]!, [...(columnsOf.get(r[0]!) ?? []), r[1]!]);
  const targets = new Map<string, { schema: string; table: string; columns: string[] }>();
  for (const r of referenced) {
    const target = targets.get(r[0]!) ?? { schema: r[1]!, table: r[2]!, columns: [] };
    target.columns.push(r[3]!);
    targets.set(r[0]!, target);
  }

  const constraintIndexes = new Set<string>();
  for (const r of constraints) {
    const name = r[0]!;
    const kind = r[1];
    const generated = r[10] === 'GENERATED NAME';
    const keyColumns: KeyColumn[] = (columnsOf.get(name) ?? []).map((c) => ({ name: c }));
    if (r[11]) constraintIndexes.add(r[11]);
    if (kind === 'P') table.primaryKey = { name, columns: keyColumns, systemNamed: generated || undefined };
    else if (kind === 'U') table.uniques.push({ name, columns: keyColumns, systemNamed: generated || undefined } satisfies KeyDef);
    else if (kind === 'C') {
      const expr = (r[2] ?? '').trim();
      if (NOT_NULL.test(expr)) continue;
      const check: CheckDef = { name, expr, systemNamed: generated || undefined };
      // a constraint that is on but whose rows were not tested
      if (r[6] === 'DISABLED' || r[7] === 'NOT VALIDATED') check.unchecked = true;
      table.checks.push(check);
    } else if (kind === 'R') {
      const target = targets.get(name);
      if (!target) continue;
      const key: ForeignKeyDef = {
        name,
        systemNamed: generated || undefined,
        columns: columnsOf.get(name) ?? [],
        refSchema: target.schema,
        refTable: target.table,
        refColumns: target.columns,
        onDelete: DELETE_RULES[r[5] ?? 'NO ACTION'] ?? 'no action',
        onUpdate: 'no action',
      };
      if (r[8] === 'DEFERRABLE') key.deferrable = r[9] === 'DEFERRED' ? 'deferred' : 'immediate';
      if (r[6] === 'DISABLED' || r[7] === 'NOT VALIDATED') key.unchecked = true;
      table.foreignKeys.push(key);
    }
  }
  for (const key of [table.primaryKey, ...table.uniques]) if (key?.systemNamed) delete key.systemNamed;
  for (const item of [...table.checks, ...table.foreignKeys]) if (item.systemNamed === undefined) delete item.systemNamed;

  // indexes: the ones that make a key come with the key; a column called SYS_NC... stands for an expression
  const expressions = new Map<string, string[]>();
  for (const r of indexExpressions) expressions.set(`${r[0]}\u0001${r[2]}`, [...(expressions.get(`${r[0]}\u0001${r[2]}`) ?? []), (r[1] ?? '').trim()]);
  const byIndex = new Map<string, { column: string; position: string; descend: string }[]>();
  for (const r of indexColumns) byIndex.set(r[0]!, [...(byIndex.get(r[0]!) ?? []), { column: r[1]!, position: r[2]!, descend: r[3]! }]);
  for (const r of indexes) {
    const name = r[0]!;
    if (constraintIndexes.has(name) || r[2] === 'LOB') continue;
    // a column kept in descending order is stored as an expression that says only the column: that is a plain column
    const cols = (byIndex.get(name) ?? []).map((c) => {
      const expr = expressions.get(`${name}\u0001${c.position}`)?.[0];
      const plain = expr === undefined ? undefined : /^"([^"]+)"$/.exec(expr)?.[1];
      return { ...c, column: plain ?? c.column, expr: plain === undefined ? expr : undefined };
    });
    const unique = r[1] === 'UNIQUE';
    const functional = cols.some((c) => c.expr !== undefined);
    // (an index with a descending column is a FUNCTION-BASED NORMAL one in the catalog, though it says only columns)
    const ordinary = r[2] === 'NORMAL' || r[2] === 'FUNCTION-BASED NORMAL';
    const bitmap = r[2] === 'BITMAP';
    if (functional || (!ordinary && !bitmap)) {
      const list = cols.map((c) => `${c.expr ?? quote(c.column)}${c.descend === 'DESC' && c.expr === undefined ? ' DESC' : ''}`).join(', ');
      const raw = `CREATE ${bitmap ? 'BITMAP ' : unique ? 'UNIQUE ' : ''}INDEX ${quote(schema)}.${quote(name)} ON ${quote(schema)}.${quote(object)} (${list})`;
      table.indexes.push({ name, unique, columns: [], include: [], raw });
      if (!ordinary && !functional && !bitmap) table.notes.push(tr('The index {0} is of type {1}.', name, r[2]));
      continue;
    }
    const index: IndexDef = { name, unique, columns: cols.map((c) => ({ name: c.column, ...(c.descend === 'DESC' ? { desc: true } : {}) })), include: [] };
    if (bitmap) index.method = 'bitmap';
    table.indexes.push(index);
  }

  const tableInfo = info[0];
  if (tableInfo) {
    if (tableInfo[1] === 'YES') table.notes.push(tr('The table is partitioned.'));
    if (tableInfo[0] === 'Y') table.notes.push(tr('The table is temporary ({0}).', tableInfo[3] === 'SYS$SESSION' ? tr('rows last for the session') : tr('rows last for the transaction')));
    if (tableInfo[2]) table.notes.push(tr('The table is index-organized.'));
  }
  if (tableComment[0]?.[0]) table.comment = tableComment[0][0];
  return table;
}

// ---- triggers -----------------------------------------------------------------------------------------------------------------

const TRIGGERS = `
  SELECT trigger_name, table_name, trigger_type, triggering_event, status
  FROM all_triggers
  WHERE owner = :o AND base_object_type = 'TABLE'
  ORDER BY trigger_name`;

export async function oracleTriggers(run: OracleRun, schema: string): Promise<TriggerInfo[]> {
  const rows = await run(TRIGGERS, { o: schema });
  return rows.map((r) => ({
    name: r[0]!,
    table: r[1]!,
    id: r[0]!,
    // `BEFORE EACH ROW`, `AFTER STATEMENT`, `COMPOUND`: the event comes after it (`INSERT OR UPDATE`)
    summary: `${r[2]!.replace(/\s+/g, ' ')} ${(r[3] ?? '').replace(/\s+/g, ' ')}`.trim(),
    enabled: r[4] === 'ENABLED',
  }));
}

// ---- definitions --------------------------------------------------------------------------------------------------------------

const SOURCE = `
  SELECT text FROM all_source
  WHERE owner = :o AND name = :n AND type = :k
  ORDER BY line`;

const SOURCE_TYPES: Partial<Record<DefinitionKind, string>> = { function: 'FUNCTION', procedure: 'PROCEDURE' };

/** The text of a view, routine or trigger as a CREATE OR REPLACE statement (ALL_SOURCE keeps the text from the keyword on). */
export async function oracleDefinition(run: OracleRun, schema: string, name: string, kind: DefinitionKind): Promise<DefinitionInfo> {
  if (kind === 'view') {
    const rows = await run('SELECT text FROM all_views WHERE owner = :o AND view_name = :n', { o: schema, n: name });
    if (!rows[0]) return { text: null, note: tr('The view {0}.{1} is not there.', schema, name) };
    return { text: `CREATE OR REPLACE VIEW ${quote(schema)}.${quote(name)} AS\n${(rows[0][0] ?? '').trim()}` };
  }
  if (kind === 'matview') {
    const rows = await run('SELECT query FROM all_mviews WHERE owner = :o AND mview_name = :n', { o: schema, n: name });
    if (!rows[0]) return { text: null, note: tr('The materialized view {0}.{1} is not there.', schema, name) };
    return { text: `CREATE MATERIALIZED VIEW ${quote(schema)}.${quote(name)} AS\n${(rows[0][0] ?? '').trim()}` };
  }
  if (kind === 'trigger') {
    const rows = await run('SELECT description, when_clause, trigger_body FROM all_triggers WHERE owner = :o AND trigger_name = :n', { o: schema, n: name });
    if (!rows[0]) return { text: null, note: tr('The trigger {0}.{1} is not there.', schema, name) };
    const [description, when, body] = rows[0];
    return { text: `CREATE OR REPLACE TRIGGER ${(description ?? '').trim()}\n${when ? `WHEN (${when.trim()})\n` : ''}${(body ?? '').trim()}` };
  }
  const type = SOURCE_TYPES[kind];
  if (!type) return { text: null, note: tr('Oracle has no {0} to show here.', kind) };
  const rows = await run(SOURCE, { o: schema, n: name, k: type });
  if (rows.length === 0) return { text: null, note: tr('The source of {0}.{1} is not visible (it may be wrapped, or not granted to this user).', schema, name) };
  const source = rows.map((r) => r[0] ?? '').join('').trim();
  if (/^\w+\s+(\S+\s+)?wrapped\b/i.test(source)) return { text: null, note: tr('{0}.{1} is wrapped: its source is not readable.', schema, name) };
  return { text: `CREATE OR REPLACE ${source}` };
}
