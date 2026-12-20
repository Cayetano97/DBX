import { tr } from '../shared/translate.ts';
// The statements an export writes besides the rows: the schemas, the tables, and what has to wait until the rows are in (foreign keys,
// indexes, comments) so that tables can be created and filled in any order. Built on the scripts of the table designer (src/ddl/script.ts).
// Pure: no drivers.
import type { DefinitionInfo, TableDef } from '../ddl/model.ts';
import { addConstraintSql, createTableStatements, definitionScript, foreignKeySql, ident, indexSql, qualified } from '../ddl/script.ts';
import { commentLine, type Dialect } from '../sql/dialect.ts';

/** The statements that make the schemas the tables are in. A schema that every database has (`public`, `dbo`) is left out, and so are the engines whose "schema" is the database or the user. */
export function schemaStatements(dialect: Dialect, schemas: readonly string[]): string[] {
  const out: string[] = [];
  for (const schema of schemas) {
    if (dialect === 'pg' && schema !== 'public') out.push(`CREATE SCHEMA IF NOT EXISTS ${ident(dialect, schema)};`);
    if (dialect === 'mssql' && schema !== 'dbo') out.push(`IF SCHEMA_ID(N'${schema.replaceAll("'", "''")}') IS NULL EXEC(N'CREATE SCHEMA ${ident(dialect, schema).replaceAll("'", "''")}');`);
  }
  return out;
}

export interface TableStructure {
  /** CREATE TABLE, with what the table has that the model leaves out as comments above it. */
  create: string;
  /** What goes after the rows: constraints that are not checked, comments, foreign keys, indexes. */
  after: string[];
}

/**
 * A table split in two: what makes it, and what is added once there are rows in it. A foreign key written inside CREATE TABLE would make the
 * order the tables are made in matter, and an index built before the rows are loaded slows the load down. (SQLite cannot add a foreign key to
 * a table that exists: there they stay inside CREATE TABLE.)
 */
export function tableStructure(table: TableDef, dialect: Dialect): TableStructure {
  const keepKeys = dialect === 'sqlite';
  const bare: TableDef = { ...table, foreignKeys: keepKeys ? table.foreignKeys : [], indexes: [] };
  // (the groups are the CREATE TABLE, then the constraints that are not checked and the comments)
  const [made, ...rest] = createTableStatements(bare, dialect);
  const notes = table.notes.map(commentLine);
  const rel = qualified(dialect, table.schema, table.name);
  const after = [
    ...rest.flat(),
    ...(keepKeys ? [] : table.foreignKeys.map((key) => addConstraintSql(dialect, rel, foreignKeySql(dialect, key), key.unchecked))),
    ...table.indexes.map((index) => indexSql(dialect, table, index)),
  ];
  return { create: [...notes, ...(made ?? [])].join('\n'), after };
}

/** What creates a view (SQL Server wants its CREATE VIEW alone in its batch); a comment saying why when the server gave no text. */
export function viewStatement(dialect: Dialect, kind: 'view' | 'matview', schema: string, name: string, info: DefinitionInfo, serverMajor: number): string {
  const text = definitionScript(dialect, { kind, schema, name }, info, 'create', serverMajor);
  if (text === undefined) return commentLine(`${schema}.${name}: ${info.note ?? tr('the server gave no definition')}`);
  return dialect === 'mssql' ? `GO\n${text.trimEnd()}\nGO` : text.trimEnd();
}
