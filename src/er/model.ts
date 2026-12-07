// The entity-relationship model of a schema: tables with their columns (which are keys, which point elsewhere) and the foreign keys between them, as
// the page draws them and as Mermaid text. Built from what the catalog says (columns and foreign keys of each table). Pure.
import type { ColumnInfo, ForeignKeyInfo } from '../worker/protocol.ts';

export interface ErColumn {
  name: string;
  type: string;
  nullable: boolean;
  /** Part of the primary key (or of a unique key: what the catalog marks as a key). */
  pk: boolean;
  /** Part of a foreign key that leaves this table. */
  fk: boolean;
}

export interface ErTable {
  id: string;
  schema: string;
  name: string;
  columns: ErColumn[];
  /** A table of another schema (or one not read) that a foreign key points to: drawn as a name and the columns that are pointed at. */
  external?: boolean;
  estimatedRows?: number | null;
}

export interface ErRelation {
  id: string;
  name: string;
  /** The table that holds the foreign key, and the table it points to. */
  from: string;
  to: string;
  fromColumns: string[];
  toColumns: string[];
  /** Every column of the key accepts NULL: a row does not have to have a parent. */
  optional: boolean;
  /** The key is also the primary key of its own table (or unique): at most one child for each parent. */
  one: boolean;
}

export interface ErModel {
  engine: string;
  /** The schemas the tables are from. */
  schemas: string[];
  tables: ErTable[];
  relations: ErRelation[];
  /** Tables the schema has that are not in the model (a limit, or the neighbourhood of one table). */
  omitted: number;
}

export const tableId = (schema: string, name: string): string => `${schema}\u0000${name}`;

export interface TableInput {
  schema: string;
  name: string;
  columns: readonly ColumnInfo[];
  estimatedRows?: number | null;
}

/** Puts the tables and their foreign keys together. A key that points outside the tables given adds the table it points to, as an outside table. */
export function buildModel(engine: string, tables: readonly TableInput[], foreignKeys: readonly ForeignKeyInfo[], omitted = 0): ErModel {
  const byId = new Map<string, ErTable>();
  for (const t of tables) {
    const fkColumns = new Set(foreignKeys.filter((f) => f.schema === t.schema && f.table === t.name).flatMap((f) => f.columns));
    byId.set(tableId(t.schema, t.name), {
      id: tableId(t.schema, t.name),
      schema: t.schema,
      name: t.name,
      estimatedRows: t.estimatedRows,
      columns: t.columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable, pk: c.isKey, fk: fkColumns.has(c.name) })),
    });
  }
  const relations: ErRelation[] = [];
  for (const f of foreignKeys) {
    const from = byId.get(tableId(f.schema, f.table));
    if (!from) continue;
    const toId = tableId(f.refSchema, f.refTable);
    let to = byId.get(toId);
    if (!to) {
      to = { id: toId, schema: f.refSchema, name: f.refTable, columns: [], external: true };
      byId.set(toId, to);
    }
    // an outside table only knows the columns that are pointed at
    if (to.external) for (const c of f.refColumns) if (!to.columns.some((x) => x.name === c)) to.columns.push({ name: c, type: '', nullable: false, pk: true, fk: false });
    const fromCols = f.columns.map((c) => from.columns.find((x) => x.name === c));
    const pkNames = from.columns.filter((c) => c.pk).map((c) => c.name);
    relations.push({
      id: `${from.id}\u0000${f.name}`,
      name: f.name,
      from: from.id,
      to: toId,
      fromColumns: f.columns,
      toColumns: f.refColumns,
      optional: fromCols.length > 0 && fromCols.every((c) => c?.nullable === true),
      one: pkNames.length > 0 && pkNames.length === f.columns.length && f.columns.every((c) => pkNames.includes(c)),
    });
  }
  const schemas = [...new Set([...byId.values()].filter((t) => !t.external).map((t) => t.schema))];
  return { engine, schemas, tables: [...byId.values()], relations, omitted };
}

/** The tables around one table: those it points to and those that point to it, to `depth` steps (the table itself is always kept). */
export function neighbourhood(model: ErModel, id: string, depth: number): ErModel {
  const keep = new Set<string>([id]);
  let frontier = new Set<string>([id]);
  for (let d = 0; d < depth; d++) {
    const next = new Set<string>();
    for (const r of model.relations) {
      if (frontier.has(r.from) && !keep.has(r.to)) next.add(r.to);
      if (frontier.has(r.to) && !keep.has(r.from)) next.add(r.from);
    }
    for (const n of next) keep.add(n);
    frontier = next;
  }
  return subset(model, keep);
}

/** Only these tables, and the relations between them. */
export function subset(model: ErModel, keep: ReadonlySet<string>): ErModel {
  const tables = model.tables.filter((t) => keep.has(t.id));
  return { ...model, tables, relations: model.relations.filter((r) => keep.has(r.from) && keep.has(r.to)), omitted: model.omitted + (model.tables.filter((t) => !t.external).length - tables.filter((t) => !t.external).length) };
}

/** The names the tables are shown by: the plain name, or `schema.name` when two schemas are in the diagram or the table is from another. */
export function labels(model: ErModel): Map<string, string> {
  const qualify = model.schemas.length > 1 || model.tables.some((t) => t.external);
  const out = new Map<string, string>();
  for (const t of model.tables) out.set(t.id, qualify && (t.external || model.schemas.length > 1) ? `${t.schema}.${t.name}` : t.name);
  return out;
}

// ---- Mermaid ----

const word = (text: string): string => {
  const w = text.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return /^[0-9]/.test(w) || w === '' ? `t_${w}` : w;
};

const typeWord = (type: string): string => {
  const base = type.replace(/\(.*$/, '').trim().replace(/\s+/g, '_');
  return word(base === '' ? 'unknown' : base);
};

/** The diagram as Mermaid `erDiagram` text, which GitHub, many wikis and most AI tools draw. */
export function toMermaid(model: ErModel): string {
  const names = labels(model);
  const used = new Map<string, number>();
  const entity = new Map<string, string>();
  for (const t of model.tables) {
    const base = word(names.get(t.id) ?? t.name);
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    entity.set(t.id, n === 1 ? base : `${base}_${n}`);
  }
  const lines = ['erDiagram'];
  for (const t of model.tables) {
    if (t.columns.length === 0) {
      lines.push(`  ${entity.get(t.id)} {`, '    string name', '  }');
      continue;
    }
    lines.push(`  ${entity.get(t.id)} {`);
    for (const c of t.columns) lines.push(`    ${typeWord(c.type)} ${word(c.name)}${c.pk && c.fk ? ' PK, FK' : c.pk ? ' PK' : c.fk ? ' FK' : ''}`);
    lines.push('  }');
  }
  for (const r of model.relations) {
    // the parent end says whether a child must have a parent; the child end says how many children a parent can have
    const parentEnd = r.optional ? '|o' : '||';
    const childEnd = r.one ? 'o|' : 'o{';
    lines.push(`  ${entity.get(r.to)} ${parentEnd}--${childEnd} ${entity.get(r.from)} : "${r.name.replace(/"/g, "'")}"`);
  }
  return `${lines.join('\n')}\n`;
}
