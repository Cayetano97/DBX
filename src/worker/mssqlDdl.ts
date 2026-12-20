import { tr } from '../shared/translate.ts';
// What SQL Server's catalog views say about a table, a view, a routine or a trigger, put into the shapes the scripts and the
// table designer use (src/ddl/model.ts).
import type { CheckDef, ColumnDef, DefinitionInfo, DefinitionKind, ForeignKeyDef, IndexDef, KeyColumn, KeyDef, RefAction, TableDef } from '../ddl/model.ts';
import { emptyTable, unwrapParens } from '../ddl/model.ts';
import type { TriggerInfo } from './protocol.ts';
import { mssqlTypeDisplay, quoteMssql } from './sql.ts';

/** Runs a batch with named text parameters and gives the rows back as text (null for NULL). */
export type MssqlRun = (sql: string, params: Record<string, string>) => Promise<(string | null)[][]>;

const RELATION = `
  SELECT t.is_memory_optimized, t.temporal_type, CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS nvarchar(128)), CAST(ep.value AS nvarchar(max))
  FROM sys.tables t
  LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = t.object_id AND ep.minor_id = 0 AND ep.name = N'MS_Description'
  WHERE t.object_id = OBJECT_ID(@rel)`;

const COLUMNS = `
  SELECT c.name, TYPE_NAME(c.user_type_id), TYPE_NAME(c.system_type_id), c.max_length, c.precision, c.scale, c.is_nullable, c.collation_name,
         c.is_identity, CAST(ic.seed_value AS nvarchar(40)), CAST(ic.increment_value AS nvarchar(40)),
         c.is_computed, cc.definition, cc.is_persisted, dc.name, dc.definition, dc.is_system_named,
         CAST(ep.value AS nvarchar(max)), ut.is_user_defined, SCHEMA_NAME(ut.schema_id)
  FROM sys.columns c
  JOIN sys.types ut ON ut.user_type_id = c.user_type_id
  LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
  LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
  LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
  LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = N'MS_Description'
  WHERE c.object_id = OBJECT_ID(@rel)
  ORDER BY c.column_id`;

const INDEXES = `
  SELECT i.index_id, i.name, i.type, i.type_desc, i.is_unique, i.is_primary_key, i.is_unique_constraint, i.filter_definition, kc.is_system_named
  FROM sys.indexes i
  LEFT JOIN sys.key_constraints kc ON kc.parent_object_id = i.object_id AND kc.unique_index_id = i.index_id
  WHERE i.object_id = OBJECT_ID(@rel) AND i.type > 0 AND i.is_hypothetical = 0
  ORDER BY i.index_id`;

const INDEX_COLUMNS = `
  SELECT ic.index_id, ic.is_descending_key, ic.is_included_column, c.name
  FROM sys.index_columns ic
  JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
  WHERE ic.object_id = OBJECT_ID(@rel)
  ORDER BY ic.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id`;

const CHECKS = `
  SELECT cc.name, cc.definition, cc.is_not_trusted, cc.is_system_named
  FROM sys.check_constraints cc WHERE cc.parent_object_id = OBJECT_ID(@rel) ORDER BY cc.name`;

const FOREIGN_KEYS = `
  SELECT fk.name, fk.is_system_named, fk.delete_referential_action, fk.update_referential_action, fk.is_not_trusted,
         SCHEMA_NAME(rt.schema_id), rt.name, pc.name, rc.name
  FROM sys.foreign_keys fk
  JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
  JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id
  JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
  JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
  WHERE fk.parent_object_id = OBJECT_ID(@rel)
  ORDER BY fk.name, fkc.constraint_column_id`;

// The triggers and the events they fire on in one query (a row for each event): one round trip.
const TRIGGERS = `
  SELECT tr.object_id, tr.name, t.name, tr.is_disabled, tr.is_instead_of_trigger, te.type_desc
  FROM sys.triggers tr
  JOIN sys.objects t ON t.object_id = tr.parent_id AND t.type IN ('U', 'V')
  JOIN sys.schemas s ON s.schema_id = t.schema_id
  LEFT JOIN sys.trigger_events te ON te.object_id = tr.object_id
  WHERE s.name = @schema AND tr.parent_class = 1 AND tr.is_ms_shipped = 0
  ORDER BY t.name, tr.name, te.type`;

const ACTIONS: RefAction[] = ['no action', 'cascade', 'set null', 'set default'];

const yes = (value: string | null): boolean => value === '1' || value === 'true';

/** The type as a column definition writes it. */
function ddlType(name: string, maxLength: number, precision: number, scale: number): string {
  if (name === 'timestamp') return 'rowversion';
  return mssqlTypeDisplay(name, maxLength, precision, scale);
}

export async function mssqlTableDefinition(run: MssqlRun, schema: string, object: string): Promise<TableDef> {
  const params = { rel: `${quoteMssql(schema)}.${quoteMssql(object)}` };
  const [relation, columns, indexes, indexColumns, checks, foreignKeys] = await Promise.all([
    run(RELATION, params),
    run(COLUMNS, params),
    run(INDEXES, params),
    run(INDEX_COLUMNS, params),
    run(CHECKS, params),
    run(FOREIGN_KEYS, params),
  ]);
  if (relation.length === 0) throw new Error(tr("Invalid object name '{0}.{1}'.", schema, object));
  const table = emptyTable(schema, object);
  const [memory, temporal, databaseCollation, comment] = relation[0];
  if (comment) table.comment = comment;
  if (yes(memory)) table.notes.push(tr('It is a memory-optimized table; that is not included.'));
  if (temporal !== null && temporal !== '0') table.notes.push(tr('It is a temporal (system-versioned) table; that is not included.'));

  for (const r of columns) {
    const [name, userType, systemType, maxLength, precision, scale, nullable, collation, identity, seed, increment, computed, expression, persisted, defaultName, defaultExpr, defaultSystem, columnComment, userDefined, typeSchema] = r as string[];
    const type = yes(userDefined) ? `${quoteMssql(typeSchema)}.${quoteMssql(userType)}` : ddlType(systemType ?? userType, Number(maxLength), Number(precision), Number(scale));
    const column: ColumnDef = { name, type, nullable: yes(nullable) };
    if (yes(computed)) column.generated = { expr: unwrapParens(expression), stored: yes(persisted) };
    if (yes(identity)) column.identity = { mode: 'by default', start: seed, increment };
    if (defaultExpr !== null) {
      column.default = defaultExpr;
      column.defaultName = defaultName;
      if (yes(defaultSystem)) column.defaultSystemNamed = true;
    }
    if (collation !== null && collation !== databaseCollation) column.collation = collation;
    if (columnComment) column.comment = columnComment;
    table.columns.push(column);
  }

  const keyColumns = new Map<string, KeyColumn[]>();
  const included = new Map<string, string[]>();
  for (const [id, descending, isIncluded, name] of indexColumns as string[][]) {
    if (yes(isIncluded)) (included.get(id) ?? included.set(id, []).get(id)!).push(name);
    else (keyColumns.get(id) ?? keyColumns.set(id, []).get(id)!).push({ name, ...(yes(descending) ? { desc: true } : {}) });
  }
  for (const r of indexes) {
    const [id, name, type, typeDescription, unique, primary, uniqueConstraint, filter, systemNamed] = r as string[];
    const columnsOf = keyColumns.get(id) ?? [];
    if (yes(primary) || yes(uniqueConstraint)) {
      const key: KeyDef = { name, columns: columnsOf, ...(yes(systemNamed) ? { systemNamed: true } : {}), ...(type === '1' ? { clustered: true } : {}) };
      if (yes(primary)) table.primaryKey = key;
      else table.uniques.push(key);
    } else if (type === '1' || type === '2') {
      const index: IndexDef = { name, unique: yes(unique), columns: columnsOf, include: included.get(id) ?? [] };
      if (type === '1') index.clustered = true;
      if (filter) index.where = unwrapParens(filter);
      table.indexes.push(index);
    } else table.notes.push(tr('Index {0} ({1}) is not included.', name, typeDescription.toLowerCase().replaceAll('_', ' ')));
  }

  for (const [name, expression, untrusted, systemNamed] of checks as string[][]) {
    const check: CheckDef = { name, expr: unwrapParens(expression) };
    if (yes(systemNamed)) check.systemNamed = true;
    if (yes(untrusted)) check.unchecked = true;
    table.checks.push(check);
  }

  const keys = new Map<string, ForeignKeyDef>();
  for (const [name, systemNamed, deleteAction, updateAction, untrusted, refSchema, refTable, column, refColumn] of foreignKeys as string[][]) {
    let key = keys.get(name);
    if (!key) {
      key = { name, columns: [], refSchema, refTable, refColumns: [], onDelete: ACTIONS[Number(deleteAction)] ?? 'no action', onUpdate: ACTIONS[Number(updateAction)] ?? 'no action' };
      if (yes(systemNamed)) key.systemNamed = true;
      if (yes(untrusted)) key.unchecked = true;
      keys.set(name, key);
    }
    key.columns.push(column);
    key.refColumns.push(refColumn);
  }
  table.foreignKeys.push(...keys.values());
  return table;
}

export async function mssqlDefinition(run: MssqlRun, schema: string, name: string, kind: DefinitionKind, id: string | undefined): Promise<DefinitionInfo> {
  if (kind === 'aggregate') return { text: null, note: tr('Aggregates cannot be scripted.') };
  // A trigger's name is looked up by its id: OBJECT_ID of a bare name would not find one in another schema.
  const rows =
    id !== undefined
      ? await run('SELECT m.definition FROM sys.sql_modules m WHERE m.object_id = CAST(@id AS int)', { id })
      : await run('SELECT m.definition FROM sys.sql_modules m WHERE m.object_id = OBJECT_ID(@rel)', { rel: `${quoteMssql(schema)}.${quoteMssql(name)}` });
  if (rows.length === 0) throw new Error(tr('There is no {0} named {1}.{2}', kind, schema, name));
  const text = rows[0][0];
  return text === null ? { text: null, note: tr('The definition is encrypted.') } : { text };
}

export async function mssqlTriggers(run: MssqlRun, schema: string): Promise<TriggerInfo[]> {
  const triggers = new Map<string, TriggerInfo & { events: string[] }>();
  for (const [id, name, table, disabled, instead, event] of (await run(TRIGGERS, { schema })) as string[][]) {
    const trigger = triggers.get(id) ?? triggers.set(id, { id, name, table, enabled: !yes(disabled), summary: yes(instead) ? 'INSTEAD OF' : 'AFTER', events: [] }).get(id)!;
    if (event) trigger.events.push(event);
  }
  return [...triggers.values()].map(({ events, ...trigger }) => ({ ...trigger, summary: `${trigger.summary} ${events.join(' OR ')}` }));
}
