// What a table says about itself that a design can ask for, put in a shape two tables can be compared in: the names of what the
// server made up are left out, and so are the casts and parentheses the servers put around expressions.
import type { ColumnDef, TableDef } from '../../src/ddl/model.ts';
import { canonicalType } from '../../src/ddl/types.ts';
import type { Dialect } from '../../src/sql/tokenize.ts';

/** An expression without the casts and parentheses the servers put around it. */
export const bare = (text: string | undefined): string | undefined =>
  text
    ?.replace(/::[a-z ]+(\(\d+(,\d+)?\))?/gi, '')
    // PostgreSQL writes a negative number as a quoted one with a cast
    .replace(/'(-?\d+(?:\.\d+)?)'/g, '$1')
    .replace(/[()\s]/g, '')
    .toLowerCase();

export function summary(def: TableDef, dialect: Dialect): unknown {
  const named = (x: { name: string; systemNamed?: boolean }): string => (x.systemNamed ? '(made up)' : x.name);
  return {
    name: def.name,
    comment: def.comment ?? null,
    columns: def.columns.map((c: ColumnDef) => [c.name, canonicalType(dialect, c.type), c.nullable, bare(c.default) ?? null, c.identity ? `${c.identity.mode} ${c.identity.start}/${c.identity.increment}` : null, c.generated?.expr ?? null, c.comment ?? null]),
    primaryKey: def.primaryKey ? [named(def.primaryKey), def.primaryKey.columns.map((c) => c.name), def.primaryKey.clustered ?? false] : null,
    uniques: def.uniques.map((u) => [named(u), u.columns.map((c) => c.name)]).sort(),
    checks: def.checks.map((c) => [named(c), bare(c.expr), c.unchecked ?? false]).sort(),
    foreignKeys: def.foreignKeys.map((k) => [named(k), k.columns, k.refTable, k.refColumns, k.onDelete, k.onUpdate]).sort(),
    indexes: def.indexes.map((i) => [i.name, i.unique, i.columns.map((c) => `${c.name}${c.desc ? ' desc' : ''}`), i.include, i.where?.replace(/[()\s]/g, '').toLowerCase() ?? null]).sort(),
  };
}
