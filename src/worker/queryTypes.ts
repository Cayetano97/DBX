// Column types and cell text for the result sets of ad-hoc queries. A table's columns are described by the catalog and its
// values are cast to text by the server (see sql.ts); a query's are whatever the driver reports, so the names come from
// the wire and, for SQL Server, the values are formatted here. Pure.
import type { ColumnInfo } from './protocol.ts';
import { mssqlKind, mssqlTypeDisplay, pgKind } from './sql.ts';

// ---- PostgreSQL --------------------------------------------------------------------------------------------------------

/** The types everybody uses, by OID; anything else is looked up by name once the result set starts. */
const PG_TYPES: Record<number, string> = {
  16: 'boolean',
  17: 'bytea',
  18: '"char"',
  19: 'name',
  20: 'bigint',
  21: 'smallint',
  23: 'integer',
  25: 'text',
  26: 'oid',
  114: 'json',
  142: 'xml',
  700: 'real',
  701: 'double precision',
  790: 'money',
  1042: 'character',
  1043: 'character varying',
  1082: 'date',
  1083: 'time without time zone',
  1114: 'timestamp without time zone',
  1184: 'timestamp with time zone',
  1186: 'interval',
  1266: 'time with time zone',
  1700: 'numeric',
  2950: 'uuid',
  3802: 'jsonb',
};

export interface PgField {
  name: string;
  dataTypeID: number;
  dataTypeModifier: number;
}

/** `numeric(10,2)`, `character varying(20)`: the sizes are in the type modifier. */
function withModifier(name: string, modifier: number): string {
  if (modifier < 4) return name;
  if (name === 'character varying' || name === 'character') return `${name}(${modifier - 4})`;
  if (name === 'numeric') {
    const m = modifier - 4;
    return `numeric(${(m >> 16) & 0xffff},${m & 0xffff})`;
  }
  return name;
}

/** The OIDs of a result set that the static table does not know and that are not in `known` yet. */
export const unknownPgTypes = (fields: readonly PgField[], known: ReadonlyMap<number, string>): number[] =>
  [...new Set(fields.map((f) => f.dataTypeID).filter((oid) => !PG_TYPES[oid] && !known.has(oid)))];

/** `resolved` has the names of types looked up before (arrays, enums, domains, extensions). */
export function pgColumns(fields: readonly PgField[], resolved: ReadonlyMap<number, string> = new Map()): ColumnInfo[] {
  return fields.map((f) => {
    const base = PG_TYPES[f.dataTypeID] ?? resolved.get(f.dataTypeID) ?? 'unknown';
    const type = withModifier(base, f.dataTypeModifier);
    return { name: f.name, type, nullable: true, isKey: false, kind: pgKind(base) };
  });
}

// ---- SQL Server --------------------------------------------------------------------------------------------------------

/** What tedious says about a column in `columnMetadata`. */
export interface TediousColumn {
  colName: string;
  type: { name: string };
  precision?: number;
  scale?: number;
  dataLength?: number;
  flags?: number;
  udtInfo?: { typeName: string };
}

/** tedious names the nullable flavours of fixed types (IntN, FloatN...): the real type is in the data length. */
export function mssqlTypeName(column: TediousColumn): string {
  const name = column.type.name.toLowerCase();
  switch (name) {
    case 'intn':
      return ({ 1: 'tinyint', 2: 'smallint', 4: 'int', 8: 'bigint' } as Record<number, string>)[column.dataLength ?? 4] ?? 'int';
    case 'floatn':
      return column.dataLength === 4 ? 'real' : 'float';
    case 'moneyn':
      return column.dataLength === 4 ? 'smallmoney' : 'money';
    case 'datetimen':
      return column.dataLength === 4 ? 'smalldatetime' : 'datetime';
    case 'bitn':
      return 'bit';
    case 'decimaln':
      return 'decimal';
    case 'numericn':
      return 'numeric';
    case 'variant':
      return 'sql_variant';
    case 'udt':
      return column.udtInfo?.typeName.toLowerCase() ?? 'udt';
    default:
      return name;
  }
}

export function mssqlColumn(column: TediousColumn): ColumnInfo {
  const typeName = mssqlTypeName(column);
  const maxLength = column.dataLength === 0xffff || column.dataLength === undefined ? -1 : column.dataLength;
  return {
    name: column.colName,
    type: mssqlTypeDisplay(typeName, maxLength, column.precision ?? 0, column.scale ?? 0),
    nullable: ((column.flags ?? 1) & 1) === 1,
    isKey: false,
    kind: mssqlKind(typeName),
  };
}

const pad = (n: number, width: number): string => String(n).padStart(width, '0');

/** `2024-02-29` from a Date that holds the wall-clock time in its UTC fields (the connection runs with useUTC). */
function dateText(d: Date): string {
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`;
}

/** `13:45:09` and, for a scale above 0, the fraction to that many digits (tedious keeps the digits past milliseconds on the Date). */
function timeText(d: Date, scale: number): string {
  const base = `${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}`;
  if (scale <= 0) return base;
  const hundredNanos = Math.round(((d as Date & { nanosecondsDelta?: number }).nanosecondsDelta ?? 0) * 1e7);
  const fraction = pad(d.getUTCMilliseconds() * 10_000 + hundredNanos, 7).slice(0, Math.min(7, scale));
  return `${base}.${fraction}`;
}

function moneyText(v: number): string {
  const text = v.toFixed(4);
  return text.replace(/(\.\d\d)0{1,2}$/, '$1');
}

function generic(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (v instanceof Date) return `${dateText(v)} ${timeText(v, 3)}`;
  if (Buffer.isBuffer(v)) return `0x${v.toString('hex').toUpperCase()}`;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return String(v);
}

/** Turns what tedious hands over for a column of this type into the text the viewer shows. */
export function mssqlFormatter(typeName: string, scale: number): (value: unknown) => string | null {
  switch (typeName) {
    case 'bit':
      return (v) => (v === null || v === undefined ? null : v ? 'true' : 'false');
    case 'real':
      return (v) => (typeof v === 'number' ? String(Number(v.toPrecision(7))) : generic(v));
    case 'decimal':
    case 'numeric':
      return (v) => (typeof v === 'number' ? v.toFixed(scale) : generic(v));
    case 'money':
    case 'smallmoney':
      return (v) => (typeof v === 'number' ? moneyText(v) : generic(v));
    case 'date':
      return (v) => (v instanceof Date ? dateText(v) : generic(v));
    case 'time':
      return (v) => (v instanceof Date ? timeText(v, scale) : generic(v));
    case 'smalldatetime':
      return (v) => (v instanceof Date ? `${dateText(v)} ${timeText(v, 0)}` : generic(v));
    case 'datetime':
      return (v) => (v instanceof Date ? `${dateText(v)} ${timeText(v, 3)}` : generic(v));
    case 'datetime2':
      return (v) => (v instanceof Date ? `${dateText(v)} ${timeText(v, scale)}` : generic(v));
    case 'datetimeoffset':
      return (v) => (v instanceof Date ? `${dateText(v)} ${timeText(v, scale)} +00:00` : generic(v));
    default:
      return generic;
  }
}
