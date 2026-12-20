import { tr } from '../shared/translate.ts';
import type { Pin } from '../core/pinStore.ts';
import { quoteIdent } from '../sql/dialect.ts';
import type { EngineKind } from '../worker/protocol.ts';
import type { ColumnInfo, FunctionInfo, ObjectInfo, ObjectKind, TriggerInfo } from '../worker/protocol.ts';

/** The lists of a schema: tables and views come from one query, routines and triggers from one each. */
export type FolderKind = 'tables' | 'views' | 'functions' | 'procedures' | 'triggers';
type ObjectFolder = 'tables' | 'views';

export type Node =
  // a folder of the connection list (`path`: its name, with the ones it is inside in front, split by /)
  | { kind: 'group'; path: string }
  | { kind: 'connection'; conn: string }
  | { kind: 'schema'; conn: string; schema: string }
  | { kind: 'folder'; conn: string; schema: string; folder: FolderKind; count: number }
  // `pinned`: shown in the Pinned section, which has its own ids (the same table can be open in the tree twice)
  | { kind: 'object'; conn: string; schema: string; name: string; objectKind: ObjectKind; estimatedRows: number | null; pinned?: true }
  | { kind: 'column'; conn: string; schema: string; object: string; column: ColumnInfo; pinned?: true }
  | { kind: 'routine'; conn: string; schema: string; routine: FunctionInfo }
  | { kind: 'trigger'; conn: string; schema: string; trigger: TriggerInfo }
  | { kind: 'pinned'; conn: string; count: number }
  // a pin whose table or view is no longer in the database (dropped or renamed)
  | { kind: 'missing'; conn: string; schema: string; name: string }
  // Redis: a server, one of its databases, a folder of keys (what the keys have in front of their delimiter) and a key
  | { kind: 'redisConn'; conn: string }
  | { kind: 'redisDb'; conn: string; db: number; keys: number }
  | { kind: 'redisFolder'; conn: string; db: number; prefix: string; name: string; count: number }
  | { kind: 'redisKey'; conn: string; db: number; key: string; label: string; type: string; ttl: number }
  // MongoDB: a server, one of its databases and one of its collections (or views)
  | { kind: 'mongoConn'; conn: string }
  | { kind: 'mongoDb'; conn: string; db: string; size: number }
  | { kind: 'mongoColl'; conn: string; db: string; coll: string; type: 'collection' | 'view' | 'timeseries'; count: number | undefined }
  | { kind: 'message'; id: string; text: string; severity: 'info' | 'error'; conn?: string };

export type ConnectionNode = Extract<Node, { kind: 'connection' }>;
export type GroupNode = Extract<Node, { kind: 'group' }>;
export type SchemaNode = Extract<Node, { kind: 'schema' }>;
export type FolderNode = Extract<Node, { kind: 'folder' }>;
export type ObjectNode = Extract<Node, { kind: 'object' }>;
export type PinnedNode = Extract<Node, { kind: 'pinned' }>;
export type RoutineNode = Extract<Node, { kind: 'routine' }>;
export type TriggerNode = Extract<Node, { kind: 'trigger' }>;
export type RedisNode = Extract<Node, { kind: 'redisConn' | 'redisDb' | 'redisFolder' | 'redisKey' }>;

export type MongoNode = Extract<Node, { kind: 'mongoConn' | 'mongoDb' | 'mongoColl' }>;

export const isMongoNode = (node: Node | undefined): node is MongoNode => node !== undefined && (node.kind === 'mongoConn' || node.kind === 'mongoDb' || node.kind === 'mongoColl');

export const isRedisNode = (node: Node | undefined): node is RedisNode => node !== undefined && (node.kind === 'redisConn' || node.kind === 'redisDb' || node.kind === 'redisFolder' || node.kind === 'redisKey');

// Made on first use: building a collator costs several milliseconds, and activation is on a budget.
let collator: Intl.Collator | undefined;

export const naturalCompare = (a: string, b: string): number => (collator ??= new Intl.Collator('en', { numeric: true, sensitivity: 'base' })).compare(a, b);

export const folderOf = (kind: ObjectKind): ObjectFolder => (kind === 'view' || kind === 'matview' ? 'views' : 'tables');

// The cache hands back the same array until it reloads, so sorting thousands of names happens once per load, not per expansion.
const splits = new WeakMap<readonly ObjectInfo[], Record<ObjectFolder, ObjectInfo[]>>();

export function splitObjects(objects: readonly ObjectInfo[]): Record<ObjectFolder, ObjectInfo[]> {
  const cached = splits.get(objects);
  if (cached) return cached;
  const out: Record<ObjectFolder, ObjectInfo[]> = { tables: [], views: [] };
  for (const object of objects) out[folderOf(object.kind)].push(object);
  out.tables.sort((a, b) => naturalCompare(a.name, b.name));
  out.views.sort((a, b) => naturalCompare(a.name, b.name));
  splits.set(objects, out);
  return out;
}

const routineSplits = new WeakMap<readonly FunctionInfo[], { functions: FunctionInfo[]; procedures: FunctionInfo[] }>();

/** Procedures apart from the rest (functions, aggregates), each by name and then by parameters, so overloads stay together. */
export function splitRoutines(routines: readonly FunctionInfo[]): { functions: FunctionInfo[]; procedures: FunctionInfo[] } {
  const cached = routineSplits.get(routines);
  if (cached) return cached;
  const out: { functions: FunctionInfo[]; procedures: FunctionInfo[] } = { functions: [], procedures: [] };
  for (const routine of routines) (routine.kind === 'procedure' ? out.procedures : out.functions).push(routine);
  const order = (a: FunctionInfo, b: FunctionInfo): number => naturalCompare(a.name, b.name) || naturalCompare(a.args, b.args);
  out.functions.sort(order);
  out.procedures.sort(order);
  routineSplits.set(routines, out);
  return out;
}

export const formatCount = (n: number): string => n.toLocaleString('en');

export function formatRows(rows: number | null): string | undefined {
  if (rows === null || rows < 0) return undefined;
  const short = (value: number, unit: string, digits: number) => `${value.toFixed(digits).replace(/\.0$/, '')}${unit}`;
  let text: string;
  if (rows < 1_000) text = String(rows);
  else if (rows < 1_000_000) text = short(rows / 1_000, 'K', rows < 10_000 ? 1 : 0);
  else if (rows < 1_000_000_000) text = short(rows / 1_000_000, 'M', rows < 10_000_000 ? 1 : 0);
  else text = short(rows / 1_000_000_000, 'B', 1);
  return tr('~{0} {1}', text, tr(rows === 1 ? 'row' : 'rows'));
}

// The tree is narrow: PostgreSQL's long type names are shown with the aliases people actually type.
const TYPE_ALIASES: [RegExp, string][] = [
  [/^timestamp with time zone/, 'timestamptz'],
  [/^timestamp without time zone/, 'timestamp'],
  [/^time with time zone/, 'timetz'],
  [/^time without time zone/, 'time'],
  [/^character varying/, 'varchar'],
  [/^character(?=\(|$)/, 'char'],
];

export function shortType(type: string): string {
  for (const [pattern, alias] of TYPE_ALIASES) if (pattern.test(type)) return type.replace(pattern, alias);
  return type;
}

export const describeColumn = (column: ColumnInfo): string => {
  const type = shortType(column.type);
  return column.nullable ? type : `${type} · ${tr('not null')}`;
};

export const quoteIdentifier = (engine: EngineKind, name: string): string => quoteIdent(engine, name);

export const qualifiedName = (engine: EngineKind, ...parts: string[]): string => parts.map((p) => quoteIdentifier(engine, p)).join('.');

// Ids must be unique tree-wide: a table called "tables" must not collide with the Tables folder, so every kind gets a prefix.
const SEP = '\u0001';

export function nodeId(node: Node): string {
  switch (node.kind) {
    case 'group':
      return `g${SEP}${node.path}`;
    case 'connection':
      return `c${SEP}${node.conn}`;
    case 'schema':
      return `s${SEP}${node.conn}${SEP}${node.schema}`;
    case 'folder':
      return `f${SEP}${node.conn}${SEP}${node.schema}${SEP}${node.folder}`;
    case 'object':
      return `${node.pinned ? 'po' : 'o'}${SEP}${node.conn}${SEP}${node.schema}${SEP}${node.name}`;
    case 'column':
      return `${node.pinned ? 'pk' : 'k'}${SEP}${node.conn}${SEP}${node.schema}${SEP}${node.object}${SEP}${node.column.name}`;
    case 'pinned':
      return `p${SEP}${node.conn}`;
    case 'missing':
      return `x${SEP}${node.conn}${SEP}${node.schema}${SEP}${node.name}`;
    // overloads share a name: the server's id tells them apart (the parameters will do when a catalog has none)
    case 'routine':
      return `r${SEP}${node.conn}${SEP}${node.schema}${SEP}${node.routine.kind}${SEP}${node.routine.name}${SEP}${node.routine.id ?? node.routine.args}`;
    case 'trigger':
      return `t${SEP}${node.conn}${SEP}${node.schema}${SEP}${node.trigger.id}`;
    case 'redisConn':
      return `rc${SEP}${node.conn}`;
    case 'redisDb':
      return `rd${SEP}${node.conn}${SEP}${node.db}`;
    case 'redisFolder':
      return `rf${SEP}${node.conn}${SEP}${node.db}${SEP}${node.prefix}`;
    case 'redisKey':
      return `rk${SEP}${node.conn}${SEP}${node.db}${SEP}${node.key}`;
    case 'mongoConn':
      return `mc${SEP}${node.conn}`;
    case 'mongoDb':
      return `md${SEP}${node.conn}${SEP}${node.db}`;
    case 'mongoColl':
      return `mo${SEP}${node.conn}${SEP}${node.db}${SEP}${node.coll}`;
    case 'message':
      return `m${SEP}${node.id}`;
  }
}

/** The nodes of the Pinned section: each pin as the table or view it names, or as a pin with nothing behind it any more. `objects` holds the object list of each schema that has pins. */
export function pinnedNodes(conn: string, pins: readonly Pin[], objects: ReadonlyMap<string, readonly ObjectInfo[]>): Node[] {
  const byName = new Map<string, Map<string, ObjectInfo>>();
  const lookup = (schema: string): Map<string, ObjectInfo> => {
    let names = byName.get(schema);
    if (!names) {
      names = new Map((objects.get(schema) ?? []).map((o) => [o.name, o]));
      byName.set(schema, names);
    }
    return names;
  };
  return pins.map((pin): Node => {
    const found = lookup(pin.schema).get(pin.name);
    return found
      ? { kind: 'object', conn, schema: pin.schema, name: pin.name, objectKind: found.kind, estimatedRows: found.estimatedRows, pinned: true }
      : { kind: 'missing', conn, schema: pin.schema, name: pin.name };
  });
}
