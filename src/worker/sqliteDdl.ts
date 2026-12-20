import { tr } from '../shared/translate.ts';
// What SQLite's catalog says about a table, a view or a trigger, put into the shapes the tree, IntelliSense and the table designer use
// (src/ddl/model.ts). The PRAGMAs give columns, keys, indexes and foreign keys; what they leave out (the names of constraints, CHECKs,
// collations, generated expressions, the WHERE of a partial index) is read from the text of the CREATE statements (sqliteParse.ts).
import type { ColumnDef, DefinitionInfo, DefinitionKind, ForeignKeyDef, IndexDef, KeyDef, RefAction, TableDef } from '../ddl/model.ts';
import { emptyTable } from '../ddl/model.ts';
import type { ColumnInfo, ForeignKeyInfo, ObjectInfo, ObjectKind, TriggerInfo } from './protocol.ts';
import { parseCreateIndex, parseCreateTable, triggerSummary, type ParsedTable } from './sqliteParse.ts';
import type { Param } from './sqliteProtocol.ts';
import { isGenerated, isRowidAlias, parseXInfo, sqliteKind, sqliteTypeDisplay, type XInfoRow } from './sqliteSql.ts';

/** Runs a statement and gives the rows back as text (null for NULL); the handle's own queue orders the calls. */
export type SqliteRun = (sql: string, params?: Param[]) => Promise<(string | null)[][]>;

/** The databases of a connection: the file, and the one for temporary tables. Others are attached per connection, and a connection uses several. */
const SCHEMAS = ['main', 'temp'];

/** `"main".sqlite_schema` for a schema that exists, undefined for one that does not (a name cannot be a parameter, so it is only ever one of these). */
const catalog = (schema: string): string | undefined => (SCHEMAS.includes(schema) ? `"${schema}".sqlite_schema` : undefined);

export interface TableInfo {
  /** `table`, `view` or `virtual`. */
  type: string;
  withoutRowid: boolean;
  strict: boolean;
  columns: XInfoRow[];
}

/** The table or view, or undefined when there is none of that name. Hidden columns of a virtual table are not columns of anything the viewer can read. */
export async function sqliteTableInfo(run: SqliteRun, schema: string, name: string): Promise<TableInfo | undefined> {
  if (!SCHEMAS.includes(schema)) return undefined;
  const found = await run('SELECT type, wr, strict FROM pragma_table_list WHERE schema = ?1 AND name = ?2 COLLATE NOCASE', [schema, name]);
  const [type, wr, strict] = found[0] ?? [];
  if (type === undefined || type === 'shadow') return undefined;
  const columns = await run('SELECT cid, name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?1, ?2) ORDER BY cid', [name, schema]);
  return { type: type as string, withoutRowid: wr === '1', strict: strict === '1', columns: columns.map(parseXInfo).filter((c) => c.hidden !== 1) };
}

/** The public description of a column. */
export function sqliteColumnInfo(column: XInfoRow, all: readonly XInfoRow[], withoutRowid: boolean, isKey: boolean): ColumnInfo {
  // a PRIMARY KEY of a WITHOUT ROWID table (and an INTEGER PRIMARY KEY, which is the rowid) cannot be NULL whatever the column says
  const implied = column.pk > 0 && (withoutRowid || isRowidAlias(column, all, withoutRowid));
  return { name: column.name, type: sqliteTypeDisplay(column.type), nullable: !column.notnull && !implied, isKey, kind: sqliteKind(column.type) };
}

// ---- the tree -----------------------------------------------------------------------------------------------------------------

/** The rows ANALYZE counted in each table (lower-cased names), when it has run: the tables it has not seen are not in it. */
async function analyzedRows(run: SqliteRun, schema: string): Promise<Map<string, number>> {
  const analyzed = new Map<string, number>();
  const ref = catalog(schema);
  if (!ref || (await run(`SELECT 1 FROM ${ref} WHERE type = 'table' AND name = 'sqlite_stat1'`)).length === 0) return analyzed;
  // one row per index (and one for a table without any): the first number of each is how many rows the table had
  for (const [table, stat] of await run(`SELECT tbl, stat FROM "${schema}".sqlite_stat1`)) {
    const rows = Number(String(stat).split(' ')[0]);
    const name = table!.toLowerCase();
    if (Number.isFinite(rows)) analyzed.set(name, Math.max(analyzed.get(name) ?? 0, rows));
  }
  return analyzed;
}

/** Tables and views (not what SQLite keeps for itself, nor the shadow tables of virtual ones), with the row counts that ANALYZE left. */
export async function sqliteObjects(run: SqliteRun, schema: string): Promise<ObjectInfo[]> {
  if (!catalog(schema)) return [];
  const list = await run("SELECT name, type FROM pragma_table_list WHERE schema = ?1 AND type IN ('table', 'view', 'virtual') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name", [schema]);
  const analyzed = await analyzedRows(run, schema);
  return list.map(([name, type]): ObjectInfo => ({ name: name!, kind: type === 'view' ? 'view' : 'table', estimatedRows: type === 'view' ? null : (analyzed.get(name!.toLowerCase()) ?? null) }));
}

export const sqliteObjectKind = (type: string): ObjectKind => (type === 'view' ? 'view' : 'table');

/** The rows an ANALYZE counted in one table, null when it was not analyzed. */
export async function sqliteEstimate(run: SqliteRun, schema: string, table: string): Promise<number | null> {
  return (await analyzedRows(run, schema)).get(table.toLowerCase()) ?? null;
}

// ---- keys ---------------------------------------------------------------------------------------------------------------------

export interface IndexRow {
  name: string;
  unique: boolean;
  /** `c` CREATE INDEX, `u` a UNIQUE constraint, `pk` the PRIMARY KEY. */
  origin: string;
  partial: boolean;
}

export async function sqliteIndexes(run: SqliteRun, schema: string, table: string): Promise<IndexRow[]> {
  const rows = await run('SELECT name, "unique", origin, partial FROM pragma_index_list(?1, ?2) ORDER BY seq', [table, schema]);
  return rows.map((r) => ({ name: r[0]!, unique: r[1] === '1', origin: r[2]!, partial: r[3] === '1' }));
}

export interface IndexColumn {
  /** Undefined for an expression. */
  name?: string;
  desc: boolean;
  collation: string;
}

/** The columns an index is on, in order (the rowid it ends with is not one of them). */
export async function sqliteIndexColumns(run: SqliteRun, schema: string, index: string): Promise<IndexColumn[]> {
  const rows = await run('SELECT cid, name, desc, coll FROM pragma_index_xinfo(?1, ?2) WHERE key = 1 ORDER BY seqno', [index, schema]);
  return rows.map((r) => ({ name: r[0] === '-2' ? undefined : (r[1] ?? undefined), desc: r[2] === '1', collation: r[3] ?? 'BINARY' }));
}

/** The unique indexes of a table that are on its columns as they are (not partial, not on expressions), for choosing a key. */
export async function sqliteUniqueIndexes(run: SqliteRun, schema: string, table: string): Promise<{ columns: string[] }[]> {
  const out: { columns: string[] }[] = [];
  for (const index of await sqliteIndexes(run, schema, table)) {
    if (!index.unique || index.partial || index.origin === 'pk') continue;
    const columns = await sqliteIndexColumns(run, schema, index.name);
    if (columns.length > 0 && columns.every((c) => c.name !== undefined)) out.push({ columns: columns.map((c) => c.name!) });
  }
  return out;
}

// ---- foreign keys -------------------------------------------------------------------------------------------------------------

interface KeyRow {
  owner: string;
  from: string[];
  refTable: string;
  /** Empty when the key refers to the primary key of the table without saying which columns. */
  to: string[];
  onUpdate: string;
  onDelete: string;
}

/** Foreign keys come as a row per column (owner, id, seq, table, from, to, on_update, on_delete); the rows of one key share an id. */
function groupKeys(rows: (string | null)[][]): KeyRow[] {
  const keys = new Map<string, KeyRow>();
  for (const r of rows) {
    const id = `${r[0]}\u0001${r[1]}`;
    const key = keys.get(id) ?? { owner: r[0]!, from: [], refTable: r[3]!, to: [], onUpdate: r[6]!, onDelete: r[7]! };
    key.from.push(r[4]!);
    if (r[5] !== null) key.to.push(r[5]!);
    keys.set(id, key);
  }
  return [...keys.values()];
}

const OWN_KEYS = 'SELECT ?2, id, seq, "table", "from", "to", on_update, on_delete FROM pragma_foreign_key_list(?2, ?1) ORDER BY id, seq';

const ACTIONS: Record<string, RefAction> = { 'NO ACTION': 'no action', RESTRICT: 'restrict', CASCADE: 'cascade', 'SET NULL': 'set null', 'SET DEFAULT': 'set default' };
const action = (text: string): RefAction => ACTIONS[text.toUpperCase()] ?? 'no action';

/** The names the CREATE TABLE gave its foreign keys, by the columns they are on and the table they point at (PRAGMA foreign_key_list has no names). */
const keySignature = (from: string[], refTable: string): string => `${from.join('\u0001').toLowerCase()}\u0002${refTable.toLowerCase()}`;

function namedKeys(parsed: ParsedTable | undefined): Map<string, { name?: string; deferrable?: 'immediate' | 'deferred' }> {
  const out = new Map<string, { name?: string; deferrable?: 'immediate' | 'deferred' }>();
  for (const col of parsed?.columns ?? []) if (col.references) out.set(keySignature([col.name], col.references.table), { name: col.references.name, deferrable: col.references.deferrable });
  for (const c of parsed?.constraints ?? []) if (c.kind === 'foreign' && c.ref) out.set(keySignature(c.columns, c.ref.table), { name: c.name, deferrable: c.ref.deferrable });
  return out;
}

async function createText(run: SqliteRun, schema: string, name: string, type: 'table' | 'view' | 'index' | 'trigger'): Promise<string | null> {
  const ref = catalog(schema);
  if (!ref) return null;
  return (await run(`SELECT sql FROM ${ref} WHERE type = '${type}' AND name = ?1 COLLATE NOCASE`, [name]))[0]?.[0] ?? null;
}

/** What a key that was not given a name is called: the columns and table say what it is. */
const madeUpName = (owner: string, from: string[]): string => `fk_${owner}_${from.join('_')}`;

async function keyDefs(run: SqliteRun, schema: string, rows: KeyRow[]): Promise<(ForeignKeyDef & { owner: string })[]> {
  const parsedByOwner = new Map<string, ParsedTable | undefined>();
  const primaryOf = new Map<string, string[]>();
  const out: (ForeignKeyDef & { owner: string })[] = [];
  for (const key of rows) {
    if (!parsedByOwner.has(key.owner)) {
      const text = await createText(run, schema, key.owner, 'table');
      parsedByOwner.set(key.owner, text ? parseCreateTable(text) : undefined);
    }
    let refColumns = key.to;
    if (refColumns.length === 0) {
      // REFERENCES parent: the primary key of parent
      if (!primaryOf.has(key.refTable)) {
        const info = await sqliteTableInfo(run, schema, key.refTable);
        primaryOf.set(key.refTable, (info?.columns ?? []).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name));
      }
      refColumns = primaryOf.get(key.refTable)!;
    }
    const named = namedKeys(parsedByOwner.get(key.owner)).get(keySignature(key.from, key.refTable));
    const def: ForeignKeyDef & { owner: string } = {
      owner: key.owner,
      name: named?.name ?? madeUpName(key.owner, key.from),
      columns: key.from,
      refSchema: schema,
      refTable: key.refTable,
      refColumns,
      onDelete: action(key.onDelete),
      onUpdate: action(key.onUpdate),
    };
    if (named?.name === undefined) def.systemNamed = true;
    if (named?.deferrable) def.deferrable = named.deferrable;
    out.push(def);
  }
  return out;
}

/** The foreign keys of a table, and those that point at it. */
export async function sqliteForeignKeys(run: SqliteRun, schema: string, table: string): Promise<ForeignKeyInfo[]> {
  if (!SCHEMAS.includes(schema)) return [];
  const own = groupKeys(await run(OWN_KEYS, [schema, table]));
  const incoming = groupKeys(
    await run(
      `SELECT m.name, f.id, f.seq, f."table", f."from", f."to", f.on_update, f.on_delete
       FROM pragma_table_list AS m, pragma_foreign_key_list(m.name, ?1) AS f
       WHERE m.schema = ?1 AND m.type = 'table' AND f."table" = ?2 COLLATE NOCASE AND m.name <> ?2 COLLATE NOCASE
       ORDER BY m.name, f.id, f.seq`,
      [schema, table],
    ),
  );
  const defs = await keyDefs(run, schema, [...own, ...incoming]);
  return defs
    .map((k): ForeignKeyInfo => ({ name: k.name, schema, table: k.owner, columns: k.columns, refSchema: schema, refTable: k.refTable, refColumns: k.refColumns }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ---- the definition of a table ------------------------------------------------------------------------------------------------

const sameColumns = (a: string[], b: string[]): boolean => a.length === b.length && a.every((n, i) => n.toLowerCase() === b[i].toLowerCase());

export async function sqliteTableDefinition(run: SqliteRun, schema: string, object: string): Promise<TableDef> {
  const info = await sqliteTableInfo(run, schema, object);
  if (!info) throw new Error(tr('no such table: {0}.{1}', schema, object));
  if (info.type === 'view') throw new Error(tr('{0}.{1} is a view, not a table.', schema, object));
  const text = await createText(run, schema, object, 'table');
  const parsed = text ? parseCreateTable(text) : undefined;
  const table = emptyTable(schema, object);
  const parsedColumn = (name: string) => parsed?.columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (info.type === 'virtual') table.notes.push(tr('It is a virtual table ({0}), which is not scripted.', text ?? tr('its definition is not available')));
  else if (text && !parsed) table.notes.push(tr('The CREATE TABLE statement could not be read completely: CHECK constraints, collations, generated columns and the names of constraints are not included.'));
  if (info.withoutRowid) table.notes.push(tr('It is a WITHOUT ROWID table.'));
  if (info.strict) table.notes.push(tr('It is a STRICT table.'));
  if (parsed && (parsed.columns.some((c) => c.conflict) || parsed.constraints.some((c) => c.conflict))) table.notes.push(tr('ON CONFLICT clauses of its constraints are not included.'));

  for (const row of info.columns) {
    const column: ColumnDef = { name: row.name, type: sqliteTypeDisplay(row.type), nullable: sqliteColumnInfo(row, info.columns, info.withoutRowid, false).nullable };
    const source = parsedColumn(row.name);
    if (isGenerated(row)) {
      if (source?.generated) column.generated = { expr: source.generated.expr, stored: row.hidden === 3 };
      else table.notes.push(tr('The expression of the generated column {0} could not be read.', row.name));
    } else if (row.dflt !== null) column.default = row.dflt;
    if (source?.collation) column.collation = source.collation;
    if (source?.autoincrement) column.identity = { mode: 'by default', start: '1', increment: '1' };
    table.columns.push(column);
  }

  const indexes = await sqliteIndexes(run, schema, object);
  const named = {
    primary: parsed?.columns.find((c) => c.primaryKey)?.primaryKeyName ?? parsed?.constraints.find((c) => c.kind === 'primary')?.name,
    uniques: [
      ...(parsed?.columns.filter((c) => c.unique).map((c) => ({ columns: [c.name], name: c.uniqueName })) ?? []),
      ...(parsed?.constraints.filter((c) => c.kind === 'unique').map((c) => ({ columns: c.columns, name: c.name })) ?? []),
    ],
  };

  const primary = info.columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
  if (primary.length > 0) {
    const autoindex = indexes.find((i) => i.origin === 'pk');
    const key: KeyDef = { name: named.primary ?? autoindex?.name ?? `${object}_pk`, columns: primary.map((c) => ({ name: c.name })) };
    if (named.primary === undefined) key.systemNamed = true;
    table.primaryKey = key;
  }

  for (const index of indexes) {
    const columns = await sqliteIndexColumns(run, schema, index.name);
    if (index.origin === 'u') {
      const names = columns.map((c) => c.name ?? '');
      const given = named.uniques.find((u) => sameColumns(u.columns, names))?.name;
      const key: KeyDef = { name: given ?? index.name, columns: names.map((name) => ({ name })) };
      if (given === undefined) key.systemNamed = true;
      table.uniques.push(key);
    } else if (index.origin === 'c') {
      const sql = await createText(run, schema, index.name, 'index');
      const parsedIndex = sql ? parseCreateIndex(sql) : undefined;
      // an expression, a collation of its own, or a WHERE that could not be read: only the statement says it exactly
      const collationOf = (name: string) => parsedColumn(name)?.collation ?? 'BINARY';
      const exact = parsedIndex !== undefined && (!index.partial || parsedIndex.where !== undefined) && columns.every((c) => c.name !== undefined && c.collation.toUpperCase() === collationOf(c.name).toUpperCase());
      if (exact) {
        const def: IndexDef = { name: index.name, unique: index.unique, columns: columns.map((c) => ({ name: c.name!, ...(c.desc ? { desc: true } : {}) })), include: [] };
        if (parsedIndex.where !== undefined) def.where = parsedIndex.where;
        table.indexes.push(def);
      } else if (sql) table.indexes.push({ name: index.name, unique: index.unique, columns: [], include: [], raw: sql.replace(/;\s*$/, '') });
    }
  }

  let checks = 0;
  const addCheck = (expr: string, name: string | undefined): void => {
    checks++;
    table.checks.push({ name: name ?? `${object}_check${checks}`, expr, ...(name === undefined ? { systemNamed: true } : {}) });
  };
  for (const c of parsed?.columns ?? []) for (const check of c.checks) addCheck(check.expr, check.name);
  for (const c of parsed?.constraints ?? []) if (c.kind === 'check') addCheck(c.expr!, c.name);

  const own = groupKeys(await run(OWN_KEYS, [schema, object]));
  // (SQLite numbers them from the last one written: they are listed in the order of the statement)
  for (const { owner: _owner, ...key } of (await keyDefs(run, schema, own)).reverse()) table.foreignKeys.push(key);
  return table;
}

// ---- views, triggers ----------------------------------------------------------------------------------------------------------

export async function sqliteTriggers(run: SqliteRun, schema: string): Promise<TriggerInfo[]> {
  const ref = catalog(schema);
  if (!ref) return [];
  const rows = await run(`SELECT name, tbl_name, sql FROM ${ref} WHERE type = 'trigger' ORDER BY tbl_name, name`);
  // a trigger is told apart by its name (SQLite has no ids for them), and it cannot be switched off
  return rows.map((r): TriggerInfo => ({ name: r[0]!, table: r[1]!, id: r[0]!, summary: triggerSummary(r[2] ?? ''), enabled: true }));
}

export async function sqliteDefinition(run: SqliteRun, schema: string, name: string, kind: DefinitionKind, id: string | undefined): Promise<DefinitionInfo> {
  if (kind === 'view' || kind === 'trigger') {
    const text = await createText(run, schema, kind === 'trigger' ? (id ?? name) : name, kind);
    if (text === null) throw new Error(tr('There is no {0} named {1}.{2}', kind, schema, kind === 'trigger' ? (id ?? name) : name));
    // SQLite keeps the statement as it was written
    return { text };
  }
  return { text: null, note: kind === 'matview' ? tr('SQLite has no materialized views.') : tr('SQLite has no stored functions or procedures.') };
}
