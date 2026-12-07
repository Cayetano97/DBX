// What to offer at the cursor: from what `analyze` says is expected there and what the catalog knows. Candidates are plain
// data; the VS Code provider turns them into completion items. Lists that come from the catalog are built once per load and
// shared between requests, so a schema with thousands of tables costs a lookup, not thousands of allocations, per keystroke.
// Pure: no VS Code.
import { formatRows, naturalCompare } from '../explorer/model.ts';
import { dialectInfo } from '../sql/dialect.ts';
import type { Dialect } from '../sql/tokenize.ts';
import type { FunctionInfo, ObjectInfo } from '../worker/protocol.ts';
import { ctesOf, fold, outputsOf, scopeOf, type Analysis, type Cte, type Name, type ScopeEntry } from './analyze.ts';
import {
  catalogName, findObject, isNamed, quoteName, resolveTable, sourceColumns, sourceName, sourceRef,
  type CatalogView, type Col, type Env,
} from './resolve.ts';
import { builtinFunctions, MSSQL_GLOBALS, TYPES, VALUE_WORDS } from './vocab.ts';

export type CandidateKind = 'keyword' | 'function' | 'aggregate' | 'procedure' | 'table' | 'view' | 'schema' | 'column' | 'alias' | 'cte' | 'type' | 'variable' | 'join';

export interface Candidate {
  label: string;
  kind: CandidateKind;
  /** What is written when it is chosen (quoted when it needs to be); the label when absent. */
  insert?: string;
  /** Dimmed, right after the label. */
  description?: string;
  /** Shown with the item in focus. */
  detail?: string;
  /** Orders the groups: lower first. */
  group: number;
  /** Where it goes inside its group, when that is not alphabetical (the columns of a table keep the table's order). */
  rank?: number;
  /** `insert` is a snippet with a `$0`. */
  snippet?: boolean;
  /** Offer again after it is chosen (a schema is followed by a table). */
  retrigger?: boolean;
  /** Show the parameter hints after it is chosen. */
  hints?: boolean;
}

export interface CompleteOptions {
  keywordCase: 'auto' | 'upper' | 'lower';
}

const G = { first: 0, main: 1, alias: 2, fn: 3, keyword: 4 } as const;

/** The group of the names the cursor is mostly about: the tables of a schema, the columns of the tables in FROM. */
export const MAIN_GROUP = G.main;

const subsequence = (label: string, wanted: string): boolean => {
  let j = 0;
  for (let i = 0; i < label.length && j < wanted.length; i++) if (label.charCodeAt(i) === wanted.charCodeAt(j)) j++;
  return j === wanted.length;
};

/**
 * A long list is cut: VS Code spends time on every item it is given (converting and sending 5,500 of them holds the extension
 * host for 25 ms). What is cut is asked for again as more is typed, so the list that is kept matches what has been typed so far
 * (as a subsequence, which is more than VS Code's own matching accepts, so nothing it would show is lost).
 */
export function limitList(candidates: Candidate[], prefix: string, max: number): { list: Candidate[]; incomplete: boolean } {
  let main = 0;
  for (const c of candidates) if (c.group === G.main) main++;
  if (main <= max) return { list: candidates, incomplete: false };
  const wanted = prefix.toLowerCase();
  const list: Candidate[] = [];
  let kept = 0;
  for (const c of candidates) {
    if (c.group !== G.main) list.push(c);
    else if (kept < max && (wanted === '' || subsequence(c.label.toLowerCase(), wanted))) {
      list.push(c);
      kept++;
    }
  }
  return { list, incomplete: true };
}

// ---- keywords -----------------------------------------------------------------------------------------------------------------

const STATEMENTS = {
  common: ['SELECT', 'INSERT INTO', 'UPDATE', 'DELETE FROM', 'WITH', 'CREATE TABLE', 'CREATE VIEW', 'CREATE INDEX', 'ALTER TABLE', 'DROP TABLE', 'TRUNCATE TABLE', 'BEGIN', 'COMMIT', 'ROLLBACK'],
  pg: ['EXPLAIN', 'EXPLAIN ANALYZE', 'VACUUM', 'ANALYZE', 'COPY', 'SET', 'SHOW', 'CALL', 'DO', 'GRANT', 'REVOKE', 'CREATE SCHEMA', 'CREATE FUNCTION', 'CREATE EXTENSION', 'CREATE SEQUENCE', 'DROP VIEW', 'DROP INDEX'],
  mssql: ['EXEC', 'DECLARE', 'SET', 'IF', 'WHILE', 'PRINT', 'USE', 'MERGE', 'BEGIN TRANSACTION', 'BEGIN TRY', 'BEGIN CATCH', 'GO', 'THROW', 'RAISERROR', 'RETURN', 'WAITFOR DELAY', 'GRANT', 'REVOKE', 'CREATE PROCEDURE', 'CREATE FUNCTION', 'CREATE SCHEMA', 'DROP VIEW', 'DROP INDEX'],
  mysql: ['EXPLAIN', 'SET', 'SHOW', 'USE', 'CALL', 'REPLACE INTO', 'START TRANSACTION', 'LOCK TABLES', 'UNLOCK TABLES', 'ANALYZE TABLE', 'OPTIMIZE TABLE', 'DESCRIBE', 'GRANT', 'REVOKE', 'CREATE DATABASE', 'CREATE PROCEDURE', 'CREATE FUNCTION', 'DROP VIEW', 'DROP INDEX', 'DELIMITER'],
  sqlite: ['EXPLAIN', 'EXPLAIN QUERY PLAN', 'PRAGMA', 'VACUUM', 'ANALYZE', 'REINDEX', 'ATTACH DATABASE', 'DETACH DATABASE', 'BEGIN TRANSACTION', 'BEGIN IMMEDIATE', 'SAVEPOINT', 'RELEASE', 'REPLACE INTO', 'INSERT OR REPLACE INTO', 'DROP VIEW', 'DROP INDEX', 'DROP TRIGGER'],
  oracle: ['EXPLAIN PLAN FOR', 'MERGE INTO', 'DECLARE', 'BEGIN', 'EXECUTE IMMEDIATE', 'SAVEPOINT', 'COMMIT', 'ROLLBACK', 'ALTER SESSION', 'GRANT', 'REVOKE', 'COMMENT ON', 'CREATE PROCEDURE', 'CREATE FUNCTION', 'CREATE PACKAGE', 'CREATE SEQUENCE', 'CREATE SYNONYM', 'DROP VIEW', 'DROP INDEX', 'DROP SEQUENCE', 'FLASHBACK TABLE'],
};

const DDL_OBJECTS = {
  CREATE: {
    common: ['TABLE', 'VIEW', 'INDEX', 'UNIQUE INDEX', 'SCHEMA', 'FUNCTION', 'TRIGGER', 'TYPE'],
    pg: ['SEQUENCE', 'EXTENSION', 'OR REPLACE', 'MATERIALIZED VIEW', 'TEMP TABLE', 'UNLOGGED TABLE'],
    mssql: ['PROCEDURE', 'DATABASE', 'OR ALTER'],
    mysql: ['PROCEDURE', 'DATABASE', 'OR REPLACE', 'TEMPORARY TABLE', 'FULLTEXT INDEX', 'EVENT'],
    sqlite: ['TEMP TABLE', 'VIRTUAL TABLE', 'TEMP VIEW', 'TEMP TRIGGER'],
    oracle: ['PROCEDURE', 'PACKAGE', 'PACKAGE BODY', 'SEQUENCE', 'SYNONYM', 'OR REPLACE', 'MATERIALIZED VIEW', 'GLOBAL TEMPORARY TABLE', 'BITMAP INDEX', 'USER'],
  },
  DROP: {
    common: ['TABLE', 'VIEW', 'INDEX', 'SCHEMA', 'FUNCTION', 'TRIGGER', 'TYPE', 'IF EXISTS'],
    pg: ['SEQUENCE', 'EXTENSION', 'MATERIALIZED VIEW'],
    mssql: ['PROCEDURE', 'DATABASE'],
    mysql: ['PROCEDURE', 'DATABASE', 'EVENT'],
    sqlite: [],
    oracle: ['PROCEDURE', 'PACKAGE', 'SEQUENCE', 'SYNONYM', 'MATERIALIZED VIEW'],
  },
  ALTER: {
    common: ['TABLE', 'VIEW', 'INDEX', 'SCHEMA', 'FUNCTION', 'TRIGGER', 'TYPE'],
    pg: ['SEQUENCE', 'MATERIALIZED VIEW'],
    mssql: ['PROCEDURE', 'DATABASE'],
    mysql: ['PROCEDURE', 'DATABASE', 'EVENT'],
    sqlite: [],
    oracle: ['PROCEDURE', 'PACKAGE', 'SEQUENCE', 'SESSION', 'SYNONYM', 'MATERIALIZED VIEW'],
  },
};

const ALTER_TABLE_ACTIONS = ['ADD COLUMN', 'ADD CONSTRAINT', 'DROP COLUMN', 'DROP CONSTRAINT', 'ALTER COLUMN', 'RENAME TO', 'RENAME COLUMN'];

/** What can follow the VALUES of an INSERT. */
const VALUES_TAIL: Record<Dialect, string[]> = {
  pg: ['ON CONFLICT', 'RETURNING'],
  mssql: ['OUTPUT', 'SELECT'],
  mysql: ['ON DUPLICATE KEY UPDATE', 'SELECT'],
  sqlite: ['ON CONFLICT', 'RETURNING'],
  oracle: ['RETURNING', 'SELECT'],
};

/** The words of the clauses above are the common ones: each engine asks for a number of rows in its own way, and has clauses of its own. */
function engineWords(dialect: Dialect, words: string[], clause: string | undefined): string[] {
  if (dialect === 'mysql' || dialect === 'sqlite') words = words.filter((w) => w !== 'FETCH FIRST');
  if (dialect === 'oracle') words = words.filter((w) => w !== 'LIMIT' && w !== 'NULLS FIRST' && w !== 'NULLS LAST').concat(words.includes('OFFSET') || clause === 'from' || clause === 'where' || clause === 'group' || clause === 'having' ? ['OFFSET', 'FETCH FIRST'] : []);
  if (dialect === 'oracle' && (clause === 'order' || clause === 'limit')) words.push('NULLS FIRST', 'NULLS LAST');
  if (clause === 'from') {
    if (dialect === 'mysql') words.push('STRAIGHT_JOIN', 'NATURAL JOIN', 'USE INDEX', 'FORCE INDEX');
    if (dialect === 'sqlite') words.push('NATURAL JOIN', 'INDEXED BY', 'NOT INDEXED');
    if (dialect === 'oracle') words.push('CONNECT BY', 'START WITH', 'NATURAL JOIN', 'PARTITION BY');
  }
  return words;
}

const OPERATORS = ['AND', 'OR', 'NOT', 'IN', 'LIKE', 'BETWEEN', 'IS NULL', 'IS NOT NULL'];
const JOINS = ['JOIN', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN', 'CROSS JOIN'];
const TAIL = ['GROUP BY', 'ORDER BY', 'LIMIT', 'OFFSET', 'UNION', 'UNION ALL', 'INTERSECT', 'EXCEPT'];

/** Written the way the author writes: lower case unless the words near the cursor (or the ones being typed) are upper case. */
function keywordCaser(a: Analysis, options: CompleteOptions): (words: string) => string {
  const typed = a.word.prefix.replace(/[^A-Za-z]/g, '');
  let upper: boolean;
  if (options.keywordCase !== 'auto') upper = options.keywordCase === 'upper';
  else if (typed.length >= 2) upper = typed === typed.toUpperCase();
  else if (a.upperWords !== a.lowerWords) upper = a.upperWords > a.lowerWords;
  else if (typed.length === 1) upper = typed === typed.toUpperCase();
  else upper = true;
  return (words) => (upper ? words : words.toLowerCase());
}

const keywordCandidates = (words: readonly string[], kw: (w: string) => string, group: number = G.keyword): Candidate[] => words.map((w) => ({ label: kw(w), kind: 'keyword', group }));

/** Whether a CASE written before the cursor is still open. */
function insideCase(a: Analysis): boolean {
  let open = 0;
  for (let i = a.block.from; i < a.k; i++) {
    const t = a.parsed.tokens[i];
    if (t.up === 'CASE') open++;
    else if (t.up === 'END' && open > 0) open--;
  }
  return open > 0;
}

/** Whether a JOIN was written in the clause being typed (an ON follows it). */
function hasJoin(a: Analysis): boolean {
  const clause = a.block.clauses.find((c) => c.kind === 'from' && c.kw < a.k);
  if (!clause) return false;
  for (let i = clause.kwEnd; i < a.k; i++) if (a.parsed.tokens[i].up === 'JOIN' || a.parsed.tokens[i].up === 'APPLY') return true;
  return false;
}

function continuation(a: Analysis, kw: (w: string) => string): Candidate[] {
  const dialect = a.dialect;
  const tokens = a.parsed.tokens;
  const words: string[] = [];
  const verb = tokens[a.block.mainFrom]?.up;
  const sinceStart = a.k - a.block.mainFrom;
  const dml = a.stmt === 'select' || a.stmt === 'insert' || a.stmt === 'update' || a.stmt === 'delete' || a.stmt === 'values' || a.stmt === 'merge';
  if ((a.stmt === 'create' || a.stmt === 'drop' || a.stmt === 'alter') && verb && verb in DDL_OBJECTS) {
    const objects = DDL_OBJECTS[verb as keyof typeof DDL_OBJECTS];
    if (sinceStart <= 1) words.push(...objects.common, ...objects[dialect]);
    else if (verb === 'ALTER' && tokens[a.block.mainFrom + 1]?.up === 'TABLE' && sinceStart >= 3) words.push(...ALTER_TABLE_ACTIONS);
    else if (verb === 'CREATE' && (tokens[a.block.mainFrom + 1]?.up === 'VIEW' || tokens[a.block.mainFrom + 2]?.up === 'VIEW')) words.push('AS');
    else if (verb === 'CREATE' && tokens.some((t, i) => i >= a.block.mainFrom && t.up === 'INDEX')) words.push('ON');
    else if (verb === 'DROP') words.push('CASCADE', 'RESTRICT');
  } else if (dml) {
    switch (a.clause) {
      case 'select':
        words.push('AS', 'FROM', ...OPERATORS, ...(dialect === 'pg' ? ['ILIKE'] : dialect === 'mssql' || dialect === 'oracle' ? ['INTO'] : []));
        break;
      case 'from':
        words.push(...(hasJoin(a) ? ['ON', 'USING'] : []), ...JOINS, 'WHERE', ...TAIL, 'AS');
        if (dialect === 'pg' || dialect === 'mysql') words.push('FOR UPDATE', 'LATERAL');
        else if (dialect === 'oracle') words.push('CROSS APPLY', 'OUTER APPLY', 'FOR UPDATE');
        else if (dialect === 'mssql') words.push('CROSS APPLY', 'OUTER APPLY', 'WITH (NOLOCK)');
        break;
      case 'where':
      case 'having':
        words.push(...OPERATORS, ...(a.clause === 'where' ? ['GROUP BY', 'ORDER BY', 'LIMIT', 'UNION', 'UNION ALL'] : ['ORDER BY', 'LIMIT', 'UNION']), dialect === 'pg' ? 'ILIKE' : 'EXISTS');
        break;
      case 'group':
        words.push('HAVING', 'ORDER BY', 'LIMIT', 'UNION');
        break;
      case 'order':
        words.push('ASC', 'DESC', 'NULLS FIRST', 'NULLS LAST', 'LIMIT', 'OFFSET', 'FETCH FIRST');
        break;
      case 'limit':
        words.push('OFFSET', 'FETCH FIRST', 'UNION');
        break;
      case 'set':
        words.push('WHERE', 'FROM', ...(dialectInfo(dialect).returning === 'returning' ? ['RETURNING'] : dialectInfo(dialect).returning === 'output' ? ['OUTPUT'] : []));
        break;
      case 'update':
        words.push('SET', 'AS');
        break;
      case 'delete':
        words.push('FROM', 'WHERE');
        break;
      case 'insert':
      case 'into':
        words.push('VALUES', 'SELECT', 'DEFAULT VALUES', 'WITH');
        break;
      case 'values':
        words.push(...VALUES_TAIL[dialect]);
        break;
      case 'returning':
      case 'output':
        words.push('FROM', 'WHERE');
        break;
      default:
        words.push(...OPERATORS, ...TAIL);
    }
  } else if (a.stmt === 'empty') {
    words.push(...STATEMENTS.common);
  }
  const out = keywordCandidates([...new Set(engineWords(dialect, words, a.clause))], kw, G.main);
  if (insideCase(a)) out.unshift(...keywordCandidates(['WHEN', 'THEN', 'ELSE', 'END'], kw, G.first));
  return out;
}

// ---- catalog lists, built once per load ---------------------------------------------------------------------------------------

const objectLists = new WeakMap<readonly ObjectInfo[], Candidate[]>();

function objectDescription(info: ObjectInfo): string {
  const kind = info.kind === 'matview' ? 'materialized view' : info.kind === 'foreign' ? 'foreign table' : info.kind;
  const rows = info.kind === 'table' || info.kind === 'matview' ? formatRows(info.estimatedRows) : undefined;
  return rows ? `${kind} · ${rows}` : kind;
}

function objectCandidates(dialect: Dialect, schema: string, objects: readonly ObjectInfo[]): Candidate[] {
  let list = objectLists.get(objects);
  if (!list) {
    // in the order the tree shows them (t2 before t10), so a list that has to be cut is cut at a sensible place
    list = [...objects].sort((a, b) => naturalCompare(a.name, b.name)).map((info, rank): Candidate => {
      const quoted = quoteName(dialect, info.name);
      return {
        label: info.name,
        kind: info.kind === 'table' ? 'table' : 'view',
        insert: quoted === info.name ? undefined : quoted,
        description: objectDescription(info),
        detail: `${schema}.${info.name}`,
        group: G.main,
        rank,
      };
    });
    objectLists.set(objects, list);
  }
  return list;
}

const functionLists = new WeakMap<readonly FunctionInfo[], Candidate[]>();

const escapeSnippet = (text: string): string => text.replace(/[\\$}]/g, '\\$&');

function functionCandidates(dialect: Dialect, functions: readonly FunctionInfo[]): Candidate[] {
  let list = functionLists.get(functions);
  if (!list) {
    const seen = new Map<string, { candidate: Candidate; count: number }>();
    for (const fn of functions) {
      const known = seen.get(fn.name);
      if (known) {
        known.count++;
        continue;
      }
      const quoted = quoteName(dialect, fn.name);
      const candidate: Candidate = {
        label: fn.name,
        kind: fn.kind,
        insert: `${escapeSnippet(quoted)}(${fn.args ? '$0' : ''})${fn.args ? '' : '$0'}`,
        snippet: true,
        hints: fn.args !== '',
        description: fn.returns ? `→ ${fn.returns}` : undefined,
        detail: `${fn.name}(${fn.args})`,
        group: G.fn,
      };
      seen.set(fn.name, { candidate, count: 1 });
    }
    list = [];
    for (const { candidate, count } of seen.values()) {
      if (count > 1) candidate.detail = `${candidate.detail}  (+${count - 1} more)`;
      list.push(candidate);
    }
    functionLists.set(functions, list);
  }
  return list;
}

const builtins = new Map<Dialect, Candidate[]>();

function builtinCandidates(dialect: Dialect): Candidate[] {
  let list = builtins.get(dialect);
  if (!list) {
    list = builtinFunctions(dialect).map((fn): Candidate => ({
      label: fn.name,
      kind: fn.kind === 'aggregate' ? 'aggregate' : fn.kind === 'procedure' ? 'procedure' : 'function',
      insert: `${fn.name}(${fn.args ? '$0' : ''})${fn.args ? '' : '$0'}`,
      snippet: true,
      hints: fn.args !== '',
      description: fn.returns ? `→ ${fn.returns}` : undefined,
      detail: `${fn.name}(${fn.args})${fn.doc ? `\n${fn.doc}` : ''}`,
      group: G.fn,
    }));
    builtins.set(dialect, list);
  }
  return list;
}

const typeLists = new Map<Dialect, Candidate[]>();

function typeCandidates(dialect: Dialect): Candidate[] {
  let list = typeLists.get(dialect);
  if (!list) {
    list = TYPES[dialect].map((name): Candidate => ({ label: name, kind: 'type', group: G.main }));
    typeLists.set(dialect, list);
  }
  return list;
}

const colDescription = (c: Col): string | undefined => {
  const parts = [c.type, c.type && !c.nullable ? 'not null' : '', c.isKey ? 'key' : ''].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : undefined;
};

// ---- the slots ------------------------------------------------------------------------------------------------------------------

function envOf(a: Analysis, cat: CatalogView): Env {
  return { dialect: a.dialect, parsed: a.parsed, cat };
}

/** Schemas of the search path that the tree shows, with the lists of their objects. */
async function searchedSchemas(cat: CatalogView): Promise<string[]> {
  const [context, visible] = await Promise.all([cat.context(), cat.schemas()]);
  const shown = new Set(visible);
  return (context?.searchPath ?? []).filter((s) => shown.has(s));
}

function cteCandidates(dialect: Dialect, ctes: readonly Cte[]): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const cte of ctes) {
    const key = fold(dialect, cte.name);
    if (seen.has(key)) continue;
    seen.add(key);
    const quoted = quoteName(dialect, cte.name.text);
    out.push({ label: cte.name.text, kind: 'cte', insert: quoted === cte.name.text ? undefined : quoted, description: 'common table expression', group: G.first });
  }
  return out;
}

function schemaCandidates(dialect: Dialect, schemas: readonly string[]): Candidate[] {
  return schemas.map((name) => ({ label: name, kind: 'schema' as const, insert: `${quoteName(dialect, name)}.`, description: 'schema', group: G.alias, retrigger: true }));
}

const FROM_FUNCTIONS = new Set(['generate_series', 'unnest', 'jsonb_array_elements', 'jsonb_array_elements_text', 'jsonb_each', 'jsonb_each_text', 'json_each', 'json_array_elements', 'regexp_split_to_table', 'string_split', 'openjson']);

async function tableSlot(a: Analysis, cat: CatalogView, kw: (w: string) => string): Promise<Candidate[]> {
  const { dialect } = a;
  if (a.qualifier.length > 0) {
    if (!cat.ready) return [];
    const schema = catalogName(dialect, a.qualifier[a.qualifier.length - 1]);
    return [...objectCandidates(dialect, schema, await cat.objects(schema))];
  }
  const out: Candidate[] = cteCandidates(dialect, ctesOf(a.block));
  const first = a.before[a.before.length - 1];
  const fromClause = a.clause === 'from' || a.clause === 'using';
  if (cat.ready) {
    const [schemas, shown] = await Promise.all([searchedSchemas(cat), cat.schemas()]);
    const lists = await Promise.all(schemas.map(async (s) => objectCandidates(dialect, s, await cat.objects(s))));
    let related: Candidate[] = [];
    if (fromClause && first?.kind === 'word' && ['JOIN', 'APPLY'].includes(first.up)) related = await relatedTables(a, cat);
    const relatedLabels = new Set(related.map((c) => c.detail));
    out.push(...related);
    for (const list of lists) {
      if (relatedLabels.size === 0) out.push(...list);
      else for (const c of list) if (!relatedLabels.has(c.detail)) out.push(c);
    }
    out.push(...schemaCandidates(dialect, shown));
  }
  if (first?.ch === '(') out.push(...keywordCandidates(['SELECT', 'VALUES'], kw, G.main));
  if (fromClause) {
    out.push(...builtinCandidates(dialect).filter((c) => FROM_FUNCTIONS.has(c.label.toLowerCase())));
    if ((dialect === 'pg' || dialect === 'mysql') && a.before.length > 0) out.push(...keywordCandidates(['LATERAL'], kw));
  }
  return out;
}

/** The tables the ones already in FROM are joined to by a foreign key, first in the list (written with their schema when it is not searched). */
async function relatedTables(a: Analysis, cat: CatalogView): Promise<Candidate[]> {
  const env = envOf(a, cat);
  const here = scopeOf(a).filter((e) => e.depth === 0 && e.source.kind === 'table').slice(0, 4);
  const resolved = (await Promise.all(here.map((e) => resolveTable(env, e.source.path)))).filter((t) => t !== undefined);
  const [keys, context] = await Promise.all([Promise.all(resolved.map((t) => cat.foreignKeys(t.schema, t.name))), cat.context()]);
  const searched = new Set(context?.searchPath ?? []);
  const out: Candidate[] = [];
  const seen = new Set<string>();
  resolved.forEach((table, i) => {
    for (const key of keys[i]) {
      const other = key.schema === table.schema && key.table === table.name ? { schema: key.refSchema, name: key.refTable } : { schema: key.schema, name: key.table };
      const id = `${other.schema}.${other.name}`;
      if (seen.has(id) || resolved.some((t) => t.schema === other.schema && t.name === other.name)) continue;
      seen.add(id);
      const name = quoteName(a.dialect, other.name);
      const written = searched.has(other.schema) ? name : `${quoteName(a.dialect, other.schema)}.${name}`;
      out.push({ label: searched.has(other.schema) ? other.name : id, kind: 'table', insert: written === other.name ? undefined : written, description: `foreign key ${key.name}`, detail: id, group: G.first });
    }
  });
  return out;
}

/** `a.x = b.y` for the foreign keys between the table being joined and the ones before it. */
async function joinConditions(a: Analysis, cat: CatalogView, entries: ScopeEntry[]): Promise<Candidate[]> {
  if (!cat.ready || a.clause !== 'from') return [];
  const env = envOf(a, cat);
  const here = entries.filter((e) => e.depth === 0 && e.source.kind === 'table' && e.source.at !== undefined && e.source.at < a.k);
  if (here.length < 2) return [];
  const right = here[here.length - 1].source;
  const rightTable = await resolveTable(env, right.path);
  if (!rightTable) return [];
  const keys = await cat.foreignKeys(rightTable.schema, rightTable.name);
  if (keys.length === 0) return [];
  const out: Candidate[] = [];
  const q = (source: typeof right) => sourceRef(a.dialect, source) ?? '';
  for (const entry of here.slice(0, -1)) {
    const left = entry.source;
    const leftTable = await resolveTable(env, left.path);
    if (!leftTable) continue;
    for (const key of keys) {
      const rightOwns = key.schema === rightTable.schema && key.table === rightTable.name && key.refSchema === leftTable.schema && key.refTable === leftTable.name;
      const leftOwns = key.schema === leftTable.schema && key.table === leftTable.name && key.refSchema === rightTable.schema && key.refTable === rightTable.name;
      if (!rightOwns && !leftOwns) continue;
      const pairs = key.columns.map((column, i) => (rightOwns ? `${q(right)}.${quoteName(a.dialect, column)} = ${q(left)}.${quoteName(a.dialect, key.refColumns[i])}` : `${q(left)}.${quoteName(a.dialect, column)} = ${q(right)}.${quoteName(a.dialect, key.refColumns[i])}`));
      const text = pairs.join(' AND ');
      out.push({ label: text, kind: 'join', description: `foreign key ${key.name}`, group: G.first });
    }
  }
  return out;
}

/** Columns of one source, written `alias.name` when `qualify` is set; `base` keeps the sources apart in the order. */
function columnList(a: Analysis, cols: readonly Col[], source: string | undefined, qualify: boolean, group: number, base = 0, ref = source): Candidate[] {
  return cols.map((c, i): Candidate => {
    const name = quoteName(a.dialect, c.name);
    const text = qualify && source ? `${ref ?? quoteName(a.dialect, source)}.${name}` : name;
    return { label: qualify && source ? `${source}.${c.name}` : c.name, kind: 'column', insert: text === c.name ? undefined : text, description: colDescription(c), detail: source ? `${source}.${c.name}` : undefined, group, rank: base + (c.ordinal ?? i) };
  });
}

async function functionsOf(a: Analysis, cat: CatalogView, kinds: readonly FunctionInfo['kind'][], extra: boolean): Promise<Candidate[]> {
  const out: Candidate[] = [];
  if (extra) out.push(...builtinCandidates(a.dialect).filter((c) => c.kind !== 'procedure' && !FROM_FUNCTIONS.has(c.label.toLowerCase())));
  if (cat.ready) {
    const schemas = await searchedSchemas(cat);
    const lists = await Promise.all(schemas.map((s) => cat.functions(s)));
    for (const fns of lists) {
      const wanted = fns.some((f) => !kinds.includes(f.kind)) ? fns.filter((f) => kinds.includes(f.kind)) : fns;
      out.push(...functionCandidates(a.dialect, wanted));
    }
  }
  return out;
}

async function columnSlot(a: Analysis, cat: CatalogView, kw: (w: string) => string, withColumns: boolean): Promise<Candidate[]> {
  const env = envOf(a, cat);
  const ctes = ctesOf(a.block);
  const entries = withColumns ? scopeOf(a) : [];
  const dialect = a.dialect;

  if (a.qualifier.length > 0) {
    const q = a.qualifier;
    if (q.length === 1) {
      const hit = entries.find((e) => isNamed(dialect, e.source, q[0]));
      if (hit) return columnList(a, await sourceColumns(env, hit.source, ctes), undefined, false, G.main);
      const w = q[0].text.toLowerCase();
      if ((w === 'inserted' || w === 'deleted' || w === 'new' || w === 'old') && a.block.clauses.some((c) => c.kind === 'output' || c.kind === 'returning')) {
        const first = entries[0];
        if (first) return columnList(a, await sourceColumns(env, first.source, ctes), undefined, false, G.main);
      }
    }
    if (!cat.ready) return [];
    const table = await resolveTable(env, q);
    if (table) return columnList(a, await sourceColumns(env, { kind: 'table', path: [...q] }, ctes), undefined, false, G.main);
    if (q.length === 1) {
      // a schema: its tables (to go on with a column) and its functions
      const schema = catalogName(dialect, q[0]);
      const [objects, functions] = await Promise.all([cat.objects(schema), cat.functions(schema)]);
      return [...objectCandidates(dialect, schema, objects), ...functionCandidates(dialect, functions)];
    }
    return [];
  }

  const out: Candidate[] = [];
  if (withColumns) {
    const lists = await Promise.all(entries.map((e) => sourceColumns(env, e.source, ctes)));
    const seenIn = new Map<string, number>();
    lists.forEach((cols, i) => {
      for (const c of cols) {
        const key = `${entries[i].depth}\u0001${fold(dialect, { text: c.name, quoted: false })}`;
        seenIn.set(key, (seenIn.get(key) ?? 0) + 1);
      }
    });
    const shadowed = (c: Col, depth: number): boolean => {
      for (let d = 0; d < depth; d++) if (seenIn.has(`${d}\u0001${fold(dialect, { text: c.name, quoted: false })}`)) return true;
      return false;
    };
    entries.forEach((entry, i) => {
      const cols = lists[i].filter((c) => !shadowed(c, entry.depth));
      const name = sourceName(entry.source);
      const ref = sourceRef(a.dialect, entry.source);
      const ambiguous = (c: Col) => (seenIn.get(`${entry.depth}\u0001${fold(dialect, { text: c.name, quoted: false })}`) ?? 0) > 1;
      const plain = cols.filter((c) => !ambiguous(c));
      const dup = cols.filter(ambiguous);
      const base = i * 100_000;
      out.push(...columnList(a, plain, name, false, entry.depth === 0 ? G.main : G.alias, base, ref).map((c) => ({ ...c, detail: name ? `${name} · ${c.label}` : undefined })));
      out.push(...columnList(a, dup, name, true, entry.depth === 0 ? G.main : G.alias, base, ref));
      if (name && entry.depth === 0) out.push({ label: name, kind: 'alias', insert: ref === name ? undefined : ref, description: entry.source.alias ? sourceLabel(entry) : 'table', group: G.alias });
    });
    if (a.clause === 'order' || a.clause === 'group' || a.clause === 'having') {
      const known = new Set(out.map((c) => c.label.toLowerCase()));
      for (const output of outputsOf(a.parsed, a.block)) {
        if (output.name && !known.has(output.name.toLowerCase())) out.push({ label: output.name, kind: 'alias', description: 'select list', group: G.main });
      }
    }
    const first = a.before[a.before.length - 1];
    if (first?.up === 'ON') out.push(...(await joinConditions(a, cat, entries)));
  }
  out.push(...(await functionsOf(a, cat, ['function', 'aggregate'], true)));
  if (dialect === 'mssql') {
    out.push(...a.variables.map((v): Candidate => ({ label: v, kind: 'variable', description: 'variable', group: G.main })));
    out.push(...MSSQL_GLOBALS.map((v): Candidate => ({ label: v, kind: 'variable', description: 'system variable', group: G.fn })));
  }
  const first = a.before[a.before.length - 1];
  const operandStart = ['CASE', 'NOT', 'EXISTS', ...VALUE_WORDS[dialect]];
  if (first?.up === 'SELECT') operandStart.push('DISTINCT', 'ALL', ...(dialect === 'mssql' ? ['TOP'] : []));
  if (first?.ch === '(') operandStart.push('SELECT');
  if (dialect === 'pg') operandStart.push('INTERVAL', 'ARRAY');
  if (dialect === 'mysql') operandStart.push('INTERVAL');
  if (dialect === 'oracle') operandStart.push('INTERVAL', 'DATE', 'TIMESTAMP');
  out.push(...keywordCandidates(operandStart, kw));
  return out;
}

const sourceLabel = (entry: ScopeEntry): string => {
  const s = entry.source;
  return s.kind === 'subquery' ? 'subquery' : s.path.map((n: Name) => n.text).join('.');
};

async function columnListSlot(a: Analysis, cat: CatalogView): Promise<Candidate[]> {
  if (!a.listOf) return [];
  const cols = await sourceColumns(envOf(a, cat), a.listOf, ctesOf(a.block));
  return columnList(a, cols, undefined, false, G.main);
}

async function routineSlot(a: Analysis, cat: CatalogView): Promise<Candidate[]> {
  const out: Candidate[] = [];
  if (a.qualifier.length > 0) {
    if (!cat.ready) return [];
    const schema = catalogName(a.dialect, a.qualifier[a.qualifier.length - 1]);
    return [...functionCandidates(a.dialect, await cat.functions(schema))];
  }
  if (cat.ready) {
    const schemas = await searchedSchemas(cat);
    const lists = await Promise.all(schemas.map((s) => cat.functions(s)));
    for (const fns of lists) out.push(...functionCandidates(a.dialect, a.dialect === 'pg' ? fns.filter((f) => f.kind === 'procedure') : fns));
    out.push(...schemaCandidates(a.dialect, await cat.schemas()));
  }
  if (a.dialect === 'mssql') out.push(...builtinCandidates('mssql').filter((c) => c.kind === 'procedure'));
  return out;
}

/** What to offer at the cursor of an analysis. */
export async function complete(a: Analysis, cat: CatalogView, options: CompleteOptions): Promise<Candidate[]> {
  const kw = keywordCaser(a, options);
  switch (a.slot) {
    case 'none':
      return [];
    case 'statement':
      return keywordCandidates([...STATEMENTS.common, ...STATEMENTS[a.dialect]], kw, G.main);
    case 'after-operand':
      return continuation(a, kw);
    case 'type':
      return typeCandidates(a.dialect);
    case 'table':
      return tableSlot(a, cat, kw);
    case 'routine':
      return routineSlot(a, cat);
    case 'column-list':
      return columnListSlot(a, cat);
    case 'value':
      return columnSlot(a, cat, kw, false);
    case 'column':
      return columnSlot(a, cat, kw, true);
  }
}
