import { tr } from '../shared/translate.ts';
// Turns the changes a user made into statements: parameterized for the database, and as plain text for the preview.
// Pure, so it is tested without a database; the engines only execute what comes out of here.
import { commentLine, dialectInfo, paramMarker, quoteIdent } from '../sql/dialect.ts';
import type { ColumnInfo, ColumnWrite, EngineKind, WriteOp, WriteValue } from './protocol.ts';
import { mssqlKeyIsVarchar, mssqlValueExpr, type MssqlColumn } from './sql.ts';

export interface StmtParam {
  /** SQL Server parameter type (varchar keys must stay varchar to keep the index usable); PostgreSQL infers its own. */
  type: 'text' | 'varchar';
  value: string | null;
  /** Written without quotes in the preview. */
  numeric: boolean;
}

export interface Statement {
  sql: string;
  params: StmtParam[];
  /** Index of the operation this came from. */
  op: number;
  kind: 'update' | 'insert' | 'delete';
  /** What it does, in words: the preview and conflict messages use it. */
  label: string;
}

export interface WriteShape {
  engine: EngineKind;
  /** The quoted `schema.table`. */
  rel: string;
  /** For SQL Server these are MssqlColumn (the type name and length decide how values are compared). */
  columns: ColumnInfo[];
  write: ColumnWrite[];
  keyColumns: string[];
  /** The cell cap the table was opened with: original values are compared the way they were read. */
  cap: number;
  /**
   * How a column's value is said when it is compared with what the person started from: the expression the select list uses (dates and
   * decimals written by the server, long text cut), so that what travelled as text matches however the server stores it. PostgreSQL
   * compares the column itself; SQL Server's is `mssqlValueExpr`; the other engines pass theirs.
   */
  valueExpr?: (column: ColumnInfo) => string;
  /**
   * Numbers that are plain digits are written into the statement instead of being sent as parameters. MySQL compares a number with text
   * as floating point, which would make two big integers equal; a literal is compared as the integer it is.
   */
  inlineNumbers?: boolean;
}

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** An operation that cannot be turned into a statement; `op` says which one. */
export class WriteError extends Error {
  readonly op: number;

  constructor(message: string, op: number) {
    super(message);
    this.name = 'WriteError';
    this.op = op;
  }
}

class Binder {
  readonly params: StmtParam[] = [];
  private readonly engine: EngineKind;
  private readonly inlineNumbers: boolean;

  constructor(engine: EngineKind, inlineNumbers = false) {
    this.engine = engine;
    this.inlineNumbers = inlineNumbers;
  }

  add(value: string | null, type: StmtParam['type'] = 'text', numeric = false): string {
    // what matches the pattern is only digits, a sign, a point and an exponent: nothing that could end the statement
    if (this.inlineNumbers && numeric && value !== null && NUMBER.test(value.trim())) return value.trim();
    this.params.push({ type, value, numeric });
    return paramMarker(this.engine, this.params.length);
  }
}

/** The expression that turns the hex text of a binary cell (`0xCAFE`) into the bytes, around a parameter marker. */
function binaryFromText(engine: EngineKind, placeholder: string): string {
  switch (engine) {
    case 'mssql':
      // SQL Server converts text to most types by itself; binary needs to be told the text is hex
      return `CONVERT(varbinary(max), ${placeholder}, 1)`;
    case 'mysql':
      return `UNHEX(SUBSTRING(${placeholder}, 3))`;
    case 'sqlite':
      return `unhex(substr(${placeholder}, 3))`;
    case 'oracle':
      return `HEXTORAW(SUBSTR(${placeholder}, 3))`;
    default:
      return placeholder;
  }
}

/** `id=5` or `tenant=1, region=af`: enough to recognise a row in a message. */
function describeKey(keyColumns: string[], key: string[]): string {
  return keyColumns.map((name, i) => `${name}=${key[i].length > 40 ? `${key[i].slice(0, 40)}…` : key[i]}`).join(', ');
}

export function buildStatements(shape: WriteShape, ops: WriteOp[]): Statement[] {
  const { engine, rel, columns, keyColumns } = shape;
  const quote = (name: string): string => quoteIdent(engine, name);
  const index = new Map(columns.map((c, i) => [c.name, i]));

  const find = (name: string): { column: ColumnInfo; write: ColumnWrite } => {
    const i = index.get(name);
    if (i === undefined) throw new Error(tr('The table has no column "{0}".', name));
    return { column: columns[i], write: shape.write[i] };
  };

  const valueSql = (column: ColumnInfo, value: WriteValue, binder: Binder): string => {
    if (value.t === 'default') return 'DEFAULT';
    if (value.t === 'null') return 'NULL';
    const placeholder = binder.add(value.v, 'text', column.kind === 'number');
    return column.kind === 'binary' ? binaryFromText(engine, placeholder) : placeholder;
  };

  const keySql = (key: string[], binder: Binder): string => {
    if (key.length !== keyColumns.length) throw new Error(tr("The key has {0} values but the table's key has {1} columns.", key.length, keyColumns.length));
    return keyColumns
      .map((name, i) => {
        const { column } = find(name);
        const type = engine === 'mssql' && mssqlKeyIsVarchar(column as MssqlColumn) ? 'varchar' : 'text';
        return `${quote(name)} = ${binder.add(key[i], type, column.kind === 'number')}`;
      })
      .join(' AND ');
  };

  // The value the user started from must still be there. It is compared the way it was read, so that what travelled as
  // text (dates, decimals, hex, long strings) matches whatever form the server stores it in.
  const sameSql = (column: ColumnInfo, original: string | null, binder: Binder): string => {
    const name = quote(column.name);
    if (original === null) return `${name} IS NULL`;
    if (engine === 'pg' && !shape.valueExpr) {
      // json and xml have no equality operator; their text is what was read.
      const subject = /^(json|xml)\b/.test(column.type) ? `${name}::text` : name;
      return `${subject} = ${binder.add(original, 'text', column.kind === 'number')}`;
    }
    const expr = shape.valueExpr ? shape.valueExpr(column) : mssqlValueExpr(column as MssqlColumn, shape.cap);
    return `${expr} = ${binder.add(original, 'text')}`;
  };

  const update = (op: Extract<WriteOp, { type: 'update' }>, at: number): Statement => {
    if (op.cells.length === 0) throw new Error(tr('An update without changes.'));
    const binder = new Binder(engine, shape.inlineNumbers);
    const sets = op.cells.map((cell) => {
      const { column, write } = find(cell.column);
      if (!write.updatable) throw new Error(tr('The column "{0}" cannot be changed.', cell.column));
      return `${quote(cell.column)} = ${valueSql(column, cell.value, binder)}`;
    });
    const where = [keySql(op.key, binder)];
    for (const cell of op.cells) if (!keyColumns.includes(cell.column)) where.push(sameSql(find(cell.column).column, cell.original, binder));
    return { sql: `UPDATE ${rel} SET ${sets.join(', ')} WHERE ${where.join(' AND ')}`, params: binder.params, op: at, kind: 'update', label: tr('Update row {0}', describeKey(keyColumns, op.key)) };
  };

  const remove = (op: Extract<WriteOp, { type: 'delete' }>, at: number): Statement => {
    const binder = new Binder(engine, shape.inlineNumbers);
    return { sql: `DELETE FROM ${rel} WHERE ${keySql(op.key, binder)}`, params: binder.params, op: at, kind: 'delete', label: tr('Delete row {0}', describeKey(keyColumns, op.key)) };
  };

  const insert = (op: Extract<WriteOp, { type: 'insert' }>, at: number): Statement => {
    const binder = new Binder(engine, shape.inlineNumbers);
    const names: string[] = [];
    const values: string[] = [];
    for (const cell of op.cells) {
      const { column, write } = find(cell.column);
      if (cell.value.t === 'default') continue; // left out: the database fills it in (identity columns cannot be named at all)
      if (!write.insertable) throw new Error(tr('The column "{0}" cannot be given a value.', cell.column));
      names.push(quote(cell.column));
      values.push(valueSql(column, cell.value, binder));
    }
    const sql = names.length === 0 ? `INSERT INTO ${rel} DEFAULT VALUES` : `INSERT INTO ${rel} (${names.join(', ')}) VALUES (${values.join(', ')})`;
    return { sql, params: binder.params, op: at, kind: 'insert', label: tr('Insert a row') };
  };

  // Deleting first lets a new row take the key of a deleted one; inserting last lets it refer to what the updates made.
  const out: Statement[] = [];
  const build = (type: WriteOp['type'], make: (op: never, at: number) => Statement) => {
    ops.forEach((op, at) => {
      if (op.type !== type) return;
      try {
        out.push(make(op as never, at));
      } catch (err) {
        throw new WriteError(err instanceof Error ? err.message : String(err), at);
      }
    });
  };
  build('delete', remove as (op: never, at: number) => Statement);
  build('update', update as (op: never, at: number) => Statement);
  build('insert', insert as (op: never, at: number) => Statement);
  return out;
}

function literal(engine: EngineKind, param: StmtParam): string {
  if (param.value === null) return 'NULL';
  if (param.numeric && NUMBER.test(param.value)) return param.value;
  const info = dialectInfo(engine);
  // MySQL reads a backslash inside a string as an escape
  const body = info.backslashEscapes ? param.value.replaceAll('\\', '\\\\') : param.value;
  return `${info.nationalPrefix}'${body.replaceAll("'", "''")}'`;
}

/** Where the quoted run that starts at `i` (the opening mark) ends; a doubled closing mark is an escaped one. */
function skipQuoted(sql: string, i: number, close: string): number {
  let j = i + 1;
  while (j < sql.length) {
    if (sql[j] === close) {
      if (sql[j + 1] !== close) break;
      j++;
    }
    j++;
  }
  return j + 1;
}

const NUMBERED: Partial<Record<EngineKind, RegExp>> = { pg: /^\$(\d+)/, mssql: /^@p(\d+)/, oracle: /^:p(\d+)/ };

/** The statement with its parameters written in, for people to read and copy. Quoted names and strings are left alone. */
export function inlineParams(engine: EngineKind, statement: Statement): string {
  const { sql, params } = statement;
  const info = dialectInfo(engine);
  const numbered = NUMBERED[engine];
  let out = '';
  let i = 0;
  let next = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const close = ch === '"' || ch === "'" || (ch === '`' && info.backtickQuoted) ? ch : ch === '[' && info.bracketQuoted ? ']' : undefined;
    if (close) {
      const end = skipQuoted(sql, i, close);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    const token = numbered ? numbered.exec(sql.slice(i, i + 12)) : ch === '?' ? (['?'] as unknown as RegExpExecArray) : null;
    if (token) {
      out += literal(engine, params[numbered ? Number(token[1]) - 1 : next++]);
      i += token[0].length;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** How a transaction is begun in a preview; Oracle has no statement for it (the first one begins it). */
const BEGIN: Record<EngineKind, string[]> = { pg: ['BEGIN;'], mssql: ['BEGIN TRANSACTION;'], mysql: ['START TRANSACTION;'], sqlite: ['BEGIN;'], oracle: [] };

export function previewSql(engine: EngineKind, statements: Statement[]): string {
  const lines = [tr('-- DBX preview. These statements run in one transaction when you save; nothing has been executed.'), ...BEGIN[engine]];
  for (const statement of statements) lines.push(commentLine(statement.label), `${inlineParams(engine, statement)};`);
  lines.push(engine === 'mssql' ? 'COMMIT TRANSACTION;' : 'COMMIT;');
  return `${lines.join('\n')}\n`;
}

/** What to tell the user when a statement found no row to change. */
export function conflictMessage(statement: Statement): string {
  return statement.kind === 'delete'
    ? tr('{0}: the row is already gone.', statement.label)
    : tr('{0}: the row was changed or removed in the database after you loaded it.', statement.label);
}
