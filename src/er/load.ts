// Reading the catalog into an ER model: the foreign keys of the tables of a schema, and the columns of the tables that are drawn. A diagram of one table
// is that table and its neighbours (the tables it points to and the tables that point to it), which needs every foreign key of the schema to be read to
// know who points at it. Reads go a few at a time. Needs only the three calls below (the metadata cache has them), so it runs without VS Code.
import type { ColumnInfo, ForeignKeyInfo, ObjectInfo } from '../worker/protocol.ts';
import { buildModel, type ErModel, type TableInput } from './model.ts';

export interface ErSource {
  objects(conn: string, schema: string): Promise<ObjectInfo[]>;
  columns(conn: string, schema: string, object: string): Promise<ColumnInfo[]>;
  foreignKeys(conn: string, schema: string, object: string): Promise<ForeignKeyInfo[]>;
}

export interface LoadOptions {
  /** A table (by name) to draw with its neighbours. */
  focus?: string;
  /** Steps from the focus table (1: the tables it points to and those that point to it). */
  depth?: number;
  /** Only these tables. */
  only?: readonly string[];
  /** The most tables drawn when nothing narrows them: the ones with most relations. */
  limit?: number;
  isCancelled?(): boolean;
  progress?(done: number, total: number): void;
}

export interface Loaded {
  model: ErModel;
  /** The tables the schema has. */
  total: number;
}

/** The names of the tables (not views) of a schema, in order. */
export async function tablesOf(src: ErSource, conn: string, schema: string): Promise<ObjectInfo[]> {
  return (await src.objects(conn, schema)).filter((o) => o.kind === 'table').sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** Runs `work` for each item, `width` at a time, in order of the items. */
async function pool<T, R>(items: readonly T[], width: number, work: (item: T) => Promise<R>, cancelled?: () => boolean): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(width, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length || cancelled?.()) return;
      out[i] = await work(items[i]);
    }
  });
  await Promise.all(runners);
  return out;
}

export async function loadErModel(src: ErSource, engine: string, conn: string, schema: string, options: LoadOptions = {}): Promise<Loaded> {
  const all = await tablesOf(src, conn, schema);
  const total = all.length;
  const candidates = options.only ? all.filter((t) => options.only?.includes(t.name)) : all;
  const names = new Set(candidates.map((t) => t.name));
  let done = 0;
  const steps = candidates.length * 2;
  const tick = (): void => options.progress?.(++done, steps);

  // every foreign key of the candidates: this is also how a table finds out who points at it
  const fkLists = await pool(
    candidates,
    8,
    async (t) => {
      const list = await src.foreignKeys(conn, schema, t.name);
      tick();
      return list;
    },
    options.isCancelled,
  );
  // (a list is missing when the read was cancelled before reaching its table)
  // (a table's list can hold the keys that point at it as well as the ones that leave it, so the same key comes once from each table)
  const seen = new Set<string>();
  const fks = fkLists.flatMap((l) => l ?? []).filter((f) => {
    const key = `${f.schema}\u0000${f.table}\u0000${f.name}\u0000${f.columns.join(',')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  let keep: Set<string>;
  if (options.focus && names.has(options.focus)) {
    keep = new Set([options.focus]);
    let frontier = new Set(keep);
    for (let d = 0; d < Math.max(1, options.depth ?? 1); d++) {
      const next = new Set<string>();
      for (const f of fks) {
        if (f.refSchema !== schema) continue;
        if (frontier.has(f.table) && !keep.has(f.refTable) && names.has(f.refTable)) next.add(f.refTable);
        if (frontier.has(f.refTable) && !keep.has(f.table)) next.add(f.table);
      }
      for (const n of next) keep.add(n);
      frontier = next;
    }
  } else if (!options.only && candidates.length > (options.limit ?? 200)) {
    // too many to read and to draw: the ones that are most tied to the others
    const degree = new Map<string, number>();
    for (const f of fks) {
      degree.set(f.table, (degree.get(f.table) ?? 0) + 1);
      if (f.refSchema === schema) degree.set(f.refTable, (degree.get(f.refTable) ?? 0) + 1);
    }
    keep = new Set([...names].sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0) || a.localeCompare(b)).slice(0, options.limit ?? 200));
  } else keep = names;

  const shown = candidates.filter((t) => keep.has(t.name));
  const inputs: TableInput[] = await pool(
    shown,
    8,
    async (t) => {
      const columns = await src.columns(conn, schema, t.name);
      tick();
      return { schema, name: t.name, columns, estimatedRows: t.estimatedRows };
    },
    options.isCancelled,
  );
  const present = inputs.filter((i) => i !== undefined);
  const kept = new Set(present.map((i) => i.name));
  const model = buildModel(
    engine,
    present,
    fks.filter((f) => kept.has(f.table) && (f.refSchema !== schema || kept.has(f.refTable) || !names.has(f.refTable))),
    total - present.length,
  );
  return { model, total };
}
