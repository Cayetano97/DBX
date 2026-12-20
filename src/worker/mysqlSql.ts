import { tr } from '../shared/translate.ts';
// SQL fragments and type mapping for MySQL and MariaDB. Pure functions, so they can be tested without a database.
//
// A value reaches the viewer as the text the server writes: the driver is told to hand over strings (see mysqlConnection.ts), and
// what it cannot (binary strings, bits, spatial values) is turned into text by the server in the select list. Values longer than
// `cap` are read one character past it, which is how the viewer knows they were cut; nothing bigger than that ever travels.
import type { ColumnInfo, TypeKind } from './protocol.ts';
import { quoteMysql as quote } from './sql.ts';

/** Column as this engine sees it: the public info plus what the select list needs. */
export interface MysqlColumn extends ColumnInfo {
  /** `DATA_TYPE` of information_schema, lower case: `int`, `varchar`, `longtext`. */
  typeName: string;
  /** What a value can be at most: characters for char and varchar, bytes for the binary types (text types say bytes, never fewer than characters). Null when it is not a string. */
  maxLength: number | null;
}

// ---- the server ---------------------------------------------------------------------------------------------------------

export interface Flavor {
  mariadb: boolean;
  major: number;
  minor: number;
  patch: number;
}

/** `8.4.13` or `11.4.5-MariaDB-ubu2404`, as `SELECT VERSION()` says it. */
export function parseVersion(version: string): Flavor {
  const [, major = '0', minor = '0', patch = '0'] = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version) ?? [];
  return { mariadb: /mariadb/i.test(version), major: Number(major), minor: Number(minor), patch: Number(patch) };
}

/** How the connection reports the version: the server's number, and which product it is. */
export function versionLabel(version: string): string {
  const flavor = parseVersion(version);
  return flavor.mariadb ? `${flavor.major}.${flavor.minor}.${flavor.patch}-MariaDB` : `${version} (MySQL)`;
}

const atLeast = (f: Flavor, major: number, minor: number, patch = 0): boolean => f.major > major || (f.major === major && (f.minor > minor || (f.minor === minor && f.patch >= patch)));

/** ROW_NUMBER() OVER: the key's checkpoints and the order a view writes down are made with it. */
export const hasWindowFunctions = (f: Flavor): boolean => (f.mariadb ? atLeast(f, 10, 2) : atLeast(f, 8, 0));
/** CHECK constraints that are kept (MySQL 8.0.16, MariaDB 10.2.1). */
export const hasChecks = (f: Flavor): boolean => (f.mariadb ? atLeast(f, 10, 2, 1) : atLeast(f, 8, 0, 16));
/** Index parts that are expressions, and the INVISIBLE flag of an index (MySQL 8.0.13 and 8.0, MariaDB has neither in information_schema). */
export const hasFunctionalIndexes = (f: Flavor): boolean => !f.mariadb && atLeast(f, 8, 0, 13);
export const hasIndexVisibility = (f: Flavor): boolean => !f.mariadb && atLeast(f, 8, 0);
/** `information_schema_stats_expiry` (MySQL 8): without setting it to 0 the row estimates may be a day old. */
export const cachesStatistics = (f: Flavor): boolean => !f.mariadb && atLeast(f, 8, 0);

// ---- types --------------------------------------------------------------------------------------------------------------

const INTEGERS = new Set(['tinyint', 'smallint', 'mediumint', 'int', 'bigint']);
const NUMBERS = new Set([...INTEGERS, 'decimal', 'float', 'double', 'year']);
const TEMPORAL = new Set(['date', 'datetime', 'timestamp', 'time']);
const BINARIES = new Set(['binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob']);
const TEXTS = new Set(['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext']);
const SPATIAL = new Set(['geometry', 'point', 'linestring', 'polygon', 'multipoint', 'multilinestring', 'multipolygon', 'geometrycollection']);

/** `12` for `bit(12)`. */
export function bitWidth(type: string): number {
  return Number(/^bit\((\d+)\)/i.exec(type)?.[1] ?? 1);
}

export function mysqlKind(typeName: string, type: string): TypeKind {
  if (typeName === 'tinyint') return /^tinyint\(1\)/i.test(type) ? 'boolean' : 'number'; // `bool` and `boolean` are tinyint(1)
  if (NUMBERS.has(typeName)) return 'number';
  if (typeName === 'bit') return bitWidth(type) === 1 ? 'boolean' : 'binary';
  if (TEMPORAL.has(typeName)) return 'datetime';
  if (BINARIES.has(typeName)) return 'binary';
  if (typeName === 'json') return 'json';
  if (typeName === 'uuid') return 'uuid';
  return 'text';
}

/** Types whose values cannot be sent as text and compared (there is no way to write them back). */
const NOT_WRITABLE = new Set([...SPATIAL, 'vector']);

export const mysqlWritable = (column: MysqlColumn): boolean => !NOT_WRITABLE.has(column.typeName);

/** What `ST_AsText` is asked for: the text of a point, a line, a polygon. */
const isSpatial = (column: MysqlColumn): boolean => SPATIAL.has(column.typeName);

// ---- the select list ------------------------------------------------------------------------------------------------------

/**
 * Bytes of a binary value that fit in `cap` characters of `0x` and hex digits, plus the one that tells it was cut. A value shown
 * whole is never longer than `cap`, and a value that was cut always is.
 */
const bytesToRead = (cap: number): number => Math.max(0, Math.floor((cap - 2) / 2)) + 1;

const hex = (expr: string): string => `CONCAT('0x', HEX(${expr}))`;

/**
 * What the server sends for a column, as an expression (no alias). The driver reads text as it comes, so most columns are as they
 * are: numbers and dates are written by the server. What needs help: bits (a number, or hex when there are many), binary strings (hex
 * in upper case with 0x in front, as SQL Server does), spatial values (their WKT text), and anything that can be longer than `cap`.
 * The same expression is how an edited cell's original value is compared when saving (`mysqlCompareExpr`).
 */
export function mysqlValueExpr(column: MysqlColumn, cap: number): string {
  const q = quote(column.name);
  const { typeName, maxLength } = column;
  if (typeName === 'bit') {
    const bits = bitWidth(column.type);
    // the digits of a wider bit string are padded to whole bytes, so that its length does not depend on its value
    return bits === 1 ? `CAST(${q} AS UNSIGNED)` : `CONCAT('0x', LPAD(HEX(${q}), ${Math.ceil(bits / 8) * 2}, '0'))`;
  }
  if (BINARIES.has(typeName)) {
    const read = bytesToRead(cap);
    return maxLength !== null && maxLength < read ? hex(q) : hex(`SUBSTRING(${q}, 1, ${read})`);
  }
  if (typeName === 'json') return `LEFT(CAST(${q} AS CHAR), ${cap + 1})`;
  if (TEXTS.has(typeName)) return maxLength !== null && maxLength <= cap ? q : `LEFT(${q}, ${cap + 1})`;
  if (isSpatial(column)) return `LEFT(ST_AsText(${q}), ${cap + 1})`;
  return q;
}

/** Select-list entry for one column: `mysqlValueExpr` named after the column. */
export function mysqlSelectExpr(column: MysqlColumn, cap: number): string {
  const q = quote(column.name);
  const expr = mysqlValueExpr(column, cap);
  return expr === q ? q : `${expr} AS ${q}`;
}

/**
 * The value as a binary string, for comparing it with the text that was read: byte for byte, whatever the column's collation says is
 * equal (`a` and `A`, `e` and `é`, a value and the same with a space at the end), and numbers as the server writes them rather than
 * as the double the server would turn them into to compare them with text.
 */
export const mysqlCompareExpr = (column: MysqlColumn, cap: number): string => `CAST(${mysqlValueExpr(column, cap)} AS BINARY)`;

// ---- keys -----------------------------------------------------------------------------------------------------------------

/**
 * Types that cannot stand for a row's place: no exact text for them (floats, bits), no order the text comparison agrees with
 * (enums are ordered by their number), or no way to compare them at all (text and blobs have no whole-value key, JSON, spatial).
 */
const UNPOSITIONABLE = new Set(['bit', 'float', 'double', 'enum', 'set', 'json', 'vector', 'tinytext', 'text', 'mediumtext', 'longtext', 'tinyblob', 'blob', 'mediumblob', 'longblob', ...SPATIAL]);

export const mysqlPositionable = (columns: readonly MysqlColumn[]): boolean => columns.every((c) => !UNPOSITIONABLE.has(c.typeName));

/**
 * The key a table is addressed by: its primary key, or failing that the smallest unique index with no NULLs, no prefixes and no
 * expressions in it. The rows are one per column of each unique index (index name, column, prefix length, nullable), in key order.
 */
export function chooseKey(rows: readonly (string | null)[][]): { primary: boolean; columns: string[] } | undefined {
  const indexes = new Map<string, { columns: string[]; usable: boolean }>();
  for (const [name, column, prefix, nullable] of rows) {
    const index = indexes.get(name!) ?? indexes.set(name!, { columns: [], usable: true }).get(name!)!;
    if (column === null || prefix !== null || nullable !== 'NO') index.usable = false;
    else index.columns.push(column);
  }
  const usable = [...indexes].filter(([, index]) => index.usable);
  usable.sort(([a, x], [b, y]) => Number(b === 'PRIMARY') - Number(a === 'PRIMARY') || x.columns.length - y.columns.length || (a < b ? -1 : a > b ? 1 : 0));
  return usable.length === 0 ? undefined : { primary: usable[0][0] === 'PRIMARY', columns: usable[0][1].columns };
}

/** A key column as text that round-trips exactly. */
export const mysqlKeyExpr = (column: MysqlColumn, ref: string): string => {
  const q = `${ref}${quote(column.name)}`;
  return BINARIES.has(column.typeName) ? hex(q) : q;
};

const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

/** SQL with `?` marks and what goes in them, in the order the marks are written. */
export interface Bound {
  sql: string;
  params: string[];
}

/**
 * A key value as the statement says it. Digits are written in: MySQL compares a number with text as floating point, which makes two big
 * integers equal. Binary values come as `0x` and hex and are turned back into bytes; the rest is sent as a parameter.
 */
function keyValue(column: MysqlColumn, value: string, params: string[]): string {
  if (column.kind === 'number' && PLAIN_NUMBER.test(value)) return value;
  params.push(value);
  return column.kind === 'binary' ? 'UNHEX(SUBSTRING(?, 3))' : '?';
}

/**
 * Rows from a key onwards, in key order: `(a > 1) OR (a = 1 AND b >= 2)`. `(a, b) >= (1, 2)` would say the same, but MySQL and MariaDB
 * read the whole index from its start for it (EXPLAIN says `index`, not `range`): the longer form is what uses the index to jump.
 */
export function mysqlKeyPredicate(keyColumns: readonly MysqlColumn[], values: readonly string[]): Bound {
  const params: string[] = [];
  const terms = keyColumns.map((column, i) => {
    const parts = keyColumns.slice(0, i).map((c, j) => `${quote(c.name)} = ${keyValue(c, values[j], params)}`);
    parts.push(`${quote(column.name)} ${i === keyColumns.length - 1 ? '>=' : '>'} ${keyValue(column, values[i], params)}`);
    return `(${parts.join(' AND ')})`;
  });
  return { sql: terms.join(' OR '), params };
}

export function mysqlKeyEquals(keyColumns: readonly MysqlColumn[], values: readonly string[]): Bound {
  const params: string[] = [];
  const sql = keyColumns.map((c, i) => `${quote(c.name)} = ${keyValue(c, values[i], params)}`).join(' AND ');
  return { sql, params };
}

/** A count or a position, written into the text of a statement: only a whole number gets through. */
export function mysqlInt(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(tr('Not a position or a count: {0}', n));
  return String(n);
}

// ---- writes ---------------------------------------------------------------------------------------------------------------

/**
 * What a boolean column is written as: the digit. The viewer says `true` and `false` (or what it read, `1` and `0`), and neither
 * `'true'` for a tinyint nor `'1'` for a bit (the character, not the number) would be accepted.
 */
export function mysqlBooleanValue(text: string): string {
  const t = text.trim().toLowerCase();
  return t === 'true' || t === 't' ? '1' : t === 'false' || t === 'f' ? '0' : text;
}

// ---- query results --------------------------------------------------------------------------------------------------------

/** What the driver says about a column of a result set. */
export interface MysqlField {
  name: string;
  columnType: number;
  flags: number;
  /** The collation's number; 63 is `binary`. */
  characterSet: number;
  /** In bytes for strings (four to a character in utf8mb4), digits and sign for numbers. */
  columnLength: number;
  decimals: number;
}

const UNSIGNED_FLAG = 32;
const ENUM_FLAG = 256;
const SET_FLAG = 2048;
const BINARY_CHARSET = 63;

/** The type a column of a result set has, written as a column definition would, and the kind the viewer draws it by. */
export function mysqlFieldColumn(f: MysqlField): ColumnInfo {
  const unsigned = (f.flags & UNSIGNED_FLAG) !== 0 ? ' unsigned' : '';
  const binary = f.characterSet === BINARY_CHARSET;
  const fraction = f.decimals > 0 && f.decimals < 31 ? `(${f.decimals})` : '';
  let typeName: string;
  let type: string;
  switch (f.columnType) {
    case 1:
      typeName = 'tinyint';
      type = f.columnLength === 1 ? 'tinyint(1)' : `tinyint${unsigned}`;
      break;
    case 2:
      typeName = 'smallint';
      type = `smallint${unsigned}`;
      break;
    case 9:
      typeName = 'mediumint';
      type = `mediumint${unsigned}`;
      break;
    case 3:
      typeName = 'int';
      type = `int${unsigned}`;
      break;
    case 8:
      typeName = 'bigint';
      type = `bigint${unsigned}`;
      break;
    case 4:
      typeName = type = 'float';
      break;
    case 5:
      typeName = type = 'double';
      break;
    case 0:
    case 246: {
      typeName = 'decimal';
      // the length counts the sign and the point
      type = `decimal(${f.columnLength - (unsigned === '' ? 1 : 0) - (f.decimals > 0 ? 1 : 0)},${f.decimals})${unsigned}`;
      break;
    }
    case 7:
    case 17:
      typeName = 'timestamp';
      type = `timestamp${fraction}`;
      break;
    case 12:
    case 18:
      typeName = 'datetime';
      type = `datetime${fraction}`;
      break;
    case 10:
    case 14:
      typeName = type = 'date';
      break;
    case 11:
    case 19:
      typeName = 'time';
      type = `time${fraction}`;
      break;
    case 13:
      typeName = type = 'year';
      break;
    case 16:
      typeName = 'bit';
      type = `bit(${f.columnLength})`;
      break;
    case 245:
      typeName = type = 'json';
      break;
    case 255:
      typeName = type = 'geometry';
      break;
    case 242:
      typeName = type = 'vector';
      break;
    case 247:
      typeName = type = 'enum';
      break;
    case 248:
      typeName = type = 'set';
      break;
    case 249:
    case 250:
    case 251:
    case 252: {
      // tiny, plain, medium and long: told apart by the size (in bytes, which a text column multiplies by the longest character)
      const size = binary ? f.columnLength : f.columnLength / 4;
      const kind = size <= 255 ? 'tiny' : size <= 65_535 ? '' : size <= 16_777_215 ? 'medium' : 'long';
      typeName = type = `${kind}${binary ? 'blob' : 'text'}`;
      break;
    }
    case 15:
    case 253:
      typeName = type = binary ? 'varbinary' : 'varchar';
      break;
    case 254:
      typeName = type = f.flags & ENUM_FLAG ? 'enum' : f.flags & SET_FLAG ? 'set' : binary ? 'binary' : 'char';
      break;
    default:
      typeName = type = 'unknown';
  }
  return { name: f.name, type, nullable: true, isKey: false, kind: mysqlKind(typeName, type) };
}

/** The text of a value of a result set that the driver gave as bytes: hex in upper case (a bit of width 1 is a flag, `1` or `0`). */
export function bytesText(bytes: Buffer, bitFlag: boolean): string {
  return bitFlag ? String(bytes[0] ?? 0) : `0x${bytes.toString('hex').toUpperCase()}`;
}
