import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  describeColumn,
  folderOf,
  formatCount,
  formatRows,
  naturalCompare,
  nodeId,
  pinnedNodes,
  qualifiedName,
  quoteIdentifier,
  shortType,
  splitObjects,
  splitRoutines,
  type Node,
} from '../src/explorer/model.ts';
import type { FunctionInfo, ObjectInfo } from '../src/worker/protocol.ts';

test('formatRows rounds to a short, honest estimate', () => {
  const cases: [number | null, string | undefined][] = [
    [null, undefined],
    [-1, undefined],
    [0, '~0 rows'],
    [1, '~1 row'],
    [999, '~999 rows'],
    [1_234, '~1.2K rows'],
    [10_000, '~10K rows'],
    [56_789, '~57K rows'],
    [1_500_000, '~1.5M rows'],
    [9_998_640, '~10M rows'],
    [10_002_212, '~10M rows'],
    [2_500_000_000, '~2.5B rows'],
  ];
  for (const [input, expected] of cases) assert.equal(formatRows(input), expected, String(input));
});

test('formatCount uses thousands separators', () => {
  assert.equal(formatCount(5000), '5,000');
});

test('names sort naturally, not lexically', () => {
  const sorted = ['t_10', 't_2', 'T_1', 't_1'].sort(naturalCompare);
  assert.deepEqual(sorted, ['T_1', 't_1', 't_2', 't_10']);
});

test('tables and foreign tables go in Tables, views and materialized views in Views', () => {
  assert.equal(folderOf('table'), 'tables');
  assert.equal(folderOf('foreign'), 'tables');
  assert.equal(folderOf('view'), 'views');
  assert.equal(folderOf('matview'), 'views');
  const objects: ObjectInfo[] = [
    { name: 'v_2', kind: 'view', estimatedRows: null },
    { name: 't_10', kind: 'table', estimatedRows: 5 },
    { name: 'm_1', kind: 'matview', estimatedRows: 7 },
    { name: 't_2', kind: 'table', estimatedRows: 1 },
    { name: 'f_1', kind: 'foreign', estimatedRows: null },
  ];
  const { tables, views } = splitObjects(objects);
  assert.deepEqual(tables.map((o) => o.name), ['f_1', 't_2', 't_10']);
  assert.deepEqual(views.map((o) => o.name), ['m_1', 'v_2']);
});

test('identifiers are quoted per engine, escaping the quote character', () => {
  assert.equal(quoteIdentifier('pg', 'a"b'), '"a""b"');
  assert.equal(quoteIdentifier('mssql', 'a]b'), '[a]]b]');
  assert.equal(qualifiedName('pg', 'public', 'orders', 'id'), '"public"."orders"."id"');
  assert.equal(qualifiedName('mssql', 'dbo', 'orders'), '[dbo].[orders]');
});

test('long PostgreSQL type names get their short aliases', () => {
  const cases: [string, string][] = [
    ['timestamp with time zone', 'timestamptz'],
    ['timestamp(3) without time zone', 'timestamp(3) without time zone'],
    ['timestamp without time zone', 'timestamp'],
    ['time with time zone', 'timetz'],
    ['character varying(255)', 'varchar(255)'],
    ['character(2)', 'char(2)'],
    ['character varying', 'varchar'],
    ['double precision', 'double precision'],
    ['nvarchar', 'nvarchar'],
  ];
  for (const [input, expected] of cases) assert.equal(shortType(input), expected, input);
});

test('columns describe their type and nullability', () => {
  assert.equal(describeColumn({ name: 'a', type: 'integer', nullable: true, isKey: false, kind: 'number' }), 'integer');
  assert.equal(describeColumn({ name: 'a', type: 'integer', nullable: false, isKey: true, kind: 'number' }), 'integer · not null');
});

test('a table named like a folder does not collide with it', () => {
  const folder: Node = { kind: 'folder', conn: 'c', schema: 's', folder: 'tables', count: 1 };
  const table: Node = { kind: 'object', conn: 'c', schema: 's', name: 'tables', objectKind: 'table', estimatedRows: null };
  assert.notEqual(nodeId(folder), nodeId(table));
});

test('splitObjects sorts once per loaded list', () => {
  const objects: ObjectInfo[] = [{ name: 'b', kind: 'table', estimatedRows: null }, { name: 'a', kind: 'table', estimatedRows: null }];
  assert.equal(splitObjects(objects), splitObjects(objects));
  assert.notEqual(splitObjects(objects), splitObjects([...objects]));
});

test('routines: procedures apart, overloads together, sorted once per loaded list', () => {
  const routines: FunctionInfo[] = [
    { name: 'f10', kind: 'function', args: '', returns: 'int' },
    { name: 'p', kind: 'procedure', args: 'x int', returns: '' },
    { name: 'f2', kind: 'function', args: 'b text', returns: 'int' },
    { name: 'f2', kind: 'function', args: 'a int', returns: 'int' },
    { name: 'agg', kind: 'aggregate', args: 'int', returns: 'int' },
  ];
  const split = splitRoutines(routines);
  assert.deepEqual(split.functions.map((f) => `${f.name}(${f.args})`), ['agg(int)', 'f2(a int)', 'f2(b text)', 'f10()']);
  assert.deepEqual(split.procedures.map((f) => f.name), ['p']);
  assert.equal(splitRoutines(routines), split);
  assert.notEqual(splitRoutines([...routines]), split);
});

test('overloads and triggers have ids of their own', () => {
  const routine = (id: string | undefined, args = ''): Node => ({ kind: 'routine', conn: 'c', schema: 's', routine: { name: 'f', kind: 'function', args, returns: 'int', id } });
  assert.notEqual(nodeId(routine('1')), nodeId(routine('2')));
  assert.notEqual(nodeId(routine(undefined, 'a int')), nodeId(routine(undefined, 'b int')));
  const trigger = (id: string): Node => ({ kind: 'trigger', conn: 'c', schema: 's', trigger: { name: 'tr', table: 't', id, summary: 'AFTER INSERT', enabled: true } });
  assert.notEqual(nodeId(trigger('1')), nodeId(trigger('2')));
  assert.notEqual(nodeId(routine('1')), nodeId(trigger('1')));
});

test('node ids are unique across kinds and parents', () => {
  const column = { name: 'id', type: 'int', nullable: false, isKey: true, kind: 'number' as const };
  const nodes: Node[] = [
    { kind: 'folder', conn: 'c', schema: 's', folder: 'functions', count: 1 },
    { kind: 'folder', conn: 'c', schema: 's', folder: 'procedures', count: 1 },
    { kind: 'folder', conn: 'c', schema: 's', folder: 'triggers', count: 1 },
    { kind: 'routine', conn: 'c', schema: 's', routine: { name: 'tables', kind: 'function', args: '', returns: 'int', id: '7' } },
    { kind: 'trigger', conn: 'c', schema: 's', trigger: { name: 'tables', table: 't', id: '7', summary: 'AFTER INSERT', enabled: true } },
    { kind: 'connection', conn: 'c' },
    { kind: 'schema', conn: 'c', schema: 's' },
    { kind: 'folder', conn: 'c', schema: 's', folder: 'tables', count: 1 },
    { kind: 'folder', conn: 'c', schema: 's', folder: 'views', count: 1 },
    { kind: 'object', conn: 'c', schema: 's', name: 't', objectKind: 'table', estimatedRows: null },
    { kind: 'column', conn: 'c', schema: 's', object: 't', column },
    { kind: 'message', id: 'c/error', text: 'x', severity: 'error' },
  ];
  assert.equal(new Set(nodes.map(nodeId)).size, nodes.length);
});

test('the Pinned section has ids of its own: the same table can be open in a schema and in the section', () => {
  const column = { name: 'id', type: 'int', nullable: false, isKey: true, kind: 'number' as const };
  const plain: Node = { kind: 'object', conn: 'c', schema: 's', name: 't', objectKind: 'table', estimatedRows: null };
  const nodes: Node[] = [
    plain,
    { ...plain, pinned: true },
    { kind: 'column', conn: 'c', schema: 's', object: 't', column },
    { kind: 'column', conn: 'c', schema: 's', object: 't', column, pinned: true },
    { kind: 'pinned', conn: 'c', count: 1 },
    { kind: 'connection', conn: 'c' },
    { kind: 'missing', conn: 'c', schema: 's', name: 't' },
  ];
  assert.equal(new Set(nodes.map(nodeId)).size, nodes.length);
  assert.notEqual(nodeId({ kind: 'pinned', conn: 'a', count: 1 }), nodeId({ kind: 'pinned', conn: 'b', count: 1 }));
});

test('pinnedNodes: each pin is the table or view it names, in the order they were pinned, or a missing one', () => {
  const objects = new Map<string, ObjectInfo[]>([
    ['public', [{ name: 'orders', kind: 'table', estimatedRows: 1200 }, { name: 'order_totals', kind: 'view', estimatedRows: null }]],
    ['audit', [{ name: 'log', kind: 'matview', estimatedRows: 5 }]],
  ]);
  const pins = [
    { conn: 'c', database: 'd', schema: 'public', name: 'order_totals' },
    { conn: 'c', database: 'd', schema: 'audit', name: 'log' },
    { conn: 'c', database: 'd', schema: 'public', name: 'gone' },
    { conn: 'c', database: 'd', schema: 'dropped', name: 'x' },
    { conn: 'c', database: 'd', schema: 'public', name: 'orders' },
  ];
  const nodes = pinnedNodes('c', pins, objects);
  assert.deepEqual(
    nodes.map((n) => (n.kind === 'object' ? `${n.kind}:${n.schema}.${n.name}:${n.objectKind}:${n.pinned}` : n.kind === 'missing' ? `${n.kind}:${n.schema}.${n.name}` : n.kind)),
    ['object:public.order_totals:view:true', 'object:audit.log:matview:true', 'missing:public.gone', 'missing:dropped.x', 'object:public.orders:table:true'],
  );
  const orders = nodes[4];
  assert.ok(orders?.kind === 'object' && orders.estimatedRows === 1200 && orders.conn === 'c');
  assert.deepEqual(pinnedNodes('c', [], objects), []);
});

test('a folder of the connection list has an id of its own, and a connection keeps its id wherever it is', () => {
  const group = { kind: 'group' as const, path: 'Prod' };
  assert.notEqual(nodeId(group), nodeId({ kind: 'connection', conn: 'Prod' }));
  assert.notEqual(nodeId(group), nodeId({ kind: 'group', path: 'Prod/eu' }));
  assert.equal(nodeId({ kind: 'connection', conn: 'a' }), nodeId({ kind: 'connection', conn: 'a' }));
});
