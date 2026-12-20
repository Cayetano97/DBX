import { tr } from '../shared/translate.ts';
// SQL fragments, type mapping and text for Oracle Database. Pure functions, so they can be tested without a database.
//
// Thin mode (the only one used: no Oracle Client) formats dates and numbers in JavaScript and ignores NLS settings, and a JS number
// or Date loses digits, so the select list of a table does the formatting: every value is asked of the server as text, written the
// same way whatever the session's NLS_* settings say (the connections set them anyway, see `SESSION_SETTINGS`).
import { tokenize, type Token } from '../sql/tokenize.ts';
import type { ColumnInfo, QueryError, TypeKind } from './protocol.ts';
import { quoteOracle as quote } from './sql.ts';

/**
 * What every connection sets first. Values leave the database as text written by TO_CHAR with explicit formats (so these do not matter
 * for reading), and go back in as text that the server parses with these formats: `2024-02-29`, `2024-02-29 13:45:10.123456` and
 * `2024-02-29 13:45:10.123456 +02:00` are accepted (a missing time, fraction or offset is read as zero or the session's), and a decimal
 * point is the decimal point whatever the server's language says.
 */
export const SESSION_SETTINGS =
  "ALTER SESSION SET NLS_NUMERIC_CHARACTERS = '.,' NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'";

// ---- types --------------------------------------------------------------------------------------------------------------------

/** A column as the Oracle engine sees it: the public info plus what the select list needs. */
export interface OracleColumn extends ColumnInfo {
  /** DATA_TYPE of the catalog: `VARCHAR2`, `NUMBER`, `TIMESTAMP(6) WITH TIME ZONE`, `INTERVAL DAY(2) TO SECOND(6)`; a user type's own name. */
  dataType: string;
  /** Characters for the character types, bytes for RAW (DATA_LENGTH). */
  length: number;
  precision: number | null;
  scale: number | null;
}

/** The type without the sizes inside it: `TIMESTAMP(6) WITH TIME ZONE` is `TIMESTAMP WITH TIME ZONE`. */
export const baseType = (dataType: string): string => dataType.replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim().toUpperCase();

/** The fractional digits of a TIMESTAMP(n). */
const fractionDigits = (dataType: string): number => Number(/\((\d+)\)/.exec(dataType)?.[1] ?? 6);

export function oracleKind(dataType: string): TypeKind {
  switch (baseType(dataType)) {
    case 'NUMBER':
    case 'FLOAT':
    case 'BINARY_FLOAT':
    case 'BINARY_DOUBLE':
      return 'number';
    case 'DATE':
    case 'TIMESTAMP':
    case 'TIMESTAMP WITH TIME ZONE':
    case 'TIMESTAMP WITH LOCAL TIME ZONE':
      return 'datetime';
    case 'RAW':
    case 'LONG RAW':
    case 'BLOB':
    case 'BFILE':
      return 'binary';
    case 'JSON':
      return 'json';
    case 'BOOLEAN':
      return 'boolean';
    default:
      return 'text';
  }
}

export interface CatalogType {
  dataType: string;
  /** DATA_TYPE_OWNER: set for a type somebody defined. */
  typeOwner: string | null;
  dataLength: number;
  charLength: number;
  /** CHAR_USED: `C` for CHAR semantics, `B` for BYTE. */
  charUsed: string | null;
  precision: number | null;
  scale: number | null;
}

/** The type as a column definition writes it: `VARCHAR2(40 CHAR)`, `NUMBER(10,2)`, `TIMESTAMP(6) WITH TIME ZONE`, `RAW(16)`. */
export function oracleTypeDisplay(t: CatalogType): string {
  const base = baseType(t.dataType);
  switch (base) {
    case 'VARCHAR2':
    case 'CHAR':
      return `${base}(${t.charUsed === 'C' ? t.charLength : t.dataLength} ${t.charUsed === 'C' ? 'CHAR' : 'BYTE'})`;
    case 'NVARCHAR2':
    case 'NCHAR':
      return `${base}(${t.charLength})`;
    case 'RAW':
    case 'UROWID':
      return `${base}(${t.dataLength})`;
    case 'NUMBER':
      if (t.precision === null) return t.scale === 0 ? 'NUMBER(*,0)' : 'NUMBER';
      return t.scale ? `NUMBER(${t.precision},${t.scale})` : `NUMBER(${t.precision})`;
    case 'FLOAT':
      return t.precision === null || t.precision === 126 ? 'FLOAT' : `FLOAT(${t.precision})`;
    default:
      // TIMESTAMP(6), INTERVAL DAY(2) TO SECOND(6): the catalog already writes them whole; so do user types, with their owner
      return t.typeOwner !== null && t.typeOwner !== 'SYS' && t.typeOwner !== 'PUBLIC' ? `${quote(t.typeOwner)}.${quote(t.dataType)}` : t.dataType;
  }
}

// ---- values -------------------------------------------------------------------------------------------------------------------

const DATE_MASK = 'YYYY-MM-DD HH24:MI:SS';
const timestampMask = (digits: number): string => (digits > 0 ? `${DATE_MASK}.FF${Math.min(9, digits)}` : DATE_MASK);
/** TO_CHAR(n, 'TM9') writes every digit and never an exponent for numbers of ordinary size, but drops the zero before the point (`.5`). */
const numberText = (q: string): string => String.raw`REGEXP_REPLACE(TO_CHAR(${q}, 'TM9'), '^(-?)\.', '\10.')`;

/** A RAW piece of a BLOB is at most this long in SQL (VARCHAR2 and RAW stop at 4000 and 2000 bytes unless MAX_STRING_SIZE is EXTENDED). */
const RAW_PIECE = 2000;
/** More pieces than this and a BLOB is read whole instead (a select list that long is not worth it). */
const MAX_BLOB_PIECES = 25;

/** Types that have no text form to show; the cell says what is there instead. */
const PLACEHOLDER = (q: string, label: string): string => `CASE WHEN ${q} IS NULL THEN NULL ELSE '(${label.replaceAll("'", "''")})' END`;

/** A BLOB read in pieces of RAW and put together as one CLOB of hex text (DBMS_LOB.SUBSTR cannot return more than 2000 bytes in SQL). */
function blobHex(q: string, bytes: number): string {
  if (bytes <= RAW_PIECE) return `CASE WHEN ${q} IS NULL THEN NULL ELSE '0x' || RAWTOHEX(DBMS_LOB.SUBSTR(${q}, ${bytes}, 1)) END`;
  const pieces: string[] = [];
  for (let at = 1; at <= bytes; at += RAW_PIECE) pieces.push(`TO_CLOB(RAWTOHEX(DBMS_LOB.SUBSTR(${q}, ${Math.min(RAW_PIECE, bytes - at + 1)}, ${at})))`);
  return `CASE WHEN ${q} IS NULL THEN NULL ELSE TO_CLOB('0x') || ${pieces.join(' || ')} END`;
}

/** Whether a BLOB is read whole (the driver hands over the bytes) instead of cut in SQL; true for the caps that need too many pieces. */
export const blobIsWhole = (cap: number): boolean => Math.ceil((Math.floor(cap / 2) + 1) / RAW_PIECE) > MAX_BLOB_PIECES;

/**
 * What the server sends for a column, as an expression (no alias). Oversized values are cut at `cap + 1` characters, which is how the
 * viewer knows it was cut; the expression is also how an edited cell's original value is compared when saving (`oracleCompareExpr`).
 * An empty string is NULL in Oracle, so there is no empty text to show.
 */
export function oracleValueExpr(column: OracleColumn, cap: number): string {
  const q = quote(column.name);
  const base = baseType(column.dataType);
  switch (base) {
    case 'VARCHAR2':
    case 'NVARCHAR2':
    case 'CHAR':
    case 'NCHAR':
      return column.length > cap ? `SUBSTR(${q}, 1, ${cap + 1})` : q;
    case 'CLOB':
    case 'NCLOB':
      return `SUBSTR(${q}, 1, ${cap + 1})`;
    case 'LONG':
    case 'LONG RAW':
      // neither can be cut or compared by SQL: the driver reads the value whole (and `cutLong` shortens it)
      return q;
    case 'NUMBER':
    case 'FLOAT':
      return column.scale === 0 && column.precision !== null ? `TO_CHAR(${q}, 'TM9')` : numberText(q);
    case 'BINARY_FLOAT':
    case 'BINARY_DOUBLE':
      return `CASE WHEN ${q} IS NAN THEN 'NaN' WHEN ${q} IS INFINITE THEN CASE WHEN ${q} > 0 THEN 'Infinity' ELSE '-Infinity' END ELSE ${numberText(q)} END`;
    case 'DATE':
      return `TO_CHAR(${q}, '${DATE_MASK}')`;
    case 'TIMESTAMP':
      return `TO_CHAR(${q}, '${timestampMask(fractionDigits(column.dataType))}')`;
    case 'TIMESTAMP WITH TIME ZONE':
      return `TO_CHAR(${q}, '${timestampMask(fractionDigits(column.dataType))} TZH:TZM')`;
    case 'TIMESTAMP WITH LOCAL TIME ZONE':
      // written in the session's time zone, with its offset so that the instant is not in doubt
      return `TO_CHAR(CAST(${q} AS TIMESTAMP WITH TIME ZONE), '${timestampMask(fractionDigits(column.dataType))} TZH:TZM')`;
    case 'INTERVAL YEAR TO MONTH':
    case 'INTERVAL DAY TO SECOND':
      return `TO_CHAR(${q})`;
    case 'RAW':
      return column.length * 2 + 2 > cap ? `CASE WHEN ${q} IS NULL THEN NULL ELSE '0x' || RAWTOHEX(UTL_RAW.SUBSTR(${q}, 1, ${Math.floor(cap / 2) + 1})) END` : `CASE WHEN ${q} IS NULL THEN NULL ELSE '0x' || RAWTOHEX(${q}) END`;
    case 'BLOB':
      return blobIsWhole(cap) ? q : blobHex(q, Math.floor(cap / 2) + 1);
    case 'XMLTYPE':
      return `SUBSTR(XMLSERIALIZE(CONTENT ${q} AS CLOB), 1, ${cap + 1})`;
    case 'JSON':
      return `SUBSTR(JSON_SERIALIZE(${q} RETURNING CLOB), 1, ${cap + 1})`;
    case 'VECTOR':
      return `SUBSTR(VECTOR_SERIALIZE(${q} RETURNING CLOB), 1, ${cap + 1})`;
    case 'BOOLEAN':
      return `CASE WHEN ${q} IS NULL THEN NULL WHEN ${q} THEN 'true' ELSE 'false' END`;
    case 'ROWID':
      return `ROWIDTOCHAR(${q})`;
    case 'UROWID':
      return `TO_CHAR(${q})`;
    default:
      return PLACEHOLDER(q, column.dataType);
  }
}

/** Select-list entry for one column: `oracleValueExpr` named after the column. */
export function oracleSelectExpr(column: OracleColumn, cap: number): string {
  const q = quote(column.name);
  const expr = oracleValueExpr(column, cap);
  return expr === q ? q : `${expr} AS ${q}`;
}

/**
 * The value of a column as it is compared with the text the user started from. Text is the select list's; a CLOB is compared as the
 * VARCHAR2 that SQL allows (4000 characters: a longer text reads as changed, which refuses the save instead of overwriting).
 */
export function oracleCompareExpr(column: OracleColumn, cap: number): string {
  const base = baseType(column.dataType);
  if (base === 'CLOB' || base === 'NCLOB') return `DBMS_LOB.SUBSTR(${quote(column.name)}, ${Math.min(cap + 1, 4000)}, 1)`;
  return oracleValueExpr(column, cap);
}

/** A LONG that was read whole: cut to `cap + 1` characters like every other long value. */
export const cutLong = (value: string | null, cap: number): string | null => (value !== null && value.length > cap ? value.slice(0, cap + 1) : value);

/** Types that are not written through the grid: no way to compare their value as text, or to write it from text. */
const UNWRITABLE = new Set(['LONG', 'LONG RAW', 'BLOB', 'BFILE', 'XMLTYPE', 'VECTOR', 'ROWID', 'UROWID']);
const WRITABLE = new Set([
  'VARCHAR2', 'NVARCHAR2', 'CHAR', 'NCHAR', 'CLOB', 'NCLOB', 'NUMBER', 'FLOAT', 'BINARY_FLOAT', 'BINARY_DOUBLE', 'DATE', 'TIMESTAMP', 'TIMESTAMP WITH TIME ZONE',
  'TIMESTAMP WITH LOCAL TIME ZONE', 'INTERVAL YEAR TO MONTH', 'INTERVAL DAY TO SECOND', 'RAW', 'BOOLEAN', 'JSON',
]);

export const oracleWritable = (column: OracleColumn): boolean => WRITABLE.has(baseType(column.dataType)) && !UNWRITABLE.has(baseType(column.dataType));

// ---- keys ---------------------------------------------------------------------------------------------------------------------

/**
 * Types whose value goes to text and back exactly, in the order the server sorts them: what a key made of them can be found by
 * (`col >= :1` with the text the checkpoint holds). Floats, binary, time zones and LOBs are left out.
 */
const POSITIONABLE = new Set(['VARCHAR2', 'NVARCHAR2', 'CHAR', 'NCHAR', 'NUMBER', 'FLOAT', 'DATE', 'TIMESTAMP']);

export const oraclePositionable = (columns: OracleColumn[]): boolean => columns.every((c) => POSITIONABLE.has(baseType(c.dataType)));

/** A key column as a string that round-trips exactly. */
export function oracleKeyExpr(column: OracleColumn, ref: string): string {
  const q = `${ref}${quote(column.name)}`;
  switch (baseType(column.dataType)) {
    case 'NUMBER':
    case 'FLOAT':
      return numberText(q);
    case 'DATE':
      return `TO_CHAR(${q}, '${DATE_MASK}')`;
    case 'TIMESTAMP':
      return `TO_CHAR(${q}, '${timestampMask(9)}')`;
    default:
      return q;
  }
}

/** `(a > :k0) OR (a = :k0 AND b >= :k1)`: Oracle has no row-value comparison. */
export function oracleKeyPredicate(keyColumns: string[], params: string[]): string {
  const cols = keyColumns.map(quote);
  return cols
    .map((col, i) => {
      const equal = cols.slice(0, i).map((c, j) => `${c} = ${params[j]}`);
      return `(${[...equal, `${col} ${i === cols.length - 1 ? '>=' : '>'} ${params[i]}`].join(' AND ')})`;
    })
    .join(' OR ');
}

export function oracleKeyEquals(keyColumns: string[], params: string[]): string {
  return keyColumns.map((c, i) => `${quote(c)} = ${params[i]}`).join(' AND ');
}

/** `OFFSET :skip ROWS FETCH NEXT :n ROWS ONLY` (12c). */
export const OFFSET_FETCH = 'OFFSET :skip ROWS FETCH NEXT :n ROWS ONLY';

// ---- values of a query ----------------------------------------------------------------------------------------------------------

/** What `getRows` of the driver hands over for the types it does not give as text. */
interface IntervalDS {
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  fseconds: number;
}
interface IntervalYM {
  years: number;
  months: number;
}

const pad = (n: number, width: number): string => String(Math.abs(n)).padStart(width, '0');

function dateParts(d: Date, utc: boolean): string {
  const f = utc
    ? [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()]
    : [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()];
  return `${pad(f[0], 4)}-${pad(f[1], 2)}-${pad(f[2], 2)} ${pad(f[3], 2)}:${pad(f[4], 2)}:${pad(f[5], 2)}`;
}

/** `+02:00` for an offset in minutes east of UTC. */
const offsetText = (minutes: number): string => `${minutes < 0 ? '-' : '+'}${pad(Math.trunc(minutes / 60), 2)}:${pad(minutes % 60, 2)}`;

/** The shortest text that reads back as the same single-precision float. */
function floatText(v: number): string {
  if (!Number.isFinite(v)) return Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity';
  for (let digits = 1; digits <= 9; digits++) {
    const text = v.toPrecision(digits);
    if (Math.fround(Number(text)) === v) return String(Number(text));
  }
  return String(v);
}

/** The driver's text of a NUMBER has no zero before the point (`.5`). */
export const numberCell = (text: string): string => text.replace(/^(-?)\./, '$10.');

/**
 * Turns what the driver hands over for a column of this type into the text the viewer shows. NUMBER arrives as text (see
 * `queryFetchType`), dates as JavaScript dates: a TIMESTAMP keeps the milliseconds the thin driver reads (the digits after them are
 * lost: ask the server with TO_CHAR for more), a TIMESTAMP WITH TIME ZONE is shown at UTC (its own offset is not kept).
 */
export function oracleFormatter(dbTypeName: string, precision: number): (value: unknown) => string | null {
  const type = dbTypeName.toUpperCase();
  return (v) => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string') return type === 'NUMBER' || type === 'FLOAT' ? numberCell(v) : v;
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'number') return type === 'BINARY_FLOAT' ? floatText(v) : Number.isFinite(v) ? String(v) : Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity';
    if (Buffer.isBuffer(v)) return `0x${v.toString('hex').toUpperCase()}`;
    if (v instanceof Date) {
      const ms = pad(v.getMilliseconds(), 3);
      const fraction = type === 'DATE' || precision <= 0 ? '' : `.${precision >= 3 ? ms : ms.slice(0, precision)}`;
      if (type === 'TIMESTAMP WITH TIME ZONE') return `${dateParts(v, true)}${fraction} +00:00`;
      if (type === 'TIMESTAMP WITH LOCAL TIME ZONE') return `${dateParts(v, false)}${fraction} ${offsetText(-v.getTimezoneOffset())}`;
      return `${dateParts(v, false)}${fraction}`;
    }
    if (ArrayBuffer.isView(v)) return `[${Array.from(v as unknown as ArrayLike<number>).join(',')}]`;
    const interval = v as Partial<IntervalDS & IntervalYM>;
    if (interval.years !== undefined || (interval.months !== undefined && interval.days === undefined)) {
      const y = interval.years ?? 0;
      const m = interval.months ?? 0;
      return `${y < 0 || m < 0 ? '-' : '+'}${pad(y, 2)}-${pad(m, 2)}`;
    }
    if (interval.days !== undefined) {
      const negative = [interval.days, interval.hours, interval.minutes, interval.seconds, interval.fseconds].some((n) => (n ?? 0) < 0);
      const ns = Math.abs(interval.fseconds ?? 0);
      return `${negative ? '-' : '+'}${pad(interval.days, 2)} ${pad(interval.hours ?? 0, 2)}:${pad(interval.minutes ?? 0, 2)}:${pad(interval.seconds ?? 0, 2)}.${pad(ns % 1000 === 0 ? ns / 1000 : ns, ns % 1000 === 0 ? 6 : 9)}`;
    }
    return JSON.stringify(v);
  };
}

/** What a result set's column metadata says (the result of a query has no catalog entry), as the column the viewer shows. */
export interface QueryColumnMeta {
  name: string;
  dbTypeName: string;
  byteSize?: number;
  precision?: number;
  scale?: number;
  nullable?: boolean;
}

export function oracleQueryColumn(m: QueryColumnMeta): ColumnInfo {
  const base = m.dbTypeName.toUpperCase();
  let type = base;
  switch (base) {
    case 'VARCHAR2':
    case 'CHAR':
    case 'RAW':
    case 'UROWID':
      type = m.byteSize ? `${base}(${m.byteSize})` : base;
      break;
    case 'NVARCHAR2':
    case 'NCHAR':
      type = m.byteSize ? `${base}(${m.byteSize / 2})` : base;
      break;
    case 'NUMBER':
      // a NUMBER with no precision is reported with scale -127
      type = !m.precision ? (m.scale === 0 ? 'NUMBER(*,0)' : 'NUMBER') : m.scale ? `NUMBER(${m.precision},${m.scale})` : `NUMBER(${m.precision})`;
      break;
    case 'TIMESTAMP':
      type = `TIMESTAMP(${m.precision ?? 6})`;
      break;
    case 'TIMESTAMP WITH TIME ZONE':
      type = `TIMESTAMP(${m.precision ?? 6}) WITH TIME ZONE`;
      break;
    case 'TIMESTAMP WITH LOCAL TIME ZONE':
      type = `TIMESTAMP(${m.precision ?? 6}) WITH LOCAL TIME ZONE`;
      break;
    case 'SYS.XMLTYPE':
      type = 'XMLTYPE';
      break;
  }
  return { name: m.name, type, nullable: m.nullable ?? true, isKey: false, kind: oracleKind(type) };
}

// ---- statements ---------------------------------------------------------------------------------------------------------------

const code = (tokens: Token[], text: string): string[] => tokens.filter((t) => t.kind !== 'comment').map((t) => text.slice(t.start, t.end));

const OBJECTS = new Set(['TABLE', 'VIEW', 'INDEX', 'SEQUENCE', 'SYNONYM', 'TRIGGER', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'TYPE', 'USER', 'ROLE', 'SCHEMA', 'DATABASE', 'DIRECTORY', 'PROFILE', 'CLUSTER', 'CONTEXT', 'SESSION', 'SYSTEM', 'TABLESPACE', 'MATERIALIZED', 'LIBRARY', 'OPERATOR', 'JAVA', 'EDITION']);
const MODIFIERS = new Set(['OR', 'REPLACE', 'EDITIONABLE', 'NONEDITIONABLE', 'UNIQUE', 'BITMAP', 'GLOBAL', 'PRIVATE', 'TEMPORARY', 'FORCE', 'NOFORCE', 'PUBLIC', 'MULTIVALUE', 'SHARING', 'IF', 'NOT', 'EXISTS', 'COMPILE']);

/** Which of the words that start a statement are its name: `CREATE OR REPLACE FUNCTION f` is a FUNCTION, `CREATE UNIQUE INDEX` an INDEX. */
function objectWord(words: string[]): string | undefined {
  for (let i = 1; i < words.length; i++) {
    const w = words[i].toUpperCase();
    if (OBJECTS.has(w)) return w === 'MATERIALIZED' ? 'MATERIALIZED VIEW' : w === 'PACKAGE' && words[i + 1]?.toUpperCase() === 'BODY' ? 'PACKAGE BODY' : w === 'TYPE' && words[i + 1]?.toUpperCase() === 'BODY' ? 'TYPE BODY' : w;
    if (!MODIFIERS.has(w)) return undefined;
  }
  return undefined;
}

export interface StatementInfo {
  /** The first word, upper case (`SELECT`, `UPDATE`, `CREATE`, `BEGIN`...). */
  verb: string;
  /** `CREATE TABLE`, `ALTER SESSION`: the verb and the kind of object, as the command tag. */
  command: string;
  /** Rows are expected back (a query). */
  query: boolean;
  plsql: boolean;
  /** What SQL*Plus says when it is done; `affected` is the number of rows a DML statement changed. */
  message(affected: number | undefined): string | undefined;
}

const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1).toLowerCase()}`;
const rows = (n: number, past: string): string => tr('{0} {1} {2}.', n, n === 1 ? tr('row') : tr('rows'), past);

/** Whether the text is a PL/SQL unit (anonymous block, or CREATE of a stored program): the part that ends with its own `;`. */
export function isPlsql(sql: string): boolean {
  const words = code(tokenize(sql, 'oracle'), sql);
  const first = words[0]?.toUpperCase();
  if (first === 'BEGIN' || first === 'DECLARE') return true;
  if (first !== 'CREATE') return false;
  const kind = objectWord(words);
  return kind === 'PROCEDURE' || kind === 'FUNCTION' || kind === 'PACKAGE' || kind === 'PACKAGE BODY' || kind === 'TRIGGER' || kind === 'TYPE' || kind === 'TYPE BODY';
}

export function describeStatement(sql: string): StatementInfo {
  const words = code(tokenize(sql, 'oracle'), sql);
  const verb = (words[0] ?? '').toUpperCase();
  const plsql = isPlsql(sql);
  const object = objectWord(words);
  const query = verb === 'SELECT' || verb === 'WITH' || verb === '(' || verb === 'VALUES' || verb === 'TABLE';
  const command = object && (verb === 'CREATE' || verb === 'ALTER' || verb === 'DROP' || verb === 'TRUNCATE' || verb === 'ANALYZE' || verb === 'RENAME' || verb === 'COMMENT') ? `${verb} ${object}` : verb;
  const message = (affected: number | undefined): string | undefined => {
    switch (verb) {
      case 'INSERT':
        return affected === undefined ? undefined : rows(affected, tr('created'));
      case 'UPDATE':
        return affected === undefined ? undefined : rows(affected, tr('updated'));
      case 'DELETE':
        return affected === undefined ? undefined : rows(affected, tr('deleted'));
      case 'MERGE':
        return affected === undefined ? undefined : rows(affected, tr('merged'));
      case 'COMMIT':
        return tr('Commit complete.');
      case 'ROLLBACK':
        return words[1]?.toUpperCase() === 'TO' ? tr('Rollback to savepoint complete.') : tr('Rollback complete.');
      case 'SAVEPOINT':
        return tr('Savepoint created.');
      case 'GRANT':
        return tr('Grant succeeded.');
      case 'REVOKE':
        return tr('Revoke succeeded.');
      case 'BEGIN':
      case 'DECLARE':
        return tr('PL/SQL procedure successfully completed.');
      case 'CALL':
        return tr('Call completed.');
      case 'EXPLAIN':
        return tr('Explained.');
      case 'LOCK':
        return tr('Table(s) Locked.');
      case 'SET':
        return words[1]?.toUpperCase() === 'TRANSACTION' ? tr('Transaction set.') : undefined;
      case 'FLASHBACK':
        return tr('Flashback complete.');
      case 'PURGE':
        return tr('Purge complete.');
      case 'CREATE':
      case 'ALTER':
      case 'DROP':
      case 'TRUNCATE':
      case 'ANALYZE':
      case 'RENAME':
      case 'COMMENT': {
        const past = { CREATE: 'created', ALTER: 'altered', DROP: 'dropped', TRUNCATE: 'truncated', ANALYZE: 'analyzed', RENAME: 'renamed', COMMENT: 'created' }[verb]!;
        // the words say what it was: CREATE ... TABLE, DROP ... MATERIALIZED VIEW; a verb with no object it knows is just "done"
        return object ? tr('{0} {1}.', sentence(verb === 'COMMENT' ? 'Comment' : object), tr(past)) : tr('{0} complete.', sentence(verb));
      }
      default:
        return undefined;
    }
  };
  return { verb, command, query, plsql, message };
}

/**
 * The text that is sent for a unit: the splitter leaves plain statements without their `;` and PL/SQL units with theirs, but a unit that
 * comes from elsewhere (the table designer) may have either wrong, and Oracle refuses a plain statement that ends with `;` (ORA-00911).
 */
export function prepareUnit(sql: string): string {
  let text = sql.trim();
  if (text.endsWith('\n/')) text = text.slice(0, -2).trimEnd();
  if (!isPlsql(text)) while (text.endsWith(';')) text = text.slice(0, -1).trimEnd();
  return text;
}

export interface CompileTarget {
  /** The ALL_ERRORS type: `PROCEDURE`, `PACKAGE BODY`... */
  type: string;
  owner?: string;
  name: string;
}

const nameOf = (word: string): string => (word.startsWith('"') ? word.slice(1, -1).replaceAll('""', '"') : word.toUpperCase());

/** What a CREATE of a stored program creates, for asking the server what was wrong with it afterwards. */
export function compileTarget(sql: string): CompileTarget | undefined {
  const tokens = tokenize(sql, 'oracle').filter((t) => t.kind !== 'comment');
  const words = tokens.map((t) => sql.slice(t.start, t.end));
  if (words[0]?.toUpperCase() !== 'CREATE') return undefined;
  const type = objectWord(words);
  if (!type || !['PROCEDURE', 'FUNCTION', 'PACKAGE', 'PACKAGE BODY', 'TRIGGER', 'TYPE', 'TYPE BODY', 'VIEW'].includes(type)) return undefined;
  let i = words.findIndex((w, at) => at > 0 && w.toUpperCase() === (type.endsWith('BODY') ? 'BODY' : type));
  if (i === -1) return undefined;
  i++;
  const first = words[i];
  if (first === undefined || !(tokens[i].kind === 'word' || tokens[i].kind === 'quoted')) return undefined;
  if (words[i + 1] === '.' && words[i + 2] !== undefined) return { type, owner: nameOf(first), name: nameOf(words[i + 2]) };
  return { type, name: nameOf(first) };
}

// ---- errors -------------------------------------------------------------------------------------------------------------------

interface DriverError extends Error {
  code?: string;
  errorNum?: number;
  offset?: number;
}

/** `ORA-00942: table or view does not exist` as the fields the editor shows; `offset` of the driver is 0-based. */
export function toOracleQueryError(err: unknown): QueryError {
  const e = err as DriverError;
  const message = e instanceof Error ? e.message : String(err);
  // the driver appends a link to the documentation on its own line
  const text = message.replace(/\nHelp: https?:\/\/\S+\s*$/, '');
  const offset = typeof e.offset === 'number' && e.offset > 0 ? e.offset + 1 : undefined;
  return { message: text, code: e.code ?? (e.errorNum !== undefined ? `ORA-${String(e.errorNum).padStart(5, '0')}` : undefined), position: offset };
}

/** The user chose Cancel: ORA-01013. */
export const isCancelled = (err: unknown): boolean => (err as DriverError).errorNum === 1013;

/** What is left of a connection when the server or the network ended it (the thin driver's own codes, and the server's disconnects). */
export const isConnectionLost = (err: unknown): boolean => {
  const e = err as DriverError;
  return /^(NJS-500|NJS-501|NJS-503|DPI-1010|DPI-1080|ORA-03113|ORA-03114|ORA-03135|ORA-12537|ORA-12547|ORA-00028|ORA-01012)/.test(e.code ?? '') || /connection (was )?closed|ECONNRESET|EPIPE/i.test(e instanceof Error ? e.message : '');
};
