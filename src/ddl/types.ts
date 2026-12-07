// Data types as the table designer deals with them: the ones it suggests, and how a change from one to another is judged
// (does it keep every value, can the server do it in place). Pure: no VS Code.
import type { Dialect } from '../sql/tokenize.ts';

/** What the designer offers in the type box; any other text is accepted, the server is the judge. */
export const SUGGESTED_TYPES: Record<Dialect, readonly string[]> = {
  pg: [
    'smallint', 'integer', 'bigint', 'numeric(18,2)', 'real', 'double precision', 'money', 'boolean', 'text', 'character varying(255)', 'character(1)', 'uuid',
    'date', 'time without time zone', 'timestamp without time zone', 'timestamp with time zone', 'interval', 'bytea', 'json', 'jsonb', 'xml', 'inet', 'cidr',
    'macaddr', 'integer[]', 'text[]', 'citext', 'smallserial', 'serial', 'bigserial',
  ],
  mssql: [
    'tinyint', 'smallint', 'int', 'bigint', 'decimal(18,2)', 'numeric(18,2)', 'float', 'real', 'money', 'smallmoney', 'bit', 'nvarchar(255)', 'nvarchar(max)', 'varchar(255)',
    'varchar(max)', 'nchar(10)', 'char(10)', 'uniqueidentifier', 'date', 'time(7)', 'datetime2(7)', 'datetime', 'smalldatetime', 'datetimeoffset(7)', 'varbinary(max)',
    'varbinary(255)', 'binary(16)', 'xml', 'sql_variant', 'rowversion',
  ],
  mysql: [
    'tinyint', 'smallint', 'mediumint', 'int', 'bigint', 'int unsigned', 'bigint unsigned', 'decimal(18,2)', 'float', 'double', 'bit(1)', 'tinyint(1)', 'varchar(255)', 'char(10)',
    'tinytext', 'text', 'mediumtext', 'longtext', 'date', 'time', 'datetime', 'datetime(6)', 'timestamp', 'timestamp(6)', 'year', 'json', 'enum(\'a\',\'b\')', 'set(\'a\',\'b\')',
    'binary(16)', 'varbinary(255)', 'blob', 'mediumblob', 'longblob',
  ],
  sqlite: ['INTEGER', 'TEXT', 'REAL', 'NUMERIC', 'BLOB', 'BOOLEAN', 'DATE', 'DATETIME', 'VARCHAR(255)', 'DECIMAL(10,2)', 'JSON'],
  oracle: [
    'NUMBER', 'NUMBER(10)', 'NUMBER(18,2)', 'INTEGER', 'FLOAT', 'BINARY_FLOAT', 'BINARY_DOUBLE', 'VARCHAR2(255 CHAR)', 'NVARCHAR2(255)', 'CHAR(10 CHAR)', 'NCHAR(10)', 'CLOB', 'NCLOB',
    'DATE', 'TIMESTAMP(6)', 'TIMESTAMP(6) WITH TIME ZONE', 'TIMESTAMP(6) WITH LOCAL TIME ZONE', 'INTERVAL DAY(2) TO SECOND(6)', 'INTERVAL YEAR(2) TO MONTH', 'RAW(16)', 'BLOB', 'JSON', 'BOOLEAN',
  ],
};

// The names a type goes by, to the one the server writes back (what the catalog says), so that `int` and `integer` are one type.
const PG_ALIASES: Record<string, string> = {
  int: 'integer', int4: 'integer', int2: 'smallint', int8: 'bigint', float4: 'real', float8: 'double precision', bool: 'boolean', decimal: 'numeric',
  varchar: 'character varying', char: 'character', bpchar: 'character', timestamptz: 'timestamp with time zone', timetz: 'time with time zone',
  timestamp: 'timestamp without time zone', time: 'time without time zone', varbit: 'bit varying',
};
const MSSQL_ALIASES: Record<string, string> = {
  integer: 'int', dec: 'decimal', 'double precision': 'float', 'character varying': 'varchar', 'char varying': 'varchar', character: 'char',
  'national character varying': 'nvarchar', 'national char varying': 'nvarchar', 'national character': 'nchar', 'national char': 'nchar', timestamp: 'rowversion',
};
const MYSQL_ALIASES: Record<string, string> = {
  integer: 'int', int1: 'tinyint', int2: 'smallint', int3: 'mediumint', int4: 'int', int8: 'bigint', dec: 'decimal', numeric: 'decimal', fixed: 'decimal', real: 'double',
  'double precision': 'double', float4: 'float', float8: 'double', bool: 'tinyint', boolean: 'tinyint', 'character varying': 'varchar', character: 'char', 'national varchar': 'varchar',
  'national char': 'char', nchar: 'char', nvarchar: 'varchar', 'integer unsigned': 'int unsigned', 'dec unsigned': 'decimal unsigned', 'numeric unsigned': 'decimal unsigned',
  'bool unsigned': 'tinyint unsigned',
};
const ORACLE_ALIASES: Record<string, string> = {
  int: 'integer', smallint: 'integer', dec: 'number', decimal: 'number', numeric: 'number', 'double precision': 'float', real: 'float', varchar: 'varchar2', 'character varying': 'varchar2',
  character: 'char', 'national character varying': 'nvarchar2', 'national char varying': 'nvarchar2', 'nchar varying': 'nvarchar2', 'national character': 'nchar', 'national char': 'nchar',
  'long varchar': 'long', 'timestamp with time zone': 'timestamp with time zone',
};
const SQLITE_ALIASES: Record<string, string> = { int: 'integer', 'character varying': 'varchar', bool: 'boolean' };
const ALIASES: Record<Dialect, Record<string, string>> = { pg: PG_ALIASES, mssql: MSSQL_ALIASES, mysql: MYSQL_ALIASES, sqlite: SQLITE_ALIASES, oracle: ORACLE_ALIASES };

export interface ParsedType {
  /** Lower case, one space between words, aliases replaced. */
  base: string;
  /** What is in the parentheses, split at commas (`max` stays a word); empty when there are none. */
  args: string[];
  /** The array brackets, if any. */
  suffix: string;
}

export function parseType(dialect: Dialect, type: string): ParsedType {
  let text = type.trim().replace(/\s+/g, ' ').toLowerCase();
  const arrays = dialect === 'pg' ? /(\[\d*\])+$/.exec(text) : null;
  const suffix = arrays ? arrays[0] : '';
  if (arrays) text = text.slice(0, arrays.index).trim();
  let args: string[] = [];
  // enum('a','b') and set(...) hold strings, which may have commas and parentheses in them: they are kept whole
  const open = text.indexOf('(');
  const close = open < 0 ? -1 : /^(enum|set)\(/.test(text) ? text.lastIndexOf(')') : text.indexOf(')', open);
  if (open >= 0 && close > open) {
    args = /^(enum|set)\(/.test(text) ? [text.slice(open + 1, close).trim()] : text.slice(open + 1, close).split(',').map((a) => a.trim());
    // `timestamp(3) with time zone`: the words after the parentheses are part of the name
    text = `${text.slice(0, open)} ${text.slice(close + 1)}`.replace(/\s+/g, ' ').trim();
  }
  return { base: ALIASES[dialect][text] ?? text, args, suffix };
}

// Sizes the server fills in when none is written.
const DEFAULT_ARGS: Record<Dialect, Record<string, string[]>> = {
  pg: { character: ['1'], bit: ['1'] },
  mssql: { varchar: ['1'], nvarchar: ['1'], char: ['1'], nchar: ['1'], varbinary: ['1'], binary: ['1'], datetime2: ['7'], datetimeoffset: ['7'], time: ['7'], float: ['53'], decimal: ['18', '0'], numeric: ['18', '0'] },
  mysql: { char: ['1'], binary: ['1'], bit: ['1'], decimal: ['10', '0'], 'decimal unsigned': ['10', '0'], datetime: ['0'], timestamp: ['0'], time: ['0'] },
  sqlite: {},
  oracle: { char: ['1'], nchar: ['1'], timestamp: ['6'], 'timestamp with time zone': ['6'], 'timestamp with local time zone': ['6'] },
};

/** MySQL's display width of a whole number (`int(11)`) says nothing about the numbers it holds (and is gone from 8.0.19): it is not part of the type. `tinyint(1)` is how a boolean is written. */
const hasDisplayWidth = (dialect: Dialect, base: string): boolean => dialect === 'mysql' && /^(smallint|mediumint|int|bigint)( unsigned)?$/.test(base);

/** The type written one way, whatever it was typed as: what two spellings of the same type have in common. */
export function canonicalType(dialect: Dialect, type: string): string {
  const { base, args: written, suffix } = parseType(dialect, type);
  const args = hasDisplayWidth(dialect, base) ? [] : written;
  const sized = args.length > 0 ? args : (DEFAULT_ARGS[dialect][base] ?? []);
  return `${base}${sized.length > 0 ? `(${sized.join(',')})` : ''}${suffix}`;
}

export type TypeChange = 'same' | 'widening' | 'other';

const INTEGERS: Record<Dialect, string[]> = {
  pg: ['smallint', 'integer', 'bigint'],
  mssql: ['tinyint', 'smallint', 'int', 'bigint'],
  mysql: ['tinyint', 'smallint', 'mediumint', 'int', 'bigint'],
  sqlite: ['integer'],
  oracle: ['integer'],
};
const PG_TEXTS = ['character', 'character varying', 'text'];
const MSSQL_TEXTS = ['char', 'varchar', 'nchar', 'nvarchar'];
const MYSQL_TEXTS = ['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext'];
const ORACLE_TEXTS = ['char', 'varchar2', 'nchar', 'nvarchar2'];
const TEXTS: Record<Dialect, string[]> = { pg: PG_TEXTS, mssql: MSSQL_TEXTS, mysql: MYSQL_TEXTS, sqlite: [], oracle: ORACLE_TEXTS };
/** How many characters the text types without a length in parentheses hold. */
const MYSQL_TEXT_SIZES: Record<string, number> = { tinytext: 255, text: 65_535, mediumtext: 16_777_215, longtext: 4_294_967_295 };

/** The number in a length or precision: `max` is as much as there is, and Oracle's `40 char` is 40. */
const count = (arg: string | undefined): number => (arg === 'max' ? Number.POSITIVE_INFINITY : Number.parseInt(arg ?? '', 10));

/** How many characters a text type holds; no limit is infinity. */
function textSize(dialect: Dialect, type: ParsedType): number {
  if (type.base === 'text' && dialect === 'pg') return Number.POSITIVE_INFINITY;
  if (dialect === 'mysql' && MYSQL_TEXT_SIZES[type.base] !== undefined) return MYSQL_TEXT_SIZES[type.base];
  if (type.args.length > 0) return count(type.args[0]);
  return dialect === 'pg' && type.base === 'character varying' ? Number.POSITIVE_INFINITY : 1;
}

/** SQLite gives a column the affinity its declared type's name says (https://www.sqlite.org/datatype3.html, section 3.1). */
export function sqliteAffinity(type: string): 'integer' | 'text' | 'blob' | 'real' | 'numeric' {
  const t = type.toUpperCase();
  if (t.includes('INT')) return 'integer';
  if (/CHAR|CLOB|TEXT/.test(t)) return 'text';
  if (t.includes('BLOB') || t.trim() === '') return 'blob';
  if (/REAL|FLOA|DOUB/.test(t)) return 'real';
  return 'numeric';
}

/**
 * Whether the values of the old type all fit in the new one, as far as that can be said from the names and sizes alone:
 * `widening` loses nothing; `other` may lose something, or fail on some value (the server decides, by the data there is).
 */
export function typeChange(dialect: Dialect, from: string, to: string): TypeChange {
  if (canonicalType(dialect, from) === canonicalType(dialect, to)) return 'same';
  if (dialect === 'sqlite') return sqliteAffinity(from) === sqliteAffinity(to) ? 'widening' : 'other';
  const a = parseType(dialect, from);
  const b = parseType(dialect, to);
  if (a.suffix !== b.suffix) return 'other';

  // MySQL: `int unsigned` and `int` are not the same numbers, so they are only compared with their own kind
  const unsignedA = dialect === 'mysql' && a.base.endsWith(' unsigned');
  const unsignedB = dialect === 'mysql' && b.base.endsWith(' unsigned');
  const baseA = unsignedA ? a.base.slice(0, -' unsigned'.length) : a.base;
  const baseB = unsignedB ? b.base.slice(0, -' unsigned'.length) : b.base;

  const ints = INTEGERS[dialect];
  if (ints.includes(baseA) && ints.includes(baseB)) {
    if (unsignedA !== unsignedB) return 'other';
    return ints.indexOf(baseB) > ints.indexOf(baseA) ? 'widening' : 'other';
  }

  if (a.base === b.base && ['numeric', 'decimal', 'number', 'decimal unsigned'].includes(a.base)) {
    if (a.args.length === 0 && (dialect === 'pg' || dialect === 'oracle')) return 'other'; // unconstrained, and the new one is not
    if (b.args.length === 0 && (dialect === 'pg' || dialect === 'oracle')) return 'widening';
    const [p1 = 18, s1 = 0] = (a.args.length > 0 ? a.args : ['18', '0']).map(Number);
    const [p2 = 18, s2 = 0] = (b.args.length > 0 ? b.args : ['18', '0']).map(Number);
    return s2 >= s1 && p2 - s2 >= p1 - s1 ? 'widening' : 'other';
  }

  const texts = TEXTS[dialect];
  if (texts.includes(a.base) && texts.includes(b.base)) {
    if (textSize(dialect, b) < textSize(dialect, a)) return 'other';
    if (dialect === 'pg' || dialect === 'mysql') return texts.indexOf(b.base) >= texts.indexOf(a.base) ? 'widening' : 'other';
    if (dialect === 'oracle') {
      // a fixed length may become a variable one and a narrow character set a wide one, and nothing the other way
      const unicode = (t: ParsedType): boolean => t.base.startsWith('n');
      const variable = (t: ParsedType): boolean => t.base.endsWith('varchar2');
      const bytes = (t: ParsedType): boolean => /byte$/.test(t.args[0] ?? '');
      return (!unicode(a) || unicode(b)) && (variable(b) || !variable(a)) && (!bytes(b) || bytes(a)) ? 'widening' : 'other';
    }
    // SQL Server: a fixed length may become a variable one, a narrow character set a wide one, and nothing the other way
    const unicode = (t: ParsedType): boolean => t.base.startsWith('n');
    const variable = (t: ParsedType): boolean => t.base.endsWith('varchar');
    return (!unicode(a) || unicode(b)) && (variable(b) || !variable(a)) ? 'widening' : 'other';
  }

  if (a.base === b.base && a.args.length <= 1 && b.args.length <= 1 && (a.args.length === 1 || b.args.length === 1)) {
    // lengths and precisions of one type (datetime2(3) to datetime2(7), varbinary(10) to varbinary(max), bit(4) to bit(8))
    const unlimited = dialect === 'pg' ? 'max' : '1';
    return count(b.args[0] ?? unlimited) >= count(a.args[0] ?? unlimited) ? 'widening' : 'other';
  }

  if (dialect === 'pg') {
    if (a.base === 'real' && b.base === 'double precision') return 'widening';
    if (a.base === 'date' && b.base.startsWith('timestamp')) return 'widening';
  } else if (dialect === 'mssql') {
    if (a.base === 'real' && b.base === 'float') return 'widening';
    if (['date', 'smalldatetime', 'datetime'].includes(a.base) && ['datetime2', 'datetimeoffset'].includes(b.base)) return 'widening';
  } else if (dialect === 'mysql') {
    if (a.base === 'float' && b.base === 'double') return 'widening';
    if (a.base === 'date' && ['datetime', 'timestamp'].includes(b.base)) return 'widening';
  } else if (dialect === 'oracle') {
    if (a.base === 'binary_float' && b.base === 'binary_double') return 'widening';
    if (a.base === 'date' && b.base.startsWith('timestamp')) return 'widening';
  }
  return 'other';
}

const VARIABLE_LENGTH = new Set(['varchar', 'nvarchar', 'varbinary']);

/**
 * SQL Server lengthens a variable-length column in place, whatever indexes and constraints are on it; no other change of type gets
 * that, and neither does the change to or from (max), which is another kind of column.
 */
export function lengthensInPlace(from: string, to: string): boolean {
  const a = parseType('mssql', from);
  const b = parseType('mssql', to);
  if (a.base !== b.base || !VARIABLE_LENGTH.has(a.base) || a.args.length !== 1 || b.args.length !== 1) return false;
  if ((a.args[0] === 'max') !== (b.args[0] === 'max')) return false;
  return count(b.args[0]) >= count(a.args[0]);
}

/** Types that fill a column with a sequence by themselves: PostgreSQL's `serial` family. They are only a way to write a new column. */
export const isSerialType = (type: string): boolean => /^(small|big)?serial$/i.test(type.trim());

/** Types an identity (or auto-increment) column can have. */
export function canBeIdentity(dialect: Dialect, type: string): boolean {
  const { base, args } = parseType(dialect, type);
  if (INTEGERS[dialect].includes(base.replace(/ unsigned$/, ''))) return true;
  if (dialect === 'mssql') return ['decimal', 'numeric'].includes(base) && (args[1] ?? '0') === '0';
  // an Oracle identity is a number: any NUMBER will do (the catalog says INTEGER as NUMBER(38))
  if (dialect === 'oracle') return base === 'number' && (args[1] ?? '0') === '0';
  // SQLite counts for INTEGER PRIMARY KEY only
  if (dialect === 'sqlite') return base === 'integer';
  return false;
}
