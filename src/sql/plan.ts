import { tr } from '../shared/translate.ts';
// Query plans: what to ask each engine for, and how its answer becomes one tree that a page can draw. PostgreSQL answers with JSON, SQL Server
// with XML (the "showplan"), MySQL with a text tree or a table, SQLite with a table of lines that point at their parent and Oracle with the rows of
// its plan table. Every answer is read into the same PlanNode. Pure: no VS Code, no drivers.
import type { EngineKind } from '../worker/protocol.ts';

export interface PlanNode {
  id: number;
  /** The operation: `Seq Scan`, `Hash Join`, `Clustered Index Seek`… */
  name: string;
  /** What it works on: a table, an index or a CTE. */
  target?: string;
  /** More about it, one fact a line (the condition, the sort key, the rows it threw away…). */
  detail: string[];
  /** The planner's cost of this node and everything below it, and of this node alone (the units are the engine's own). */
  cost?: number;
  selfCost?: number;
  /** Rows the planner expects out of it. */
  rows?: number;
  /** Rows it really gave, and the time it really took (all runs of it, with what is below it, and alone): only when the query was run. */
  actualRows?: number;
  ms?: number;
  selfMs?: number;
  /** Times it ran. */
  loops?: number;
  /** What is wrong with it, as the engine says it. */
  warnings: string[];
  children: PlanNode[];
}

export interface Plan {
  engine: EngineKind;
  /** The query was run (the times and the rows are real). */
  analyzed: boolean;
  root: PlanNode;
  nodes: number;
  totalCost?: number;
  planningMs?: number;
  executionMs?: number;
  notes: string[];
  /** What the engine answered, as text. */
  raw: string;
}

export type PlanKind = 'pg-json' | 'mssql-xml' | 'mysql-tree' | 'mysql-table' | 'sqlite' | 'oracle';

export interface Attempt {
  kind: PlanKind;
  /** What is sent, one batch each, on a connection of its own. */
  units: string[];
  /** The statement of `units` whose last result set is the plan. */
  pick: number;
}

/** Whether the engine can run a query and say what really happened. */
export const canAnalyze = (engine: EngineKind): boolean => engine === 'pg' || engine === 'mssql' || engine === 'mysql';

/** The statement without the `;` that ends it and the comments in front of it. */
export const cleanStatement = (sql: string): string => sql.trim().replace(/[;\s]+$/, '');

let oracleSerial = 0;

/**
 * What to send, in the order to try. A query that is run to be measured is run inside a transaction that is rolled back, so that
 * a DELETE that is being analyzed deletes nothing.
 */
export function explainAttempts(engine: EngineKind, statement: string, analyze: boolean): Attempt[] {
  const sql = cleanStatement(statement);
  switch (engine) {
    case 'pg':
      return analyze
        ? [{ kind: 'pg-json', units: ['BEGIN', `EXPLAIN (ANALYZE, BUFFERS, VERBOSE false, FORMAT JSON) ${sql}`, 'ROLLBACK'], pick: 1 }]
        : [{ kind: 'pg-json', units: [`EXPLAIN (FORMAT JSON) ${sql}`], pick: 0 }];
    case 'mssql':
      return analyze
        ? [{ kind: 'mssql-xml', units: ['SET STATISTICS XML ON', 'BEGIN TRANSACTION', sql, 'ROLLBACK TRANSACTION', 'SET STATISTICS XML OFF'], pick: 2 }]
        : [{ kind: 'mssql-xml', units: ['SET SHOWPLAN_XML ON', sql, 'SET SHOWPLAN_XML OFF'], pick: 1 }];
    case 'mysql':
      return analyze
        ? [
            { kind: 'mysql-tree', units: ['START TRANSACTION', `EXPLAIN ANALYZE ${sql}`, 'ROLLBACK'], pick: 1 },
            // MariaDB's name for it
            { kind: 'mysql-table', units: ['START TRANSACTION', `ANALYZE ${sql}`, 'ROLLBACK'], pick: 1 },
          ]
        : [
            { kind: 'mysql-tree', units: [`EXPLAIN FORMAT=TREE ${sql}`], pick: 0 },
            { kind: 'mysql-table', units: [`EXPLAIN ${sql}`], pick: 0 },
          ];
    case 'sqlite':
      return [{ kind: 'sqlite', units: [`EXPLAIN QUERY PLAN ${sql}`], pick: 0 }];
    case 'oracle': {
      const id = `DBX${Date.now().toString(36).toUpperCase()}${++oracleSerial}`;
      return [
        {
          kind: 'oracle',
          units: [
            `EXPLAIN PLAN SET STATEMENT_ID = '${id}' FOR ${sql}`,
            `SELECT id, parent_id, operation, options, object_name, cost, cardinality, bytes FROM plan_table WHERE statement_id = '${id}' ORDER BY id`,
            `DELETE FROM plan_table WHERE statement_id = '${id}'`,
          ],
          pick: 1,
        },
      ];
    }
  }
}

// ---- reading the answers -------------------------------------------------------------------------------------------------------------

type Rows = (string | null)[][];

const num = (value: unknown): number | undefined => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

function finish(engine: EngineKind, kind: PlanKind, analyzed: boolean, root: PlanNode, raw: string, extra: Partial<Plan> = {}): Plan {
  let nodes = 0;
  let next = 0;
  const walk = (n: PlanNode): void => {
    nodes++;
    n.id = next++;
    for (const c of n.children) walk(c);
  };
  walk(root);
  return { engine, analyzed, root, nodes, notes: [], raw, ...extra, ...(extra.totalCost === undefined && root.cost !== undefined ? { totalCost: root.cost } : {}) };
}

const node = (name: string, extra: Partial<PlanNode> = {}): PlanNode => ({ id: 0, name, detail: [], warnings: [], children: [], ...extra });

/** Costs that add up (PostgreSQL, SQL Server, Oracle give the cost of a node with what is under it): a node's own is what is left. */
function selfCosts(n: PlanNode): void {
  for (const c of n.children) selfCosts(c);
  if (n.cost !== undefined) n.selfCost = Math.max(0, n.cost - n.children.reduce((s, c) => s + (c.cost ?? 0), 0));
}

function selfTimes(n: PlanNode): void {
  for (const c of n.children) selfTimes(c);
  if (n.ms !== undefined) n.selfMs = Math.max(0, n.ms - n.children.reduce((s, c) => s + (c.ms ?? 0), 0));
}

export function parsePlan(engine: EngineKind, kind: PlanKind, columns: string[], rows: Rows): Plan {
  switch (kind) {
    case 'pg-json':
      return parsePg(rows);
    case 'mssql-xml':
      return parseMssql(rows);
    case 'mysql-tree':
      return parseMysqlTree(rows);
    case 'mysql-table':
      return parseMysqlTable(columns, rows);
    case 'sqlite':
      return parseSqlite(rows);
    case 'oracle':
      return parseOracle(rows);
  }
}

// ---- PostgreSQL ----------------------------------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

const PG_FACTS: [string, string][] = [
  ['Join Type', 'Join'],
  ['Index Cond', 'Index condition'],
  ['Recheck Cond', 'Recheck'],
  ['Hash Cond', 'Hash condition'],
  ['Merge Cond', 'Merge condition'],
  ['Join Filter', 'Join filter'],
  ['Filter', 'Filter'],
  ['Sort Key', 'Sort key'],
  ['Sort Method', 'Sort method'],
  ['Group Key', 'Group by'],
  ['Strategy', 'Strategy'],
  ['Parent Relationship', 'As'],
  ['Subplan Name', 'Subplan'],
];

function pgNode(plan: Json, analyzed: boolean): PlanNode {
  const loops = num(plan['Actual Loops']);
  const name = String(plan['Node Type'] ?? 'Node');
  const index = typeof plan['Index Name'] === 'string' ? (plan['Index Name'] as string) : undefined;
  const relation = typeof plan['Relation Name'] === 'string' ? (plan['Relation Name'] as string) : typeof plan['CTE Name'] === 'string' ? (plan['CTE Name'] as string) : undefined;
  const alias = typeof plan['Alias'] === 'string' && plan['Alias'] !== relation ? ` (${plan['Alias'] as string})` : '';
  const n = node(name, {
    target: relation ? `${typeof plan['Schema'] === 'string' ? `${plan['Schema'] as string}.` : ''}${relation}${alias}` : undefined,
    cost: num(plan['Total Cost']),
    rows: num(plan['Plan Rows']),
    ...(analyzed ? { actualRows: (num(plan['Actual Rows']) ?? 0) * (loops ?? 1), loops, ms: (num(plan['Actual Total Time']) ?? 0) * (loops ?? 1) } : {}),
  });
  if (index) n.detail.push(`Index: ${index}`);
  for (const [key, label] of PG_FACTS) {
    const v = plan[key];
    if (v !== undefined && v !== null && String(v) !== '') n.detail.push(`${label}: ${Array.isArray(v) ? v.join(', ') : String(v)}`);
  }
  const removed = num(plan['Rows Removed by Filter']);
  if (removed) n.detail.push(`Rows removed by the filter: ${removed.toLocaleString('en')}${loops && loops > 1 ? ' (per run)' : ''}`);
  const read = num(plan['Shared Read Blocks']);
  const hit = num(plan['Shared Hit Blocks']);
  if (read !== undefined || hit !== undefined) n.detail.push(`Blocks: ${hit ?? 0} from cache, ${read ?? 0} read`);
  if (analyzed && (num(plan['Plan Rows']) ?? 0) > 0 && n.actualRows !== undefined) {
    const ratio = n.actualRows / Math.max(1, (num(plan['Plan Rows']) ?? 1) * (loops ?? 1));
    if (ratio > 10 || ratio < 0.1) n.warnings.push(`The planner expected ${(num(plan['Plan Rows']) ?? 0).toLocaleString('en')} rows and got ${n.actualRows.toLocaleString('en')}: its statistics may be out of date (ANALYZE).`);
  }
  for (const child of (plan['Plans'] as Json[] | undefined) ?? []) n.children.push(pgNode(child, analyzed));
  return n;
}

function parsePg(rows: Rows): Plan {
  const raw = rows[0]?.[0] ?? '';
  const parsed = JSON.parse(raw) as Json[];
  const top = parsed[0];
  if (!top || typeof top['Plan'] !== 'object') throw new Error(tr('PostgreSQL did not answer with a plan.'));
  const analyzed = top['Execution Time'] !== undefined;
  const root = pgNode(top['Plan'] as Json, analyzed);
  selfCosts(root);
  if (analyzed) selfTimes(root);
  return finish('pg', 'pg-json', analyzed, root, JSON.stringify(parsed, null, 2), { planningMs: num(top['Planning Time']), executionMs: num(top['Execution Time']) });
}

// ---- SQL Server ----------------------------------------------------------------------------------------------------------------------

interface XmlEl {
  name: string;
  attrs: Record<string, string>;
  children: XmlEl[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeEntities = (s: string): string => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e.toLowerCase()]));

/** Enough XML for a showplan: elements and attributes (text, comments, CDATA and the prolog are skipped). */
export function parseXml(text: string): XmlEl {
  const root: XmlEl = { name: '#document', attrs: {}, children: [] };
  const stack: XmlEl[] = [root];
  const tag = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  for (let m = tag.exec(text); m; m = tag.exec(text)) {
    if (m[1] !== undefined) {
      if (stack.length > 1) stack.pop();
    } else if (m[2] !== undefined) {
      const attrs: Record<string, string> = {};
      for (const a of m[3].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = decodeEntities(a[2] ?? a[3] ?? '');
      const el: XmlEl = { name: m[2].replace(/^[^:]*:/, ''), attrs, children: [] };
      stack[stack.length - 1].children.push(el);
      if (m[4] !== '/') stack.push(el);
    }
  }
  return root;
}

/** Elements of the tree under `el` with this name, without going down into another RelOp. */
function within(el: XmlEl, name: string, into: XmlEl[] = []): XmlEl[] {
  for (const c of el.children) {
    if (c.name === name) into.push(c);
    if (c.name !== 'RelOp') within(c, name, into);
  }
  return into;
}

function mssqlNode(rel: XmlEl, analyzed: boolean): PlanNode {
  const a = rel.attrs;
  const physical = a['PhysicalOp'] ?? 'Operator';
  const logical = a['LogicalOp'];
  const n = node(logical && logical !== physical ? `${physical} (${logical})` : physical, { cost: num(a['EstimatedTotalSubtreeCost']), rows: num(a['EstimateRows']) });
  const object = within(rel, 'Object')[0];
  if (object) n.target = [object.attrs['Schema'], object.attrs['Table'], object.attrs['Index'] ? `(${object.attrs['Index'].replace(/^\[|\]$/g, '')})` : undefined].filter(Boolean).map((s) => s!.replace(/^\[|\]$/g, '')).join('.').replace(/\.\(/, ' (');
  for (const p of within(rel, 'ScalarOperator').slice(0, 3)) if (p.attrs['ScalarString']) n.detail.push(`Predicate: ${p.attrs['ScalarString']}`);
  if (a['EstimateIO'] && a['EstimateCPU']) n.detail.push(`Estimated I/O ${a['EstimateIO']}, CPU ${a['EstimateCPU']}`);
  if (a['Parallel'] === '1') n.detail.push('Runs in parallel');
  const runtime = within(rel, 'RunTimeInformation')[0];
  if (analyzed && runtime) {
    let rows = 0;
    let ms = 0;
    let loops = 0;
    for (const t of runtime.children) {
      rows += num(t.attrs['ActualRows']) ?? 0;
      ms = Math.max(ms, num(t.attrs['ActualElapsedms']) ?? 0);
      loops = Math.max(loops, num(t.attrs['ActualExecutions']) ?? 0);
    }
    n.actualRows = rows;
    n.ms = ms;
    n.loops = loops;
  }
  for (const w of within(rel, 'Warnings')) {
    for (const k of Object.keys(w.attrs)) n.warnings.push(`Warning: ${k}`);
    for (const c of w.children) n.warnings.push(`Warning: ${c.name}${c.attrs['ConvertIssue'] ? ` (${c.attrs['ConvertIssue']})` : ''}`);
  }
  for (const child of within(rel, 'RelOp')) n.children.push(mssqlNode(child, analyzed));
  return n;
}

function parseMssql(rows: Rows): Plan {
  const raw = rows[0]?.[0] ?? '';
  const doc = parseXml(raw);
  const find = (el: XmlEl, name: string, out: XmlEl[] = []): XmlEl[] => {
    for (const c of el.children) {
      if (c.name === name) out.push(c);
      find(c, name, out);
    }
    return out;
  };
  const top = find(doc, 'RelOp')[0];
  if (!top) throw new Error(tr('SQL Server did not answer with a plan.'));
  const analyzed = find(doc, 'RunTimeInformation').length > 0;
  const root = mssqlNode(top, analyzed);
  selfCosts(root);
  const notes: string[] = [];
  for (const missing of find(doc, 'MissingIndex')) {
    const columns = find(missing, 'Column').map((c) => c.attrs['Name']).join(', ');
    notes.push(`Missing index on ${missing.attrs['Schema'] ?? ''}${missing.attrs['Table'] ?? ''}: ${columns}`);
  }
  const stmt = find(doc, 'StmtSimple')[0];
  if (stmt?.attrs['StatementEstRows'] && !root.rows) root.rows = num(stmt.attrs['StatementEstRows']);
  if (analyzed) {
    // the times of a plan are the time each operator took with what is under it, in this engine too
    selfTimes(root);
  }
  return finish('mssql', 'mssql-xml', analyzed, root, raw, { notes, totalCost: num(stmt?.attrs['StatementSubTreeCost']) ?? root.cost });
}

// ---- MySQL and MariaDB ---------------------------------------------------------------------------------------------------------------

/** `-> Nested loop inner join  (cost=1.2 rows=3) (actual time=0.1..0.2 rows=3 loops=1)`: a line of the tree, four spaces to a level. */
function parseMysqlTree(rows: Rows): Plan {
  const raw = rows.map((r) => r[0] ?? '').join('\n');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim() !== '');
  const root = node('Query');
  const stack: { depth: number; node: PlanNode }[] = [{ depth: -1, node: root }];
  let analyzed = false;
  for (const line of lines) {
    const m = /^(\s*)->\s*(.*)$/.exec(line);
    if (!m) {
      // a line without an arrow goes on the node before it
      stack[stack.length - 1].node.detail.push(line.trim());
      continue;
    }
    const depth = Math.floor(m[1].length / 4);
    let text = m[2];
    const n = node('');
    const cost = /\(cost=([\d.eE+-]+)\s+rows=([\d.eE+-]+)\)/.exec(text);
    if (cost) {
      n.cost = num(cost[1]);
      n.rows = num(cost[2]);
      text = text.replace(cost[0], '');
    }
    const actual = /\(actual time=([\d.eE+-]+)\.\.([\d.eE+-]+)\s+rows=([\d.eE+-]+)\s+loops=([\d.eE+-]+)\)/.exec(text);
    if (actual) {
      analyzed = true;
      const loops = num(actual[4]) ?? 1;
      n.loops = loops;
      n.ms = (num(actual[2]) ?? 0) * loops;
      n.actualRows = (num(actual[3]) ?? 0) * loops;
      text = text.replace(actual[0], '');
    }
    if (/\(never executed\)/.test(text)) {
      analyzed = true;
      n.actualRows = 0;
      n.loops = 0;
      text = text.replace('(never executed)', '');
    }
    text = text.trim();
    // `Table scan on t`, `Index lookup on t using idx (a=1)`, `Filter: (x > 1)`
    const on = /^(.*?)\s+on\s+(\S+)(.*)$/.exec(text);
    if (on) {
      n.name = on[1];
      n.target = on[2];
      if (on[3].trim()) n.detail.push(on[3].trim());
    } else if (text.includes(': ')) {
      n.name = text.slice(0, text.indexOf(': '));
      n.detail.push(text.slice(text.indexOf(': ') + 2));
    } else n.name = text;
    while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
    stack[stack.length - 1].node.children.push(n);
    stack.push({ depth, node: n });
  }
  const top = root.children.length === 1 ? root.children[0] : root;
  selfCosts(top);
  if (analyzed) selfTimes(top);
  return finish('mysql', 'mysql-tree', analyzed, top, raw);
}

/** The classic table: one line for each table the query reads (and, for MariaDB's ANALYZE, what really happened). */
function parseMysqlTable(columns: string[], rows: Rows): Plan {
  const col = (name: string): number => columns.findIndex((c) => c.toLowerCase() === name);
  const at = { id: col('id'), type: col('select_type'), table: col('table'), access: col('type'), key: col('key'), keys: col('possible_keys'), rows: col('rows'), filtered: col('filtered'), extra: col('extra'), r: col('r_rows'), ref: col('ref'), rt: col('r_total_time_ms') };
  const root = node('Query');
  const cell = (row: (string | null)[], i: number): string | undefined => (i >= 0 ? (row[i] ?? undefined) : undefined);
  for (const row of rows) {
    const n = node(cell(row, at.access) ? `${cell(row, at.access)}` : (cell(row, at.type) ?? 'Step'), { target: cell(row, at.table), rows: num(cell(row, at.rows)) });
    const facts: [string, string | undefined][] = [
      ['Select', cell(row, at.type)],
      ['Index', cell(row, at.key)],
      ['Could use', cell(row, at.keys)],
      ['Compared with', cell(row, at.ref)],
      ['Filtered', cell(row, at.filtered) ? `${cell(row, at.filtered)}%` : undefined],
      ['Extra', cell(row, at.extra)],
    ];
    for (const [label, value] of facts) if (value) n.detail.push(`${label}: ${value}`);
    if (at.r >= 0) {
      n.actualRows = num(cell(row, at.r));
      const t = num(cell(row, at.rt));
      if (t !== undefined) n.ms = t;
    }
    if (/Using filesort|Using temporary/.test(cell(row, at.extra) ?? '')) n.warnings.push(`Uses ${/filesort/.test(cell(row, at.extra) ?? '') ? 'a sort on disk or in memory' : 'a temporary table'}.`);
    if (cell(row, at.access) === 'ALL') n.warnings.push(tr('Reads the whole table.'));
    root.children.push(n);
  }
  if (root.children.length === 0) throw new Error(tr('The server did not answer with a plan.'));
  const analyzed = at.r >= 0;
  if (analyzed) selfTimes(root);
  const raw = [columns.join('\t'), ...rows.map((r) => r.map((c) => c ?? 'NULL').join('\t'))].join('\n');
  return finish('mysql', 'mysql-table', analyzed, root, raw);
}

// ---- SQLite --------------------------------------------------------------------------------------------------------------------------

function parseSqlite(rows: Rows): Plan {
  const root = node('Query');
  const byId = new Map<number, PlanNode>([[0, root]]);
  for (const row of rows) {
    const id = Number(row[0]);
    const parent = Number(row[1]);
    const text = row[3] ?? '';
    const using = /^(.*?)\s+USING\s+(.*)$/i.exec(text);
    const scan = /^(SCAN|SEARCH)\s+(\S+)(.*)$/i.exec(using ? using[1] : text);
    const n = scan ? node(scan[1].toUpperCase(), { target: scan[2] }) : node(using ? using[1] : text);
    if (scan && scan[3].trim()) n.detail.push(scan[3].trim());
    if (using) n.detail.push(`Using ${using[2]}`);
    if (scan?.[1].toUpperCase() === 'SCAN' && !/USING/i.test(text)) n.warnings.push(tr('Reads the whole table.'));
    if (/TEMP B-TREE/i.test(text)) n.warnings.push('Builds a temporary index or sort.');
    byId.set(id, n);
    (byId.get(parent) ?? root).children.push(n);
  }
  if (root.children.length === 0) throw new Error(tr('SQLite did not answer with a plan.'));
  return finish('sqlite', 'sqlite', false, root, rows.map((r) => `${r[0]}\t${r[1]}\t${r[3] ?? ''}`).join('\n'));
}

// ---- Oracle --------------------------------------------------------------------------------------------------------------------------

function parseOracle(rows: Rows): Plan {
  const byId = new Map<number, PlanNode>();
  let root: PlanNode | undefined;
  for (const row of rows) {
    const id = Number(row[0]);
    const parent = row[1] === null ? undefined : Number(row[1]);
    const n = node([row[2], row[3]].filter(Boolean).join(' ') || 'Operation', { target: row[4] ?? undefined, cost: num(row[5]), rows: num(row[6]) });
    if (num(row[7]) !== undefined) n.detail.push(`Bytes: ${num(row[7])!.toLocaleString('en')}`);
    if (/FULL/.test(row[3] ?? '') && /TABLE ACCESS/.test(row[2] ?? '')) n.warnings.push(tr('Reads the whole table.'));
    byId.set(id, n);
    if (parent === undefined || !byId.has(parent)) root ??= n;
    else byId.get(parent)!.children.push(n);
  }
  if (!root) throw new Error(tr('Oracle did not answer with a plan.'));
  selfCosts(root);
  return finish('oracle', 'oracle', false, root, rows.map((r) => r.map((c) => c ?? '').join('\t')).join('\n'));
}

// ---- for the page --------------------------------------------------------------------------------------------------------------------

/** The nodes in the order a tree shows them, with how deep each is. */
export function flatten(plan: Plan): { node: PlanNode; depth: number }[] {
  const out: { node: PlanNode; depth: number }[] = [];
  const walk = (n: PlanNode, depth: number): void => {
    out.push({ node: n, depth });
    for (const c of n.children) walk(c, depth + 1);
  };
  walk(plan.root, 0);
  return out;
}

/** What share of the whole a node is, 0..1: by time when the query was run, by cost otherwise. */
export function share(plan: Plan, n: PlanNode): number {
  if (plan.analyzed) {
    const time = plan.executionMs ?? plan.root.ms;
    if (time) return Math.min(1, (n.selfMs ?? 0) / time);
  }
  const total = plan.totalCost ?? plan.root.cost;
  if (total && n.selfCost !== undefined) return Math.min(1, n.selfCost / total);
  return 0;
}
