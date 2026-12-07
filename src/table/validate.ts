// What a column accepts, checked before anything reaches the database: quick feedback while typing, and a second look
// when saving. The database has the last word; this only catches the plain mistakes. Pure.
import type { EngineKind, TypeKind, WriteValue } from '../worker/protocol.ts';
import type { ChangeSet, Ref } from './changes.ts';

export interface ColumnRules {
  name: string;
  type: string;
  kind: TypeKind;
  nullable: boolean;
  insertable: boolean;
  updatable: boolean;
  hasDefault: boolean;
  isKey: boolean;
}

export interface Problem {
  ref: Ref;
  message: string;
}

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const INTEGER = /^[+-]?\d+$/;
const INTEGER_TYPE = /^(tinyint|smallint|mediumint|int|integer|bigint|serial|bigserial|smallserial)( unsigned)?$/i;
const PG_BOOLEAN = /^(t|f|true|false|yes|no|y|n|on|off|1|0)$/i;
const MSSQL_BOOLEAN = /^(true|false|1|0)$/i;
const PG_UUID = /^\{?[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\}?$/i;
const MSSQL_UUID = /^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i;

const baseType = (type: string): string => type.replace(/\(.*$/, '').trim();

/** The character limit of a bounded text type (`varchar(20)`, `nvarchar(50)`), if it has one. */
export function textLimit(type: string): number | undefined {
  // (Oracle writes VARCHAR2(20 CHAR); a length in BYTE is not a number of characters, so it is left to the server)
  const match = /^(?:character varying|character|varchar|varchar2|char|bpchar|nvarchar|nvarchar2|nchar)\((\d+)(?:\s+char)?\)$/i.exec(type.trim());
  return match ? Number(match[1]) : undefined;
}

/** Whether text typed into a cell of this kind means NULL when it is empty (a text cell can be an empty string). */
export const emptyMeansNull = (kind: TypeKind): boolean => kind !== 'text';

/** The problem with writing `value` into the column, or undefined when it looks fine. */
export function validateValue(engine: EngineKind, column: ColumnRules, value: WriteValue): string | undefined {
  const name = `"${column.name}"`;
  if (value.t === 'null') return column.nullable ? undefined : `${name} cannot be NULL.`;
  if (value.t === 'default') return column.hasDefault ? undefined : `${name} has no default value.`;
  const text = value.v;
  const trimmed = text.trim();
  switch (column.kind) {
    case 'number': {
      if (/^money$/i.test(baseType(column.type)) && engine === 'pg') return undefined; // the server's locale decides what money looks like
      if (INTEGER_TYPE.test(baseType(column.type))) return INTEGER.test(trimmed) ? undefined : `${name} takes a whole number.`;
      if (NUMBER.test(trimmed)) return undefined;
      if (engine === 'pg' && /^([+-]?infinity|nan)$/i.test(trimmed) && /^(real|double precision|numeric|decimal)/i.test(column.type)) return undefined;
      return `${name} takes a number.`;
    }
    case 'boolean':
      return (engine === 'pg' ? PG_BOOLEAN : MSSQL_BOOLEAN).test(trimmed) ? undefined : `${name} takes true or false.`;
    case 'uuid':
      return (engine === 'pg' ? PG_UUID : MSSQL_UUID).test(trimmed) ? undefined : `${name} takes a UUID such as 123e4567-e89b-12d3-a456-426614174000.`;
    case 'json':
      try {
        JSON.parse(text);
        return undefined;
      } catch {
        return `${name} takes valid JSON.`;
      }
    case 'binary':
      return (engine === 'pg' ? /^\\x[0-9a-f]*$/i : /^0x[0-9a-f]*$/i).test(trimmed) ? undefined : `${name} takes hexadecimal, like ${engine === 'pg' ? '\\xCAFE' : '0xCAFE'}.`;
    default: {
      const limit = textLimit(column.type);
      return limit !== undefined && text.length > limit ? `${name} holds at most ${limit} characters.` : undefined;
    }
  }
}

/** Everything wrong with what is pending, row by row. */
export function validateChanges(engine: EngineKind, columns: ColumnRules[], changes: ChangeSet): Problem[] {
  const byName = new Map(columns.map((c) => [c.name, c]));
  const problems: Problem[] = [];
  for (const entry of changes.all()) {
    if (entry.kind === 'delete' || !entry.value) continue;
    const ref: Ref = { kind: entry.kind, id: entry.id };
    const report = (message: string) => problems.push({ ref, message });
    if (entry.kind === 'update') {
      for (const [name, cell] of Object.entries(entry.value.cells)) {
        const column = byName.get(name);
        if (!column) report(`The table has no column "${name}".`);
        else if (!column.updatable) report(`"${name}" cannot be changed.`);
        else {
          const problem = validateValue(engine, column, cell.value);
          if (problem) report(problem);
        }
      }
    } else {
      const given = entry.value.cells;
      for (const column of columns) {
        const value = given[column.name];
        if (value === undefined) {
          if (!column.nullable && !column.hasDefault) report(`"${column.name}" needs a value.`);
        } else if (!column.insertable) report(`"${column.name}" cannot be given a value.`);
        else {
          const problem = validateValue(engine, column, value);
          if (problem) report(problem);
        }
      }
    }
  }
  return problems;
}
