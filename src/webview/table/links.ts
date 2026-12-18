// Following a foreign key from a row: to the row it refers to, and to the rows that refer to it. What this makes is the table to open
// and the condition that keeps the right rows, written in the SQL of the engine. Pure.
import type { Dialect } from '../../sql/tokenize.ts';
import type { ForeignKeyInfo, TypeKind } from '../../worker/protocol.ts';
import { cellCondition } from './filter.ts';

export interface LinkColumn {
  name: string;
  type: string;
  kind: TypeKind;
}

export interface LinkInput {
  dialect: Dialect;
  /** The table the row is of. */
  schema: string;
  table: string;
  /** The keys that have this table on either side. */
  foreignKeys: readonly ForeignKeyInfo[];
  columns: readonly LinkColumn[];
  /** The value the row has in a column (`undefined` while it is not loaded). */
  value(column: string): string | null | undefined;
  /** The value was cut when it was loaded. */
  cut(raw: string): boolean;
}

export interface Link {
  /** `out`: the row this one refers to. `in`: the rows that refer to this one. */
  direction: 'out' | 'in';
  name: string;
  schema: string;
  table: string;
  /** The columns of the other table the condition is on. */
  columns: string[];
  /** The condition on the other table, when it can be written. */
  filter?: string;
  /** Why it cannot be followed (said in English; the page translates it). */
  why?: string;
}

const same = (a: { schema: string; table: string }, schema: string, table: string): boolean => a.schema === schema && a.table === table;

function link(input: LinkInput, direction: 'out' | 'in', fk: ForeignKeyInfo): Link {
  const here = direction === 'out' ? fk.columns : fk.refColumns;
  const there = direction === 'out' ? fk.refColumns : fk.columns;
  const target = direction === 'out' ? { schema: fk.refSchema, table: fk.refTable } : { schema: fk.schema, table: fk.table };
  const result: Link = { direction, name: fk.name, ...target, columns: there };
  const conditions: string[] = [];
  for (let i = 0; i < here.length; i++) {
    const column = input.columns.find((c) => c.name === here[i]);
    const raw = input.value(here[i]);
    if (!column) return { ...result, why: `This table has no column "${here[i]}".` };
    if (raw === undefined) return { ...result, why: 'The row has not loaded yet.' };
    // a key with a NULL in it refers to nothing, and nothing refers to a NULL
    if (raw === null) return { ...result, why: direction === 'out' ? 'The value is NULL: it refers to no row.' : 'The value is NULL: no row refers to it.' };
    if (input.cut(raw)) return { ...result, why: 'The value is cut off, so it cannot be looked up.' };
    // the column at the other end holds the same kind of value, so the value is written the way this column's kind needs
    const condition = cellCondition(input.dialect, { name: there[i], type: column.type, kind: column.kind, nullable: false }, raw, false);
    if ('reason' in condition) return { ...result, why: condition.reason };
    conditions.push(condition.sql);
  }
  return { ...result, filter: conditions.join(' AND ') };
}

/** The columns of this table that start a foreign key, with the keys each one belongs to. */
export function outgoingKeys(foreignKeys: readonly ForeignKeyInfo[], schema: string, table: string): Map<string, ForeignKeyInfo[]> {
  const byColumn = new Map<string, ForeignKeyInfo[]>();
  for (const fk of foreignKeys) {
    if (!same(fk, schema, table)) continue;
    for (const column of fk.columns) {
      const keys = byColumn.get(column);
      if (keys) keys.push(fk);
      else byColumn.set(column, [fk]);
    }
  }
  return byColumn;
}

/** The rows a cell in this column refers to, through the foreign keys that start in the column. */
export function outgoingLinks(input: LinkInput, column: string | undefined): Link[] {
  if (column === undefined) return [];
  return input.foreignKeys.filter((fk) => same(fk, input.schema, input.table) && fk.columns.includes(column)).map((fk) => link(input, 'out', fk));
}

/**
 * What can be followed from a row: the keys that start from the column (`column`, when it is part of one), then the keys that end in
 * the table, for any cell. A table that refers to itself appears on both sides.
 */
export function relatedLinks(input: LinkInput, column: string | undefined): Link[] {
  const out = outgoingLinks(input, column);
  const into = input.foreignKeys.filter((fk) => same({ schema: fk.refSchema, table: fk.refTable }, input.schema, input.table)).map((fk) => link(input, 'in', fk));
  return [...out, ...into];
}
