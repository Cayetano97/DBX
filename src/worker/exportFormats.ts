// How the rows of a table are written to a file: CSV and TSV (what the table viewer's export writes), JSON, one JSON object a line, and SQL
// INSERT statements in the dialect of the engine they came from. A formatter is given the rows one at a time (the file is written in
// batches, never held whole) and says what text each adds. Pure: no files, no drivers.
import { literal, qualified, ident } from '../ddl/script.ts';
import type { Dialect } from '../sql/dialect.ts';
import type { Cell } from '../shared/codec.ts';
import { csvLine, truth } from './csv.ts';
import type { ColumnInfo, CsvOptions, ExportFormat } from './protocol.ts';

export interface RowFormatter {
  /** Written before the first row (also when there is none). */
  head(): string;
  /** What this row adds to the file; may be empty while a statement is being filled. */
  row(cells: Cell[]): string;
  /** Written after the last row: what a statement still being filled holds, and the closing of the file. */
  tail(): string;
}

/** What the SQL writer needs to know about the table besides its columns. */
export interface SqlTableFacts {
  /** SQL Server: an identity column is written, which takes IDENTITY_INSERT. */
  identityInsert?: boolean;
  /** PostgreSQL: a column is `GENERATED ALWAYS AS IDENTITY`, which only takes values with OVERRIDING SYSTEM VALUE. */
  overridingSystem?: boolean;
  /** PostgreSQL: columns that draw from a sequence, which is set to the highest value written when the rows are in. */
  sequences?: string[];
}

export interface FormatterInput {
  format: ExportFormat;
  csv: CsvOptions;
  dialect: Dialect;
  schema: string;
  table: string;
  /** The columns that are written, in order. */
  columns: ColumnInfo[];
  facts?: SqlTableFacts;
}

export function makeFormatter(input: FormatterInput): RowFormatter {
  switch (input.format) {
    case 'csv':
    case 'tsv':
      return csvFormatter(input);
    case 'json':
      return jsonFormatter(input.columns, false);
    case 'ndjson':
      return jsonFormatter(input.columns, true);
    case 'sql':
      return sqlFormatter(input);
  }
}

// ---- CSV ---------------------------------------------------------------------------------------------------------------------------

function csvFormatter({ csv, columns }: FormatterInput): RowFormatter {
  const booleans = columns.map((c) => c.kind === 'boolean');
  const anyBoolean = booleans.includes(true);
  return {
    head: () => `${csv.bom ? '\uFEFF' : ''}${csv.header ? csvLine(columns.map((c) => c.name), csv) : ''}`,
    row(cells) {
      if (anyBoolean) for (let c = 0; c < cells.length; c++) if (booleans[c]) cells[c] = truth(cells[c]);
      return csvLine(cells, csv);
    },
    tail: () => '',
  };
}

// ---- JSON --------------------------------------------------------------------------------------------------------------------------

/** What JSON calls a number (no leading plus or zero, a digit on both sides of the point). */
const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

/** A value as JSON: numbers as numbers (a value JSON has no number for stays a string), booleans as booleans, a json column as what it holds. */
export function jsonValue(column: ColumnInfo, cell: Cell): string {
  if (cell === null) return 'null';
  switch (column.kind) {
    case 'number': {
      const text = cell.trim();
      return JSON_NUMBER.test(text) ? text : JSON.stringify(cell);
    }
    case 'boolean':
      return truth(cell) === 'true' ? 'true' : 'false';
    case 'json':
      try {
        JSON.parse(cell);
        return cell.trim();
      } catch {
        return JSON.stringify(cell);
      }
    default:
      return JSON.stringify(cell);
  }
}

function jsonFormatter(columns: readonly ColumnInfo[], lines: boolean): RowFormatter {
  const keys = columns.map((c) => `${JSON.stringify(c.name)}:`);
  const object = (cells: readonly Cell[]): string => {
    let text = '{';
    for (let c = 0; c < keys.length; c++) text += `${c > 0 ? ',' : ''}${keys[c]}${jsonValue(columns[c], cells[c])}`;
    return `${text}}`;
  };
  if (lines) return { head: () => '', row: (cells) => `${object(cells)}\n`, tail: () => '' };
  let rows = 0;
  return {
    head: () => '[',
    row: (cells) => `${rows++ > 0 ? ',\n' : '\n'}${object(cells)}`,
    tail: () => (rows > 0 ? '\n]\n' : ']\n'),
  };
}

// ---- SQL ---------------------------------------------------------------------------------------------------------------------------

const SQL_NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const HEX = /^[0-9a-fA-F]*$/;
const ISO_DATETIME = /^\d{4}-\d\d-\d\d([ T]\d\d:\d\d:\d\d(\.\d+)?( ?[+-]\d\d:\d\d)?)?$/;

/** Oracle refuses a text literal of more than 4000 bytes: longer text is joined from pieces. */
const ORACLE_PIECE = 1000;

/** A value as the engine reads it in an INSERT. */
export function sqlValue(dialect: Dialect, column: ColumnInfo, cell: Cell): string {
  if (cell === null) return 'NULL';
  switch (column.kind) {
    case 'number': {
      const text = cell.trim();
      if (SQL_NUMBER.test(text)) return text;
      break;
    }
    case 'boolean': {
      const yes = truth(cell) === 'true';
      return dialect === 'pg' ? (yes ? 'true' : 'false') : yes ? '1' : '0';
    }
    case 'binary': {
      // the engines say a binary value as hex, with a prefix that is theirs (`0x`, PostgreSQL's `\x`)
      const hex = cell.replace(/^(0x|\\x)/i, '');
      if (!HEX.test(hex) || hex.length % 2 !== 0) break;
      switch (dialect) {
        case 'pg':
          return `'\\x${hex}'`;
        case 'mssql':
          return `0x${hex}`;
        case 'oracle':
          return hex === '' ? 'NULL' : `HEXTORAW('${hex}')`;
        default:
          return `X'${hex}'`;
      }
    }
    case 'datetime':
      if (dialect === 'oracle' && ISO_DATETIME.test(cell)) {
        const iso = cell.replace('T', ' ');
        return iso.length === 10 ? `DATE '${iso}'` : `TIMESTAMP '${iso}'`;
      }
      break;
    default:
      break;
  }
  if (dialect === 'oracle' && cell.length > ORACLE_PIECE * 2) {
    const pieces: string[] = [];
    for (let i = 0; i < cell.length; i += ORACLE_PIECE) pieces.push(`TO_CLOB(${literal(dialect, cell.slice(i, i + ORACLE_PIECE))})`);
    return pieces.join(' || ');
  }
  return literal(dialect, cell);
}

/** Rows in one statement, by engine: what the engine takes in a statement, and a size that keeps a statement short enough to read and run. */
function rowsPerStatement(dialect: Dialect, columns: number): number {
  // SQL Server takes 1000 rows in a VALUES list; Oracle's INSERT ALL counts the columns of all its rows (999 at most)
  if (dialect === 'oracle') return Math.max(1, Math.min(100, Math.floor(900 / Math.max(1, columns))));
  if (dialect === 'mssql') return 500;
  return 250;
}

/** A statement is also closed when it has this much text. */
const STATEMENT_CHARS = 1 << 20;

function sqlFormatter({ dialect, schema, table, columns, facts }: FormatterInput): RowFormatter {
  // a result of a query has no schema: its statements name the table alone
  const rel = schema === '' ? ident(dialect, table) : qualified(dialect, schema, table);
  const names = columns.map((c) => ident(dialect, c.name)).join(', ');
  const max = rowsPerStatement(dialect, columns.length);
  const overriding = dialect === 'pg' && facts?.overridingSystem ? ' OVERRIDING SYSTEM VALUE' : '';
  const into = `INTO ${rel} (${names})`;
  let pending: string[] = [];
  let chars = 0;

  const flush = (): string => {
    if (pending.length === 0) return '';
    const body = pending;
    pending = [];
    chars = 0;
    if (dialect === 'oracle') return `INSERT ALL\n${body.map((values) => `  ${into} VALUES ${values}`).join('\n')}\nSELECT 1 FROM DUAL;\n`;
    return `INSERT ${into}${overriding} VALUES\n${body.join(',\n')};\n`;
  };

  return {
    head: () => (dialect === 'mssql' && facts?.identityInsert ? `SET IDENTITY_INSERT ${rel} ON;\n` : ''),
    row(cells) {
      let values = '(';
      for (let c = 0; c < columns.length; c++) values += `${c > 0 ? ', ' : ''}${sqlValue(dialect, columns[c], cells[c])}`;
      values += ')';
      pending.push(values);
      chars += values.length;
      return pending.length >= max || chars >= STATEMENT_CHARS ? flush() : '';
    },
    tail() {
      let text = flush();
      if (dialect === 'mssql' && facts?.identityInsert) text += `SET IDENTITY_INSERT ${rel} OFF;\n`;
      if (dialect === 'pg') {
        for (const column of facts?.sequences ?? []) {
          const name = ident(dialect, column);
          text += `SELECT setval(pg_get_serial_sequence(${literal(dialect, rel)}, ${literal(dialect, column)}), COALESCE(MAX(${name}), 1), MAX(${name}) IS NOT NULL) FROM ${rel};\n`;
        }
      }
      return text;
    },
  };
}
