import { tr } from '../../shared/translate.ts';
// The filter of a table is a condition the person writes. These make the ones a click can: "only this value" and "not this value" for a
// cell, written in the SQL of the engine the table is in. Pure.
import { isSortable } from '../../shared/view.ts';
import { dialectInfo, quoteIdent } from '../../sql/dialect.ts';
import type { Dialect } from '../../sql/tokenize.ts';
import type { TypeKind } from '../../worker/protocol.ts';

export interface FilterColumn {
  name: string;
  type: string;
  kind: TypeKind;
  nullable: boolean;
}

export type Condition = { sql: string } | { reason: string };

const PLAIN_NUMBER = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;
const TRUE = /^(t|true|1)$/i;

/**
 * A string as the engine writes it. SQL Server needs the N when the text is not plain ASCII, and only then (the N makes it compare as
 * nvarchar); MySQL reads a backslash as an escape. PostgreSQL does too when `standard_conforming_strings` is off, so a value
 * with one is written as an escape string (`E'…'`), which means the same whatever that setting is.
 */
const text = (dialect: Dialect, value: string): string => {
  const info = dialectInfo(dialect);
  if (dialect === 'pg' && value.includes('\\')) return `E'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;
  const body = info.backslashEscapes ? value.replaceAll('\\', '\\\\') : value;
  return `${info.nationalPrefix !== '' && /[^\x00-\x7f]/.test(value) ? info.nationalPrefix : ''}'${body.replaceAll("'", "''")}'`;
};

/** The value of a cell as a literal, or why it cannot be one. */
function literal(dialect: Dialect, column: FilterColumn, raw: string): string | { reason: string } {
  if (column.kind === 'json' || column.kind === 'binary' || !isSortable(dialect, column.type)) return { reason: tr('"{0}" is {1}: its values cannot be compared, only NULL can be filtered by.', column.name, column.type) };
  if (raw.includes('\0')) return { reason: tr('The value has a character that cannot be written in a condition.') };
  switch (column.kind) {
    case 'number':
      return PLAIN_NUMBER.test(raw) ? raw : text(dialect, raw);
    case 'boolean':
      return dialect === 'pg' ? (TRUE.test(raw) ? 'TRUE' : 'FALSE') : TRUE.test(raw) ? '1' : '0';
    default:
      return text(dialect, raw);
  }
}

/** "Only this value" (`negate` false) or "not this value" for a cell. NULL is told apart: it is never equal to anything, so it gets IS NULL. */
export function cellCondition(dialect: Dialect, column: FilterColumn, raw: string | null, negate: boolean): Condition {
  const name = quoteIdent(dialect, column.name);
  if (raw === null) return { sql: `${name} IS ${negate ? 'NOT ' : ''}NULL` };
  const value = literal(dialect, column, raw);
  if (typeof value !== 'string') return value;
  if (!negate) return { sql: `${name} = ${value}` };
  // a row with NULL there is not that value either, and "not this value" should keep it
  return { sql: column.nullable ? `(${name} <> ${value} OR ${name} IS NULL)` : `${name} <> ${value}` };
}

/** Adds a condition to what is already there. A comment in it would swallow the closing parenthesis on its line, so the parenthesis goes on a line of its own. */
export function andFilter(current: string, condition: string): string {
  const now = current.trim();
  if (now === '') return condition;
  return now.includes('--') ? `(${now}\n) AND ${condition}` : `(${now}) AND ${condition}`;
}
