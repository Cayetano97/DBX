// What to say about the name under the cursor: a table (with its columns), a column (its type), a schema, an alias, a
// function (its signature). Structured data; the provider writes it as Markdown. Pure: no VS Code.
import type { Dialect } from '../sql/tokenize.ts';
import type { ObjectInfo } from '../worker/protocol.ts';
import { analyze, ctesOf, fold, nameOf, scopeOf, type Analysis, type Name, type Tok } from './analyze.ts';
import { catalogName, isNamed, resolveTable, sourceColumns, sourceName, type CatalogView, type Col, type Env } from './resolve.ts';
import { formatRows } from '../explorer/model.ts';
import { builtinFunction } from './vocab.ts';

export interface HoverInfo {
  /** Offsets of the name (the part of a dotted name that was pointed at). */
  start: number;
  end: number;
  kind: 'table' | 'view' | 'column' | 'schema' | 'alias' | 'cte' | 'function' | 'variable';
  /** The qualified name, or the signature of a function. */
  title: string;
  /** One line under it. */
  subtitle?: string;
  /** Lines of detail: the columns of a table, the description of a function. */
  lines: string[];
}

const MAX_COLUMNS = 14;

const columnLine = (c: Col): string => [c.name, c.type, c.type && !c.nullable ? 'not null' : '', c.isKey ? 'key' : ''].filter(Boolean).join('  ');

function columnLines(cols: readonly Col[]): string[] {
  const lines = cols.slice(0, MAX_COLUMNS).map(columnLine);
  if (cols.length > MAX_COLUMNS) lines.push(`… ${cols.length - MAX_COLUMNS} more`);
  return lines;
}

function kindLabel(info: ObjectInfo): string {
  const kind = info.kind === 'matview' ? 'materialized view' : info.kind === 'foreign' ? 'foreign table' : info.kind;
  const rows = info.kind === 'table' || info.kind === 'matview' ? formatRows(info.estimatedRows) : undefined;
  return rows ? `${kind} · ${rows}` : kind;
}

/** The dotted name the token at `index` is part of, and where in it. */
function pathAround(a: Analysis, index: number): { first: number; last: number; at: number } {
  const tokens = a.parsed.tokens;
  const isName = (t: Tok | undefined) => t !== undefined && (t.kind === 'word' || t.kind === 'quoted');
  let first = index;
  while (first >= 2 && tokens[first - 1].ch === '.' && isName(tokens[first - 2])) first -= 2;
  let last = index;
  while (last + 2 < tokens.length && tokens[last + 1].ch === '.' && isName(tokens[last + 2])) last += 2;
  return { first, last, at: (index - first) / 2 };
}

export async function hoverAt(text: string, offset: number, dialect: Dialect, cat: CatalogView): Promise<HoverInfo | undefined> {
  const a = analyze(text, offset, dialect, { keepWord: true });
  if (!a.word.typing) return undefined;
  const tokens = a.parsed.tokens;
  const index = tokens.findIndex((t) => t.start === a.word.start);
  if (index < 0) return undefined;
  const token = tokens[index];
  const { first, last, at } = pathAround(a, index);
  const path: Name[] = [];
  for (let i = first; i <= last; i += 2) path.push(nameOf(text, tokens[i]));
  const env: Env = { dialect, parsed: a.parsed, cat };
  const range = { start: token.start, end: token.end };
  const hovered = path[at];
  const isLast = at === path.length - 1;
  const before = tokens[first - 1];
  const afterPath = tokens[last + 1];
  const ctes = ctesOf(a.block);
  const entries = scopeOf(a);

  // a function call: name(
  if (isLast && afterPath?.ch === '(') {
    const name = path[path.length - 1].text;
    const known = builtinFunction(dialect, name);
    if (known) {
      const returns = known.returns ? ` → ${known.returns}` : '';
      return { ...range, kind: 'function', title: `${known.name}(${known.args})${returns}`, subtitle: known.kind === 'aggregate' ? 'aggregate function' : known.kind === 'window' ? 'window function' : 'function', lines: [known.doc] };
    }
    if (cat.ready) {
      const schemas = path.length >= 2 ? [catalogName(dialect, path[path.length - 2])] : ((await cat.context())?.searchPath ?? []);
      for (const schema of schemas) {
        const fns = (await cat.functions(schema)).filter((f) => fold(dialect, { text: f.name, quoted: false }) === fold(dialect, path[path.length - 1]));
        if (fns.length > 0) return { ...range, kind: 'function', title: `${schema}.${fns[0].name}(${fns[0].args})${fns[0].returns ? ` → ${fns[0].returns}` : ''}`, subtitle: fns[0].kind, lines: fns.slice(1).map((f) => `${f.name}(${f.args})${f.returns ? ` → ${f.returns}` : ''}`) };
      }
    }
    return undefined;
  }

  if (hovered.text.startsWith('@') && dialect === 'mssql') return { ...range, kind: 'variable', title: hovered.text, subtitle: hovered.text.startsWith('@@') ? 'system variable' : 'variable', lines: [] };
  if (!cat.ready) return undefined;

  const tableSlot = a.slot === 'table' && before?.ch !== '.';
  const describeTable = async (tablePath: Name[], alias = false): Promise<HoverInfo | undefined> => {
    const table = await resolveTable(env, tablePath);
    if (!table) return undefined;
    const cols = (await cat.columns(table.schema, table.name)).map((c): Col => ({ name: c.name, type: c.type, nullable: c.nullable, isKey: c.isKey }));
    return { ...range, kind: table.info.kind === 'table' ? 'table' : 'view', title: `${table.schema}.${table.name}`, subtitle: `${alias ? `alias of ${table.schema}.${table.name} · ` : ''}${kindLabel(table.info)}`, lines: columnLines(cols) };
  };

  if (tableSlot) {
    // FROM a.b: `a` is a schema, `b` a table; a lone name may be a CTE
    if (!isLast) {
      const schema = catalogName(dialect, hovered);
      const objects = await cat.objects(schema);
      const shown = await cat.schemas();
      if (objects.length === 0 && !shown.includes(schema)) return undefined;
      return { ...range, kind: 'schema', title: schema, subtitle: `schema · ${objects.length.toLocaleString('en')} ${objects.length === 1 ? 'object' : 'objects'}`, lines: [] };
    }
    if (path.length === 1) {
      const cte = ctes.find((c) => fold(dialect, c.name) === fold(dialect, hovered));
      if (cte) return { ...range, kind: 'cte', title: cte.name.text, subtitle: 'common table expression', lines: columnLines(await sourceColumns(env, { kind: 'table', path: [hovered] }, ctes)) };
    }
    return describeTable(path);
  }

  // an expression: a.b.c, a.b, b
  if (!isLast) {
    const qualifier = path.slice(0, at + 1);
    if (qualifier.length === 1) {
      const entry = entries.find((e) => isNamed(dialect, e.source, qualifier[0]));
      if (entry) {
        if (entry.source.kind === 'table' && (await resolveTable(env, entry.source.path))) return describeTable(entry.source.path, entry.source.alias !== undefined);
        const cols = await sourceColumns(env, entry.source, ctes);
        return { ...range, kind: entry.source.kind === 'subquery' ? 'alias' : 'cte', title: sourceName(entry.source) ?? hovered.text, subtitle: entry.source.kind === 'subquery' ? 'subquery' : entry.source.kind, lines: columnLines(cols) };
      }
      const schema = catalogName(dialect, hovered);
      if ((await cat.schemas()).includes(schema)) return { ...range, kind: 'schema', title: schema, subtitle: 'schema', lines: [] };
    }
    return describeTable(qualifier);
  }

  // the last name of a path in an expression: a column
  const wanted = path[path.length - 1];
  if (path.length >= 2) {
    const qualifier = path.slice(0, -1);
    const entry = qualifier.length === 1 ? entries.find((e) => isNamed(dialect, e.source, qualifier[0])) : undefined;
    const cols = entry ? await sourceColumns(env, entry.source, ctes) : await sourceColumns(env, { kind: 'table', path: qualifier }, ctes);
    const col = cols.find((c) => fold(dialect, { text: c.name, quoted: false }) === fold(dialect, wanted));
    if (!col) return undefined;
    const owner = entry ? (sourceName(entry.source) ?? '') : qualifier.map((n) => n.text).join('.');
    return { ...range, kind: 'column', title: `${owner}.${col.name}`, subtitle: [col.type, col.type && !col.nullable ? 'not null' : '', col.isKey ? 'key' : ''].filter(Boolean).join(' · ') || undefined, lines: [] };
  }
  for (const entry of entries) {
    const cols = await sourceColumns(env, entry.source, ctes);
    const col = cols.find((c) => fold(dialect, { text: c.name, quoted: false }) === fold(dialect, wanted));
    if (col) return { ...range, kind: 'column', title: `${sourceName(entry.source) ?? ''}.${col.name}`, subtitle: [col.type, col.type && !col.nullable ? 'not null' : '', col.isKey ? 'key' : ''].filter(Boolean).join(' · ') || undefined, lines: [] };
  }
  // an alias or a table name used as a value
  const entry = entries.find((e) => isNamed(dialect, e.source, wanted));
  if (entry && entry.source.kind === 'table') return describeTable(entry.source.path, entry.source.alias !== undefined);
  return undefined;
}
