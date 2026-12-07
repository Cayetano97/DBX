// SQL fragments and type mapping shared by the engines. Pure functions, so they can be tested without a database.
import { quoteIdent } from '../sql/dialect.ts';
import type { ColumnInfo, TypeKind } from './protocol.ts';

export const quotePg = (name: string): string => quoteIdent('pg', name);
export const quoteMssql = (name: string): string => quoteIdent('mssql', name);
export const quoteMysql = (name: string): string => quoteIdent('mysql', name);
export const quoteSqlite = (name: string): string => quoteIdent('sqlite', name);
export const quoteOracle = (name: string): string => quoteIdent('oracle', name);

export function pgKind(formatType: string): TypeKind {
  if (formatType.endsWith('[]')) return 'text';
  if (/^(smallint|integer|bigint|numeric|decimal|real|double precision|money|oid)\b/.test(formatType)) return 'number';
  if (/^boolean\b/.test(formatType)) return 'boolean';
  if (/^(timestamp|date|time)\b/.test(formatType)) return 'datetime';
  if (/^bytea\b/.test(formatType)) return 'binary';
  if (/^jsonb?\b/.test(formatType)) return 'json';
  if (/^uuid\b/.test(formatType)) return 'uuid';
  return 'text';
}

export function mssqlKind(typeName: string): TypeKind {
  switch (typeName.toLowerCase()) {
    case 'tinyint':
    case 'smallint':
    case 'int':
    case 'bigint':
    case 'decimal':
    case 'numeric':
    case 'float':
    case 'real':
    case 'money':
    case 'smallmoney':
      return 'number';
    case 'bit':
      return 'boolean';
    case 'date':
    case 'datetime':
    case 'datetime2':
    case 'smalldatetime':
    case 'datetimeoffset':
    case 'time':
      return 'datetime';
    case 'binary':
    case 'varbinary':
    case 'image':
    case 'timestamp':
      return 'binary';
    case 'uniqueidentifier':
      return 'uuid';
    case 'json':
      return 'json';
    default:
      return 'text';
  }
}

export function mssqlTypeDisplay(typeName: string, maxLength: number, precision: number, scale: number): string {
  switch (typeName) {
    case 'varchar':
    case 'char':
    case 'varbinary':
    case 'binary':
      return maxLength === -1 ? `${typeName}(max)` : `${typeName}(${maxLength})`;
    case 'nvarchar':
    case 'nchar':
      return maxLength === -1 ? `${typeName}(max)` : `${typeName}(${maxLength / 2})`;
    case 'decimal':
    case 'numeric':
      return `${typeName}(${precision},${scale})`;
    case 'datetime2':
    case 'datetimeoffset':
    case 'time':
      return `${typeName}(${scale})`;
    default:
      return typeName;
  }
}

/** Column as the SQL Server engine sees it: the public info plus what the select list needs. */
export interface MssqlColumn extends ColumnInfo {
  typeName: string;
  /** Bytes, -1 for (max). */
  maxLength: number;
}

// ---- PostgreSQL ---------------------------------------------------------------------------------------------------

/**
 * Select-list entry for one column. Values longer than `cap` are read one character past it, which is how the viewer
 * knows they were cut; nothing bigger than that ever travels.
 */
export function pgSelectExpr(column: ColumnInfo, cap: number): string {
  const q = quotePg(column.name);
  const type = column.type;
  if (type === 'bytea') return `CASE WHEN ${q} IS NULL THEN NULL ELSE '\\x' || encode(substring(${q} from 1 for ${Math.floor(cap / 2) + 1}), 'hex') END AS ${q}`;
  const bounded = /^(?:character varying|character|varchar|char|bpchar)\((\d+)\)$/.exec(type);
  const small = bounded !== null && Number(bounded[1]) <= cap;
  if ((column.kind === 'text' || column.kind === 'json') && !small && type !== 'name') return `left(${q}::text, ${cap + 1}) AS ${q}`;
  return q;
}

/** `(a, b) >= ($1, $2)`: rows from a key tuple onwards, in key order. */
export function pgKeyPredicate(keyColumns: string[], firstParam: number): string {
  if (keyColumns.length === 1) return `${quotePg(keyColumns[0])} >= $${firstParam}`;
  const cols = keyColumns.map(quotePg).join(', ');
  const params = keyColumns.map((_, i) => `$${firstParam + i}`).join(', ');
  return `(${cols}) >= (${params})`;
}

export function pgKeyEquals(keyColumns: string[], firstParam: number): string {
  return keyColumns.map((c, i) => `${quotePg(c)} = $${firstParam + i}`).join(' AND ');
}

// ---- SQL Server ---------------------------------------------------------------------------------------------------

const charsOf = (c: MssqlColumn) => (c.typeName === 'nvarchar' || c.typeName === 'nchar' ? c.maxLength / 2 : c.maxLength);

/**
 * What the server sends for a column, as an expression (no alias). Dates and decimals are formatted by the server: the
 * driver would hand back JS Date and number, which lose sub-millisecond time and wide digits. Oversized values are cut
 * at `cap + 1`, as in PostgreSQL. The same expression is how an edited cell's original value is compared when saving.
 */
export function mssqlValueExpr(column: MssqlColumn, cap: number): string {
  const q = quoteMssql(column.name);
  switch (column.typeName) {
    case 'datetime':
    case 'smalldatetime':
    case 'datetime2':
    case 'datetimeoffset':
    case 'time':
      return `CONVERT(nvarchar(40), ${q}, 121)`;
    case 'date':
      return `CONVERT(nvarchar(10), ${q}, 23)`;
    case 'decimal':
    case 'numeric':
      return `CONVERT(nvarchar(60), ${q})`;
    case 'money':
    case 'smallmoney':
      return `CONVERT(nvarchar(30), ${q}, 2)`;
    case 'xml':
      return `LEFT(CAST(${q} AS nvarchar(max)), ${cap + 1})`;
    case 'text':
    case 'ntext':
      return `SUBSTRING(${q}, 1, ${cap + 1})`;
    case 'varchar':
    case 'nvarchar':
    case 'char':
    case 'nchar':
      return column.maxLength === -1 || charsOf(column) > cap ? `LEFT(${q}, ${cap + 1})` : q;
    case 'varbinary':
    case 'binary':
    case 'image':
    case 'timestamp':
      // Hex in SSMS style (0xCAFE) for every binary column, so small and large ones read alike.
      return column.maxLength === -1 || column.maxLength > cap / 2
        ? `CONVERT(varchar(${cap + 8 <= 8000 ? cap + 8 : 'max'}), SUBSTRING(${q}, 1, ${Math.floor(cap / 2) + 1}), 1)`
        : `CONVERT(varchar(${2 + 2 * column.maxLength}), ${q}, 1)`;
    default:
      return q;
  }
}

/** Select-list entry for one column: `mssqlValueExpr` named after the column. */
export function mssqlSelectExpr(column: MssqlColumn, cap: number): string {
  const q = quoteMssql(column.name);
  const expr = mssqlValueExpr(column, cap);
  return expr === q ? q : `${expr} AS ${q}`;
}

/** Types whose values cannot be sent back as a string parameter and compared as keys. */
const UNPOSITIONABLE = new Set(['binary', 'varbinary', 'image', 'timestamp', 'xml', 'text', 'ntext', 'sql_variant', 'geography', 'geometry', 'hierarchyid']);

export const mssqlPositionable = (columns: MssqlColumn[]): boolean => columns.every((c) => !UNPOSITIONABLE.has(c.typeName));

/** A key column as a string that round-trips exactly (ISO 8601 for the datetime types, 17 digits for floats). */
export function mssqlKeyExpr(column: MssqlColumn, ref: string): string {
  const q = `${ref}${quoteMssql(column.name)}`;
  switch (column.typeName) {
    case 'datetime':
    case 'smalldatetime':
      return `CONVERT(nvarchar(40), ${q}, 126)`;
    case 'datetime2':
    case 'datetimeoffset':
    case 'time':
      return `CONVERT(nvarchar(40), ${q}, 121)`;
    case 'date':
      return `CONVERT(nvarchar(10), ${q}, 23)`;
    case 'float':
    case 'real':
      return `CONVERT(nvarchar(50), ${q}, 3)`;
    case 'decimal':
    case 'numeric':
    case 'money':
    case 'smallmoney':
      return `CONVERT(nvarchar(60), ${q})`;
    default:
      return `CAST(${q} AS nvarchar(450))`;
  }
}

/** char/varchar keys must be compared as varchar, or the column is converted and the index no longer helps. */
export const mssqlKeyIsVarchar = (column: MssqlColumn): boolean => column.typeName === 'varchar' || column.typeName === 'char';

/** `(a > @k0) OR (a = @k0 AND b >= @k1)`: SQL Server has no row-value comparison. */
export function mssqlKeyPredicate(keyColumns: string[], params: string[]): string {
  const cols = keyColumns.map(quoteMssql);
  return cols
    .map((col, i) => {
      const equal = cols.slice(0, i).map((c, j) => `${c} = ${params[j]}`);
      return `(${[...equal, `${col} ${i === cols.length - 1 ? '>=' : '>'} ${params[i]}`].join(' AND ')})`;
    })
    .join(' OR ');
}

export function mssqlKeyEquals(keyColumns: string[], params: string[]): string {
  return keyColumns.map((c, i) => `${quoteMssql(c)} = ${params[i]}`).join(' AND ');
}
