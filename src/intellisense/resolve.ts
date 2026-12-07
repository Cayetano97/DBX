// Turning the names a statement uses into things the catalog knows: which table `orders` is, which columns an alias has
// (a table, a subquery, a CTE), how a name is written when it needs quotes. The catalog is asked through `CatalogView`, so
// the same code works on the real cache and on a fake one in the tests. Pure: no VS Code.
import { dialectInfo } from '../sql/dialect.ts';
import type { Dialect } from '../sql/tokenize.ts';
import type { CatalogContext, ColumnInfo, ForeignKeyInfo, FunctionInfo, ObjectInfo } from '../worker/protocol.ts';
import { ctesOf, fold, outputsOf, sourcesFor, type Cte, type Name, type Parsed, type SourceRef, type Block } from './analyze.ts';
import { foldUnquoted, needsQuote, quoteName } from '../sql/names.ts';

/** What completion asks of the catalog. Every answer may be empty: IntelliSense degrades, it does not fail. */
export interface CatalogView {
  /** The catalog can be asked (the connection is up). */
  readonly ready: boolean;
  context(): Promise<CatalogContext | undefined>;
  /** The schemas the tree shows. */
  schemas(): Promise<string[]>;
  objects(schema: string): Promise<readonly ObjectInfo[]>;
  columns(schema: string, object: string): Promise<readonly ColumnInfo[]>;
  functions(schema: string): Promise<readonly FunctionInfo[]>;
  foreignKeys(schema: string, object: string): Promise<readonly ForeignKeyInfo[]>;
}

export interface Col {
  name: string;
  /** Empty when it is not known (the column of a subquery). */
  type: string;
  nullable: boolean;
  isKey: boolean;
  /** Where it is among the columns of its source. */
  ordinal?: number;
}

export interface TableRef {
  schema: string;
  name: string;
  info: ObjectInfo;
}

export interface Env {
  dialect: Dialect;
  parsed: Parsed;
  cat: CatalogView;
}

// ---- names ------------------------------------------------------------------------------------------------------------------

// Whether a name needs quotes, and how it is quoted, is shared with the code that writes scripts.
export { needsQuote, quoteName };

/** The name as the catalog spells it: PostgreSQL folds unquoted names to lower case and Oracle to upper case. */
export const catalogName = (dialect: Dialect, name: Name): string => (dialectInfo(dialect).caseSensitiveQuoted && !name.quoted ? foldUnquoted(dialect, name.text) : name.text);

// ---- objects ------------------------------------------------------------------------------------------------------------------

const indexes = new WeakMap<readonly ObjectInfo[], Map<string, ObjectInfo>>();

/** An object of a list by the name written in the SQL. The lists are cached by the catalog, so the index is built once per load. */
export function findObject(dialect: Dialect, objects: readonly ObjectInfo[], name: Name): ObjectInfo | undefined {
  const exact = dialectInfo(dialect).caseSensitiveQuoted;
  let index = indexes.get(objects);
  if (!index) {
    index = new Map();
    for (const object of objects) index.set(exact ? object.name : object.name.toLowerCase(), object);
    indexes.set(objects, index);
  }
  return index.get(exact ? catalogName(dialect, name) : name.text.toLowerCase());
}

/** Which table a name is: with a schema in front it is that schema's, otherwise the first schema of the search path that has it. */
export async function resolveTable(env: Pick<Env, 'dialect' | 'cat'>, path: readonly Name[]): Promise<TableRef | undefined> {
  const { dialect, cat } = env;
  if (path.length === 0 || !cat.ready) return undefined;
  const name = path[path.length - 1];
  if (path.length >= 2) {
    const schema = catalogName(dialect, path[path.length - 2]);
    const info = findObject(dialect, await cat.objects(schema), name);
    return info ? { schema, name: info.name, info } : undefined;
  }
  for (const schema of (await cat.context())?.searchPath ?? []) {
    const info = findObject(dialect, await cat.objects(schema), name);
    if (info) return { schema, name: info.name, info };
  }
  return undefined;
}

const toCol = (c: ColumnInfo): Col => ({ name: c.name, type: c.type, nullable: c.nullable, isKey: c.isKey });

/** What a source is called in the statement: its alias, or the last part of its name. */
export function sourceName(source: SourceRef): string | undefined {
  return source.alias ? source.alias.text : source.path.length > 0 ? source.path[source.path.length - 1].text : undefined;
}

/** How to write the name of a source in the statement: as it was written when it was not quoted (the engine reads it the same way again, and an Oracle alias `u` is `U`, not `"u"`), quoted when it was quoted or has to be. */
export function sourceRef(dialect: Dialect, source: SourceRef): string | undefined {
  const name = source.alias ?? (source.path.length > 0 ? source.path[source.path.length - 1] : undefined);
  if (!name) return undefined;
  return name.quoted ? quoteName(dialect, name.text) : name.text;
}

/** Whether a qualifier names the source (an alias hides the table's own name). */
export function isNamed(dialect: Dialect, source: SourceRef, qualifier: Name): boolean {
  const wanted = fold(dialect, qualifier);
  if (source.alias) return fold(dialect, source.alias) === wanted;
  return source.path.length > 0 && fold(dialect, source.path[source.path.length - 1]) === wanted;
}

const TABLE_FUNCTION_COLUMNS: Record<string, string[]> = {
  generate_series: ['generate_series'], unnest: ['unnest'], string_split: ['value'], openjson: ['key', 'value', 'type'], jsonb_array_elements: ['value'], json_array_elements: ['value'],
  jsonb_array_elements_text: ['value'], jsonb_each: ['key', 'value'], json_each: ['key', 'value'], jsonb_each_text: ['key', 'value'], regexp_split_to_table: ['regexp_split_to_table'],
};

const MAX_DEPTH = 6;

/** The columns a source has, in order. Subqueries and CTEs are read from their select lists, `*` included. */
export async function sourceColumns(env: Env, source: SourceRef, ctes: readonly Cte[], depth = 0): Promise<Col[]> {
  if (depth > MAX_DEPTH) return [];
  const { dialect } = env;
  let cols: Col[] = [];
  if (source.kind === 'subquery') {
    if (source.block) cols = await blockColumns(env, source.block, depth + 1);
  } else if (source.kind === 'function') {
    const fn = source.path[source.path.length - 1]?.text.toLowerCase() ?? '';
    cols = (TABLE_FUNCTION_COLUMNS[fn] ?? []).map((name) => ({ name, type: '', nullable: true, isKey: false }));
  } else {
    const cte = source.path.length === 1 ? ctes.find((c) => fold(dialect, c.name) === fold(dialect, source.path[0])) : undefined;
    if (cte) cols = await cteColumns(env, cte, depth + 1);
    else {
      const table = await resolveTable(env, source.path);
      if (table) cols = (await env.cat.columns(table.schema, table.name)).map(toCol);
    }
  }
  const aliases = source.columnAliases;
  if (aliases && aliases.length > 0) cols = cols.map((c, i) => (i < aliases.length ? { ...c, name: aliases[i].text } : c));
  return cols.map((c, i) => ({ ...c, ordinal: i }));
}

async function cteColumns(env: Env, cte: Cte, depth: number): Promise<Col[]> {
  if (cte.columns && cte.columns.length > 0) return cte.columns.map((n) => ({ name: n.text, type: '', nullable: true, isKey: false }));
  return cte.body ? blockColumns(env, cte.body, depth) : [];
}

/** The columns a SELECT produces: the names in its list, and what its stars stand for. */
export async function blockColumns(env: Env, block: Block, depth: number): Promise<Col[]> {
  const out: Col[] = [];
  const ctes = ctesOf(block);
  const sources = sourcesFor(env.parsed, block, 'select');
  for (const output of outputsOf(env.parsed, block)) {
    if (output.name !== undefined) out.push({ name: output.name, type: '', nullable: true, isKey: false });
    else if (output.star) {
      const star = output.star;
      const wanted = star.length > 0 ? sources.filter((s) => isNamed(env.dialect, s, star[star.length - 1])) : sources;
      for (const source of wanted) out.push(...(await sourceColumns(env, source, ctes, depth + 1)));
    }
  }
  return out;
}
