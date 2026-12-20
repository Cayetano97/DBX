import { tr } from '../shared/translate.ts';
// What happens to a value between the file and the table: which column of the file goes to which column of the table, whether the text fits the
// column (a number, a yes/no, a date, JSON, a UUID, hex) and the form the database reads it in, and, for a file that has no table yet, the table it
// suggests. A value that does not fit is a problem to report, never something silently turned into another value. Pure.
import type { ColumnDef, TableDef } from '../ddl/model.ts';
import type { Dialect } from '../sql/dialect.ts';
import type { TypeKind } from '../worker/protocol.ts';
import type { CsvRow } from './csvParse.ts';

export interface TargetColumn {
  name: string;
  kind: TypeKind;
  type: string;
  nullable: boolean;
  /** The server fills it in (a computed column): it cannot be written. */
  generated?: boolean;
  /** An identity or auto-increment column: written only when the file has it. */
  identity?: boolean;
  hasDefault?: boolean;
}

const squash = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export interface Mapping {
  /** For each column of the file, the name of the column of the table it goes to, or null when it is not imported. */
  targets: (string | null)[];
  /** Why a column is not mapped, for the preview. */
  notes: string[];
}

/** Matches the columns of the file to those of the table by name (case, spaces and punctuation do not count); a file without header goes by position. */
export function autoMap(fileColumns: string[], target: readonly TargetColumn[], header: boolean): Mapping {
  const writable = target.filter((t) => !t.generated);
  const byName = new Map<string, string>();
  for (const t of writable) if (!byName.has(squash(t.name))) byName.set(squash(t.name), t.name);
  const used = new Set<string>();
  const notes: string[] = [];
  let targets: (string | null)[];
  if (!header && fileColumns.length <= writable.length) {
    // no names to go by: the first columns of the table, skipping the ones the server fills in
    const positional = writable.filter((t) => !t.identity);
    targets = fileColumns.map((_, i) => positional[i]?.name ?? null);
  } else {
    targets = fileColumns.map((c) => {
      const t = byName.get(squash(c));
      if (t === undefined || used.has(t)) return null;
      used.add(t);
      return t;
    });
  }
  fileColumns.forEach((c, i) => {
    if (targets[i] === null) notes.push(tr('"{0}" has no column to go to', c));
  });
  const taken = new Set(targets.filter((t): t is string => t !== null));
  for (const t of writable) if (!taken.has(t.name) && !t.nullable && !t.hasDefault && !t.identity) notes.push(tr('"{0}" cannot be NULL and nothing in the file goes to it', t.name));
  return { targets, notes };
}

export interface ConvertOptions {
  /** How dates are written in the file: ISO (`2024-03-31`), day first (`31/03/2024`) or month first (`03/31/2024`). */
  dateOrder: 'iso' | 'dmy' | 'mdy';
  /** `1.234,56`: the comma is the decimal mark and the point groups thousands. */
  decimalComma: boolean;
}

const TRUE_WORDS = new Set(['true', 't', 'yes', 'y', '1', 'si', 'sí', 'verdadero', 'x', 'on']);
const FALSE_WORDS = new Set(['false', 'f', 'no', 'n', '0', 'falso', 'off']);
const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const ISO = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?\s*(Z|[+-]\d{2}(:?\d{2})?)?$/;
const TIME = /^\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const LOCAL = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[ T](\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/;
const UUID = /^\{?[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}\}?$/;

const validDate = (y: number, m: number, d: number): boolean => m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The value in the form the database reads it, or the reason it does not fit. */
export function convertValue(kind: TypeKind, raw: string, options: ConvertOptions): { value: string } | { problem: string } {
  const text = raw.trim();
  switch (kind) {
    case 'number': {
      let n = text;
      if (options.decimalComma) n = n.replace(/\./g, '').replace(',', '.');
      return NUMBER.test(n) ? { value: n } : { problem: tr('"{0}" is not a number', shown(raw)) };
    }
    case 'boolean': {
      const w = text.toLowerCase();
      if (TRUE_WORDS.has(w)) return { value: 'true' };
      if (FALSE_WORDS.has(w)) return { value: 'false' };
      return { problem: tr('"{0}" is not yes or no (true/false, yes/no, 1/0)', shown(raw)) };
    }
    case 'datetime': {
      if (ISO.test(text)) return { value: text };
      if (TIME.test(text)) return { value: text };
      const m = LOCAL.exec(text);
      if (m && options.dateOrder !== 'iso') {
        const [a, b, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
        const [day, month] = options.dateOrder === 'dmy' ? [a, b] : [b, a];
        if (validDate(y, month, day)) return { value: `${String(y).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}${m[4] ? ` ${m[4].length === 4 ? `0${m[4]}` : m[4]}` : ''}` };
        return { problem: tr('"{0}" is not a date ({1})', shown(raw), options.dateOrder === 'dmy' ? tr('day/month/year') : tr('month/day/year')) };
      }
      return { problem: tr('"{0}" is not a date in the form 2024-03-31 or 2024-03-31 12:30:00{1}', shown(raw), options.dateOrder === 'iso' ? '' : options.dateOrder === 'dmy' ? ' or 31/03/2024' : ' or 03/31/2024') };
    }
    case 'uuid':
      return UUID.test(text) ? { value: text.replace(/[{}]/g, '') } : { problem: tr('"{0}" is not a UUID', shown(raw)) };
    case 'json':
      try {
        JSON.parse(raw);
        return { value: raw };
      } catch {
        return { problem: tr('"{0}" is not valid JSON', shown(raw)) };
      }
    case 'binary':
      return /^(0x)?[0-9a-fA-F]*$/.test(text) && text.replace(/^0x/i, '').length % 2 === 0 ? { value: text.replace(/^0x/i, '') } : { problem: tr('"{0}" is not hexadecimal', shown(raw)) };
    default:
      return { value: raw };
  }
}

const shown = (raw: string): string => (raw.length > 40 ? `${raw.slice(0, 37)}…` : raw);

export interface RowConverter {
  /** The columns that are written, in order. */
  columns: TargetColumn[];
  /** The cells to write for a row of the file, or what is wrong with it. */
  convert(row: CsvRow): { cells: (string | null)[] } | { problems: string[] };
}

/** Builds the function that turns a row of the file into the cells of the table. `targets` is the mapping of the columns of the file. */
export function makeConverter(fileColumns: string[], targets: (string | null)[], table: readonly TargetColumn[], options: ConvertOptions): RowConverter {
  const written: { column: TargetColumn; at: number }[] = [];
  targets.forEach((name, at) => {
    const column = name === null ? undefined : table.find((t) => t.name === name);
    if (column && !column.generated) written.push({ column, at });
  });
  return {
    columns: written.map((w) => w.column),
    convert(row) {
      const problems: string[] = [];
      if (row.length > fileColumns.length && row.slice(fileColumns.length).some((v) => v !== null && v !== '')) problems.push(tr('has {0} fields and the file has {1} columns', row.length, fileColumns.length));
      const cells = written.map(({ column, at }) => {
        const raw = row[at] ?? null;
        if (raw === null) {
          // an empty text in a column that cannot be NULL is the empty text
          if (!column.nullable && column.kind === 'text') return '';
          if (!column.nullable) problems.push(tr('"{0}" cannot be NULL and the field is empty', column.name));
          return null;
        }
        const result = convertValue(column.kind, raw, options);
        if ('problem' in result) {
          problems.push(`${column.name}: ${result.problem}`);
          return null;
        }
        return result.value;
      });
      return problems.length > 0 ? { problems } : { cells };
    },
  };
}

// ---- a table for a file that has none ---------------------------------------------------------------------------------------------------

export interface InferredColumn {
  /** The name in the file, and the name made for the table (nothing a database would trip over). */
  source: string;
  name: string;
  def: ColumnDef;
  kind: TypeKind;
}

const INT = /^[+-]?\d+$/;
const DECIMAL = /^[+-]?(\d+\.\d*|\.\d+|\d+)$/;

/** A name for a column or a table from what the file calls it: letters, digits and underscores, not starting with a digit, no longer than 60. */
export function columnName(source: string, taken: ReadonlySet<string>): string {
  let name = source
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  if (name === '') name = 'column';
  if (/^\d/.test(name)) name = `c_${name}`;
  name = name.slice(0, 60);
  let candidate = name;
  for (let i = 2; taken.has(candidate.toLowerCase()); i++) candidate = `${name}_${i}`;
  return candidate;
}

const TYPES: Record<Dialect, { int: string; bigint: string; boolean: string; date: string; timestamp: string; json: string; uuid: string; double: string }> = {
  pg: { int: 'integer', bigint: 'bigint', boolean: 'boolean', date: 'date', timestamp: 'timestamp without time zone', json: 'jsonb', uuid: 'uuid', double: 'double precision' },
  mssql: { int: 'int', bigint: 'bigint', boolean: 'bit', date: 'date', timestamp: 'datetime2', json: 'nvarchar(max)', uuid: 'uniqueidentifier', double: 'float' },
  mysql: { int: 'int', bigint: 'bigint', boolean: 'tinyint(1)', date: 'date', timestamp: 'datetime(6)', json: 'json', uuid: 'char(36)', double: 'double' },
  sqlite: { int: 'integer', bigint: 'integer', boolean: 'boolean', date: 'text', timestamp: 'text', json: 'text', uuid: 'text', double: 'real' },
  oracle: { int: 'number(10)', bigint: 'number(19)', boolean: 'number(1)', date: 'date', timestamp: 'timestamp', json: 'clob', uuid: 'varchar2(36)', double: 'binary_double' },
};

function textType(dialect: Dialect, longest: number): string {
  const n = longest <= 50 ? 100 : longest <= 200 ? 255 : longest <= 1000 ? 1000 : longest <= 4000 ? 4000 : 0;
  switch (dialect) {
    case 'pg':
    case 'sqlite':
      return 'text';
    case 'mssql':
      return n === 0 ? 'nvarchar(max)' : `nvarchar(${n})`;
    case 'mysql':
      return n === 0 ? 'longtext' : n > 255 ? (n > 1000 ? 'text' : `varchar(${n})`) : `varchar(${n})`;
    case 'oracle':
      return n === 0 ? 'clob' : `varchar2(${n})`;
  }
}

/** Guesses a table from the first rows of a file: for each column the narrowest type every value fits, text when none does. */
export function inferTable(dialect: Dialect, fileColumns: string[], rows: readonly CsvRow[], options: ConvertOptions, schema: string, tableName: string): { table: TableDef; columns: InferredColumn[] } {
  const taken = new Set<string>();
  const columns: InferredColumn[] = fileColumns.map((source, c) => {
    const values = rows.map((r) => r[c]).filter((v): v is string => v !== null && v !== undefined && v.trim() !== '');
    const name = columnName(source, taken);
    taken.add(name.toLowerCase());
    const t = TYPES[dialect];
    const fits = (kind: TypeKind): boolean => values.every((v) => 'value' in convertValue(kind, v, options));
    let type: string;
    let kind: TypeKind = 'text';
    const trimmed = values.map((v) => v.trim());
    const decimals = options.decimalComma ? trimmed.map((v) => v.replace(/\./g, '').replace(',', '.')) : trimmed;
    if (values.length === 0) type = textType(dialect, 0 || 1);
    else if (trimmed.every((v) => INT.test(v) && !/^[+-]?0\d/.test(v))) {
      const big = trimmed.some((v) => Math.abs(Number(v)) > 2_147_483_647);
      const huge = trimmed.some((v) => v.replace(/^[+-]/, '').length > 18);
      kind = 'number';
      type = huge ? `numeric(${Math.min(38, Math.max(...trimmed.map((v) => v.replace(/^[+-]/, '').length)))},0)` : big ? t.bigint : t.int;
      if (huge && dialect === 'sqlite') type = 'text';
      if (huge && dialect === 'oracle') type = 'number(38)';
      if (huge && dialect === 'mssql') type = 'decimal(38,0)';
    } else if (decimals.every((v) => DECIMAL.test(v) && !/^[+-]?0\d/.test(v)) && values.length > 0) {
      kind = 'number';
      const scale = Math.max(...decimals.map((v) => (v.split('.')[1] ?? '').length));
      const whole = Math.max(...decimals.map((v) => v.replace(/^[+-]/, '').split('.')[0].length));
      type = scale > 10 || whole + scale > 30 ? t.double : dialect === 'sqlite' ? t.double : dialect === 'oracle' ? `number(${whole + scale + 2},${scale})` : `${dialect === 'mssql' ? 'decimal' : 'numeric'}(${Math.min(38, whole + scale + 2)},${scale})`;
    } else if (fits('boolean') && trimmed.every((v) => /^(true|false|t|f|yes|no|y|n|si|sí|verdadero|falso)$/i.test(v))) {
      kind = 'boolean';
      type = t.boolean;
    } else if (fits('uuid')) {
      kind = 'uuid';
      type = t.uuid;
    } else if (trimmed.every((v) => ISO.test(v) || (options.dateOrder !== 'iso' && LOCAL.test(v))) && fits('datetime')) {
      kind = 'datetime';
      type = trimmed.every((v) => !/[ T]\d/.test(v)) ? t.date : t.timestamp;
    } else {
      type = textType(dialect, Math.max(0, ...values.map((v) => v.length)));
    }
    return { source, name, kind, def: { name, type, nullable: true } };
  });
  const table: TableDef = { schema, name: tableName, columns: columns.map((c) => c.def), uniques: [], checks: [], foreignKeys: [], indexes: [], others: [], notes: [] };
  return { table, columns };
}

/** Guesses how dates and decimals are written in a file from its first rows: day or month first (a part over 12 gives it away), a comma or a point for decimals. */
export function guessConvertOptions(rows: readonly CsvRow[]): ConvertOptions {
  let dmy = false;
  let mdy = false;
  let comma = 0;
  let point = 0;
  for (const row of rows) {
    for (const v of row) {
      if (v === null) continue;
      const m = LOCAL.exec(v.trim());
      if (m) {
        if (Number(m[1]) > 12) dmy = true;
        if (Number(m[2]) > 12) mdy = true;
      }
      if (/^[+-]?\d{1,3}(\.\d{3})*,\d+$/.test(v.trim()) || /^[+-]?\d+,\d+$/.test(v.trim())) comma++;
      else if (/^[+-]?\d+\.\d+$/.test(v.trim())) point++;
    }
  }
  return { dateOrder: mdy && !dmy ? 'mdy' : 'dmy', decimalComma: comma > 0 && point === 0 };
}
