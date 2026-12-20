import { tr } from '../shared/translate.ts';
// SQLite's share of the SQL fragments and the type mapping: pure functions, so they can be tested without a database. SQLite is
// dynamically typed: a column has a declared type (any text) that only gives it an "affinity", and each value has a storage class of
// its own. So the viewer's kind comes from the declared type, and what a cell looks like from the value it holds.
import { tokenize, upper } from '../sql/tokenize.ts';
import type { Cell } from '../shared/codec.ts';
import type { ColumnInfo, TypeKind, WriteOp, WriteValue } from './protocol.ts';
import { quoteSqlite } from './sql.ts';

export type Affinity = 'integer' | 'text' | 'blob' | 'real' | 'numeric';

/** SQLite's own rules (https://www.sqlite.org/datatype3.html#determination_of_column_affinity), in its order. */
export function sqliteAffinity(declared: string): Affinity {
  const t = declared.toUpperCase();
  if (t.includes('INT')) return 'integer';
  if (/CHAR|CLOB|TEXT/.test(t)) return 'text';
  if (t.trim() === '' || t.includes('BLOB')) return 'blob';
  if (/REAL|FLOA|DOUB/.test(t)) return 'real';
  return 'numeric';
}

/** How the viewer aligns and formats a column, from the type it was declared with. */
export function sqliteKind(declared: string): TypeKind {
  const t = declared.toUpperCase();
  if (t.includes('BOOL')) return 'boolean';
  if (t.includes('JSON')) return 'json';
  if (/UUID|GUID/.test(t)) return 'uuid';
  switch (sqliteAffinity(declared)) {
    case 'integer':
    case 'real':
      return 'number';
    case 'blob':
      return t.includes('BLOB') ? 'binary' : 'text';
    case 'text':
      return 'text';
    default:
      if (/DATE|TIME/.test(t)) return 'datetime';
      return /NUM|DEC|MONEY|FIXED/.test(t) ? 'number' : 'text';
  }
}

/** The declared type as a column definition writes it: one line, single spaces. */
export const sqliteTypeDisplay = (declared: string): string => declared.trim().replace(/\s+/g, ' ');

/** The storage class of a value the driver read, as `typeof()` names it in SQL. */
export function storageClass(value: RawLike): string | null {
  if (value === null || value === undefined) return null;
  switch (typeof value) {
    case 'bigint':
      return 'integer';
    case 'number':
      return 'real';
    case 'string':
      return 'text';
    default:
      return 'blob';
  }
}

type RawLike = string | number | bigint | Uint8Array | null | undefined;

/** What a column holding values of this storage class is, for a result column that is not a column of a table. */
export const kindOfClass = (cls: string | null): TypeKind => (cls === 'integer' || cls === 'real' ? 'number' : cls === 'blob' ? 'binary' : 'text');

// ---- how a value reads --------------------------------------------------------------------------------------------------------

/**
 * A REAL as text, the way SQLite prints one (`1.0`, `1.0e+22`, `0.1`): the digits that round-trip and no more, in the layout of
 * printf's %g with a point always there. (Used for what a query gives back; the select list of a table is written by SQLite itself.)
 */
export function formatReal(v: number): string {
  if (Number.isNaN(v)) return 'NaN';
  if (!Number.isFinite(v)) return v < 0 ? '-Inf' : 'Inf';
  if (v === 0) return '0.0';
  // the shortest digits that read back as the same number, whose count is also what %g would have been asked for (15 at least)
  const [mantissa, exponent] = Math.abs(v).toExponential().split('e');
  const digits = mantissa.replace('.', '');
  const x = Number(exponent);
  const sign = v < 0 ? '-' : '';
  if (x < -4 || x >= Math.max(15, digits.length)) return `${sign}${digits[0]}.${digits.slice(1) || '0'}e${x < 0 ? '-' : '+'}${String(Math.abs(x)).padStart(2, '0')}`;
  if (x >= 0) return `${sign}${digits.slice(0, x + 1).padEnd(x + 1, '0')}.${digits.slice(x + 1) || '0'}`;
  return `${sign}0.${'0'.repeat(-x - 1)}${digits}`;
}

/** `0xCAFE`: bytes as SQL Server writes them (the viewer reads `\x` too), upper case. */
export const hexText = (bytes: Uint8Array): string => `0x${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex').toUpperCase()}`;

/** A value the driver read, as the cell the viewer shows: integers exact, reals shortest, bytes as hex. */
export function formatCell(value: unknown): Cell {
  if (value === null || value === undefined) return null;
  switch (typeof value) {
    case 'string':
      return value;
    case 'bigint':
      return value.toString();
    case 'number':
      return formatReal(value);
    default:
      return value instanceof Uint8Array ? hexText(value) : String(value);
  }
}

// ---- the select list ----------------------------------------------------------------------------------------------------------

/**
 * A REAL as text, by SQLite: the fewest digits (15, 16 or 17) that read back as the same number. This is what the select list
 * shows and what an edited cell is compared with, so the two always say the same thing.
 */
const realText = (q: string): string =>
  `CASE WHEN CAST(printf('%!.15g', ${q}) AS REAL) = ${q} THEN printf('%!.15g', ${q}) WHEN CAST(printf('%!.16g', ${q}) AS REAL) = ${q} THEN printf('%!.16g', ${q}) ELSE printf('%!.17g', ${q}) END`;

/**
 * What the server sends for a column, as an expression (no alias): every value as text, whatever its storage class. Text longer than
 * `cap` is read as `cap + 1` characters (which is how the viewer knows it was cut) and bytes as the hex of `cap / 2 + 1` of them, so
 * nothing bigger ever travels. A column can hold any class (the declared type is only a hint), so the class of each value decides.
 * It is also how an edited cell's original value is compared when saving.
 */
export function sqliteValueExpr(column: Pick<ColumnInfo, 'name'>, cap: number): string {
  const q = quoteSqlite(column.name);
  return `CASE typeof(${q}) WHEN 'text' THEN substr(${q}, 1, ${cap + 1}) WHEN 'integer' THEN CAST(${q} AS TEXT) WHEN 'real' THEN ${realText(q)} WHEN 'blob' THEN '0x' || hex(substr(${q}, 1, ${Math.floor(cap / 2) + 1})) END`;
}

/** Select-list entry for one column: `sqliteValueExpr` named after the column. */
export const sqliteSelectExpr = (column: Pick<ColumnInfo, 'name'>, cap: number): string => `${sqliteValueExpr(column, cap)} AS ${quoteSqlite(column.name)}`;

/** `(a, b) >= (?, ?)`: rows from a key tuple onwards, in key order. */
export function sqliteKeyPredicate(keyColumns: string[]): string {
  if (keyColumns.length === 1) return `${quoteSqlite(keyColumns[0])} >= ?`;
  return `(${keyColumns.map(quoteSqlite).join(', ')}) >= (${keyColumns.map(() => '?').join(', ')})`;
}

export const sqliteKeyEquals = (keyColumns: string[]): string => keyColumns.map((c) => `${quoteSqlite(c)} = ?`).join(' AND ');

// ---- keys ---------------------------------------------------------------------------------------------------------------------

/** A row of `PRAGMA table_xinfo`. */
export interface XInfoRow {
  cid: number;
  name: string;
  /** As declared (empty when the column has no type). */
  type: string;
  notnull: boolean;
  /** The text of the DEFAULT expression. */
  dflt: string | null;
  /** 1-based place in the primary key, 0 for a column that is not in it. */
  pk: number;
  /** 0 normal, 1 hidden column of a virtual table, 2 virtual generated, 3 stored generated. */
  hidden: number;
}

export const parseXInfo = (r: readonly (string | null)[]): XInfoRow => ({
  cid: Number(r[0]),
  name: r[1] as string,
  type: r[2] ?? '',
  notnull: r[3] === '1',
  dflt: r[4],
  pk: Number(r[5]),
  hidden: Number(r[6]),
});

/** A column that is the table's rowid under another name: the only column of the key, declared exactly INTEGER (so not in a WITHOUT ROWID table, which has none). */
export function isRowidAlias(column: XInfoRow, columns: readonly XInfoRow[], withoutRowid: boolean): boolean {
  return !withoutRowid && column.pk === 1 && columns.filter((c) => c.pk > 0).length === 1 && column.type.trim().toUpperCase() === 'INTEGER';
}

/** Generated columns are the database's own: they cannot be written. */
export const isGenerated = (column: XInfoRow): boolean => column.hidden === 2 || column.hidden === 3;

export interface KeyCandidate {
  columns: string[];
  primary: boolean;
  /** A column of it may hold NULL: the key is only one if the table has no NULL in it (SQLite lets a PRIMARY KEY of a rowid table be NULL unless it says NOT NULL). */
  nullable: boolean;
}

/**
 * The keys a table could be found by, best first: the primary key, then the unique indexes that are whole-table and not on
 * expressions, the fewest columns first (`indexes` come in the order SQLite lists them).
 */
export function keyCandidates(columns: readonly XInfoRow[], indexes: readonly { columns: string[] }[], withoutRowid: boolean): KeyCandidate[] {
  const byName = new Map(columns.map((c) => [c.name, c]));
  const nullable = (names: string[]): boolean =>
    names.some((n) => {
      const c = byName.get(n);
      return !c || !(c.notnull || withoutRowid || isRowidAlias(c, columns, withoutRowid));
    });
  const out: KeyCandidate[] = [];
  const primary = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  if (primary.length > 0) out.push({ columns: primary, primary: true, nullable: nullable(primary) });
  const rest = indexes.map((index, order) => ({ index, order })).sort((a, b) => a.index.columns.length - b.index.columns.length || a.order - b.order);
  for (const { index } of rest) out.push({ columns: index.columns, primary: false, nullable: nullable(index.columns) });
  return out;
}

/**
 * Why rows cannot be found by this key from the text a viewer sends back, or undefined when they can. A REAL is parsed from its text by
 * SQLite itself, which is not exact for every digit; bytes (and a column with no declared type, which compares text and numbers as
 * different things) are not what text can say.
 */
export function keyProblem(keyColumns: readonly XInfoRow[]): string | undefined {
  for (const c of keyColumns) {
    const affinity = sqliteAffinity(c.type);
    if (affinity === 'real') return tr('The key column "{0}" is {1}, which cannot identify a row reliably.', c.name, sqliteTypeDisplay(c.type));
    if (affinity === 'blob') return tr('The key column "{0}" {1}, so a row cannot be found by its text.', c.name, c.type.trim() === '' ? tr('has no declared type') : tr('is {0}', sqliteTypeDisplay(c.type)));
  }
  return undefined;
}

// ---- writing ------------------------------------------------------------------------------------------------------------------

const TRUE = /^(true|t)$/i;
const FALSE = /^(false|f)$/i;

/**
 * SQLite stores a BOOLEAN as 0 or 1 and does not know `true` (it would keep the word as text): the words the viewer may send become
 * the numbers (what it shows is the number, so a value read back needs no change).
 */
export function normalizeBooleans(columns: readonly ColumnInfo[], ops: WriteOp[]): WriteOp[] {
  const boolean = new Set(columns.filter((c) => c.kind === 'boolean').map((c) => c.name));
  if (boolean.size === 0) return ops;
  const fix = (column: string, value: WriteValue): WriteValue => (value.t === 'v' && boolean.has(column) ? { t: 'v', v: TRUE.test(value.v.trim()) ? '1' : FALSE.test(value.v.trim()) ? '0' : value.v } : value);
  return ops.map((op) => {
    if (op.type === 'update') return { ...op, cells: op.cells.map((c) => ({ ...c, value: fix(c.column, c.value) })) };
    if (op.type === 'insert') return { ...op, cells: op.cells.map((c) => ({ ...c, value: fix(c.column, c.value) })) };
    return op;
  });
}

// ---- statements ---------------------------------------------------------------------------------------------------------------

export type StatementKind = 'insert' | 'update' | 'delete' | 'select' | 'other';

/** What a statement is, from its first words (a CTE in front of it is looked through): only to know whether to say how many rows it changed. */
export function statementKind(sql: string): StatementKind {
  const tokens = tokenize(sql, 'sqlite');
  let depth = 0;
  let first = true;
  for (const t of tokens) {
    if (t.kind === 'comment') continue;
    if (t.kind === 'punct') {
      const c = sql[t.start];
      if (c === '(') depth++;
      else if (c === ')') depth = Math.max(0, depth - 1);
      continue;
    }
    if (t.kind !== 'word' || depth > 0) continue;
    const word = upper(sql, t);
    if (first) {
      first = false;
      if (word === 'WITH') continue;
      return KINDS[word] ?? 'other';
    }
    if (KINDS[word]) return KINDS[word];
  }
  return 'other';
}

const KINDS: Record<string, StatementKind> = { INSERT: 'insert', REPLACE: 'insert', UPDATE: 'update', DELETE: 'delete', SELECT: 'select', VALUES: 'select' };

/** `INSERT`, `CREATE TABLE`, `DROP INDEX`: what a statement does, in the words of its start (what is said when it has nothing else to say). */
export function commandTag(sql: string): string {
  const words: string[] = [];
  for (const t of tokenize(sql, 'sqlite')) {
    if (t.kind === 'comment') continue;
    if (t.kind !== 'word') break;
    const word = upper(sql, t);
    if (words.length > 0 && TAG_NOISE.has(word)) continue;
    words.push(word);
    if (words.length === 2 || !TAG_TWO.has(words[0])) break;
  }
  return words.join(' ') || 'OK';
}

const TAG_TWO = new Set(['CREATE', 'DROP', 'ALTER']);
const TAG_NOISE = new Set(['TEMP', 'TEMPORARY', 'UNIQUE', 'VIRTUAL']);

/** `2 rows affected`. */
export const affectedText = (n: number): string => tr('{0} {1} affected', n, n === 1 ? tr('row') : tr('rows'));
