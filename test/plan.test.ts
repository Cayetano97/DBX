import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanStatement, explainAttempts, flatten, parsePlan, parseXml, share } from '../src/sql/plan.ts';

test('what is asked for, by engine: a measured query runs in a transaction that is rolled back', () => {
  assert.deepEqual(explainAttempts('pg', 'select 1;', false), [{ kind: 'pg-json', units: ['EXPLAIN (FORMAT JSON) select 1'], pick: 0 }]);
  const pg = explainAttempts('pg', 'delete from t', true)[0];
  assert.deepEqual([pg.units[0], pg.units[2], pg.pick], ['BEGIN', 'ROLLBACK', 1]);
  assert.match(pg.units[1], /^EXPLAIN \(ANALYZE, BUFFERS.*FORMAT JSON\) delete from t$/);
  const ms = explainAttempts('mssql', 'select 1', false)[0];
  assert.deepEqual(ms.units, ['SET SHOWPLAN_XML ON', 'select 1', 'SET SHOWPLAN_XML OFF']);
  const msa = explainAttempts('mssql', 'update t set a=1', true)[0];
  assert.deepEqual([msa.units[1], msa.units[3], msa.pick], ['BEGIN TRANSACTION', 'ROLLBACK TRANSACTION', 2]);
  assert.equal(explainAttempts('mysql', 'select 1', false).length, 2, 'tree first, then the table (MariaDB)');
  assert.equal(explainAttempts('mysql', 'select 1', true)[0].units[2], 'ROLLBACK');
  assert.match(explainAttempts('oracle', 'select 1 from dual', false)[0].units[0], /^EXPLAIN PLAN SET STATEMENT_ID = 'DBX\w+' FOR select 1 from dual$/);
  assert.equal(cleanStatement('  select 1 ;\n; '), 'select 1');
});

const PG = JSON.stringify([
  {
    Plan: {
      'Node Type': 'Hash Join',
      'Join Type': 'Inner',
      'Total Cost': 100,
      'Plan Rows': 10,
      'Hash Cond': '(a.id = b.id)',
      Plans: [
        { 'Node Type': 'Seq Scan', 'Relation Name': 'a', Schema: 'public', Alias: 'a', 'Total Cost': 60, 'Plan Rows': 1000, Filter: '(x > 1)' },
        { 'Node Type': 'Index Scan', 'Relation Name': 'b', Alias: 'bb', 'Index Name': 'b_pkey', 'Total Cost': 30, 'Plan Rows': 5, 'Index Cond': '(id = 1)' },
      ],
    },
    'Planning Time': 0.2,
  },
]);

test('PostgreSQL: the tree, the facts of each node and what each node costs by itself', () => {
  const plan = parsePlan('pg', 'pg-json', ['QUERY PLAN'], [[PG]]);
  assert.equal(plan.analyzed, false);
  assert.equal(plan.nodes, 3);
  assert.equal(plan.root.name, 'Hash Join');
  assert.equal(plan.root.selfCost, 10);
  assert.deepEqual(
    plan.root.children.map((c) => [c.name, c.target, c.selfCost]),
    [
      ['Seq Scan', 'public.a', 60],
      ['Index Scan', 'b (bb)', 30],
    ],
  );
  assert.ok(plan.root.detail.includes('Hash condition: (a.id = b.id)'));
  assert.ok(plan.root.children[1].detail.includes('Index: b_pkey'));
  assert.deepEqual(flatten(plan).map((f) => f.depth), [0, 1, 1]);
  assert.equal(share(plan, plan.root.children[0]), 0.6);
  assert.deepEqual(flatten(plan).map((f) => f.node.id), [0, 1, 2]);
});

test('PostgreSQL ANALYZE: real rows and times, loops multiply, and a bad estimate is flagged', () => {
  const json = JSON.stringify([
    {
      Plan: {
        'Node Type': 'Nested Loop',
        'Total Cost': 50,
        'Plan Rows': 1,
        'Actual Rows': 100,
        'Actual Loops': 1,
        'Actual Total Time': 10,
        Plans: [{ 'Node Type': 'Seq Scan', 'Relation Name': 't', 'Total Cost': 40, 'Plan Rows': 1, 'Actual Rows': 5, 'Actual Loops': 10, 'Actual Total Time': 0.5, 'Rows Removed by Filter': 3 }],
      },
      'Planning Time': 0.1,
      'Execution Time': 12,
    },
  ]);
  const plan = parsePlan('pg', 'pg-json', [], [[json]]);
  assert.equal(plan.analyzed, true);
  assert.equal(plan.executionMs, 12);
  const scan = plan.root.children[0];
  assert.deepEqual([scan.actualRows, scan.ms, scan.loops], [50, 5, 10]);
  assert.equal(plan.root.selfMs, 5);
  assert.equal(plan.root.warnings.length, 1, 'expected 1 row, got 100');
  assert.ok(scan.detail.some((d) => d.startsWith('Rows removed')));
  assert.equal(share(plan, plan.root), 5 / 12);
});

const MSSQL =
  '<?xml version="1.0"?><ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence><Batch><Statements><StmtSimple StatementEstRows="3" StatementSubTreeCost="0.5"><QueryPlan>' +
  '<MissingIndexes><MissingIndexGroup><MissingIndex Database="[d]" Schema="[dbo]" Table="[orders]"><ColumnGroup Usage="EQUALITY"><Column Name="[customer_id]" ColumnId="2"/></ColumnGroup></MissingIndex></MissingIndexGroup></MissingIndexes>' +
  '<RelOp NodeId="0" PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="3" EstimatedTotalSubtreeCost="0.5" EstimateIO="0" EstimateCPU="0.01"><NestedLoops>' +
  '<RelOp NodeId="1" PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan" EstimateRows="100" EstimatedTotalSubtreeCost="0.3" EstimateIO="0.2" EstimateCPU="0.1"><IndexScan><Object Database="[d]" Schema="[dbo]" Table="[customers]" Index="[PK_customers]"/><Predicate><ScalarOperator ScalarString="[d].[dbo].[customers].[age]&gt;(30)"/></Predicate></IndexScan></RelOp>' +
  '<RelOp NodeId="2" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="1" EstimatedTotalSubtreeCost="0.1"><IndexScan><Object Schema="[dbo]" Table="[orders]" Index="[ix]"/></IndexScan><Warnings NoJoinPredicate="1"/></RelOp>' +
  '</NestedLoops></RelOp></QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>';

test('SQL Server: the showplan XML becomes the same tree, with objects, predicates, warnings and missing indexes', () => {
  const plan = parsePlan('mssql', 'mssql-xml', ['x'], [[MSSQL]]);
  assert.equal(plan.root.name, 'Nested Loops (Inner Join)');
  assert.equal(plan.nodes, 3);
  assert.deepEqual(plan.root.children.map((c) => c.name), ['Clustered Index Scan', 'Index Seek']);
  assert.equal(plan.root.children[0].target, 'dbo.customers (PK_customers)');
  assert.ok(plan.root.children[0].detail.some((d) => d.includes('[age]>(30)')), 'entities are decoded');
  assert.deepEqual(plan.root.children[1].warnings, ['Warning: NoJoinPredicate']);
  assert.equal(plan.notes.length, 1);
  assert.match(plan.notes[0], /Missing index on .*orders.*customer_id/);
  assert.equal(plan.totalCost, 0.5);
  assert.ok(Math.abs(plan.root.selfCost! - 0.1) < 1e-9);
});

test('SQL Server, run: rows and times come from the runtime counters of every thread', () => {
  const xml =
    '<ShowPlanXML><RelOp PhysicalOp="Table Scan" LogicalOp="Table Scan" EstimateRows="10" EstimatedTotalSubtreeCost="1"><RunTimeInformation>' +
    '<RunTimeCountersPerThread Thread="0" ActualRows="4" ActualElapsedms="7" ActualExecutions="1"/><RunTimeCountersPerThread Thread="1" ActualRows="6" ActualElapsedms="9" ActualExecutions="1"/>' +
    '</RunTimeInformation></RelOp></ShowPlanXML>';
  const plan = parsePlan('mssql', 'mssql-xml', [], [[xml]]);
  assert.equal(plan.analyzed, true);
  assert.deepEqual([plan.root.actualRows, plan.root.ms, plan.root.loops], [10, 9, 1]);
});

test('MySQL EXPLAIN ANALYZE: the text tree, four spaces to a level', () => {
  const text = [
    '-> Nested loop inner join  (cost=2.5 rows=3) (actual time=0.1..0.4 rows=3 loops=1)',
    '    -> Table scan on c  (cost=0.35 rows=2) (actual time=0.05..0.07 rows=2 loops=1)',
    '    -> Index lookup on o using fk (customer_id=c.id)  (cost=0.9 rows=2) (actual time=0.05..0.08 rows=2 loops=2)',
  ].join('\n');
  const plan = parsePlan('mysql', 'mysql-tree', [], [[text]]);
  assert.equal(plan.analyzed, true);
  assert.equal(plan.root.name, 'Nested loop inner join');
  assert.deepEqual(plan.root.children.map((c) => [c.name, c.target]), [['Table scan', 'c'], ['Index lookup', 'o']]);
  assert.deepEqual([plan.root.children[1].actualRows, plan.root.children[1].loops, plan.root.children[1].ms], [4, 2, 0.16]);
  assert.equal(plan.root.cost, 2.5);
});

test('MySQL EXPLAIN: the table has a node for each line and flags a full scan and a sort', () => {
  const cols = ['id', 'select_type', 'table', 'partitions', 'type', 'possible_keys', 'key', 'key_len', 'ref', 'rows', 'filtered', 'Extra'];
  const rows = [['1', 'SIMPLE', 'c', null, 'ALL', null, null, null, null, '100', '33.33', 'Using where; Using filesort']];
  const plan = parsePlan('mysql', 'mysql-table', cols, rows);
  assert.equal(plan.root.children[0].name, 'ALL');
  assert.equal(plan.root.children[0].target, 'c');
  assert.equal(plan.root.children[0].rows, 100);
  assert.equal(plan.root.children[0].warnings.length, 2);
});

test('SQLite: lines point at their parents', () => {
  const rows = [
    ['3', '0', '0', 'SEARCH o USING INDEX ix (a=?)'],
    ['5', '3', '0', 'SCAN c'],
    ['9', '0', '0', 'USE TEMP B-TREE FOR ORDER BY'],
  ];
  const plan = parsePlan('sqlite', 'sqlite', [], rows);
  assert.deepEqual(plan.root.children.map((c) => c.name), ['SEARCH', 'USE TEMP B-TREE FOR ORDER BY']);
  assert.equal(plan.root.children[0].target, 'o');
  assert.equal(plan.root.children[0].children[0].name, 'SCAN');
  assert.equal(plan.root.children[0].children[0].warnings.length, 1);
  assert.equal(plan.root.children[1].warnings.length, 1);
});

test('Oracle: the plan table, where the cost of a node includes what is under it', () => {
  const rows = [
    ['0', null, 'SELECT STATEMENT', null, null, '10', '5', '100'],
    ['1', '0', 'HASH JOIN', null, null, '10', '5', '100'],
    ['2', '1', 'TABLE ACCESS', 'FULL', 'T1', '4', '100', '8000'],
    ['3', '1', 'INDEX', 'UNIQUE SCAN', 'PK', '1', '1', '10'],
  ];
  const plan = parsePlan('oracle', 'oracle', [], rows);
  assert.equal(plan.nodes, 4);
  assert.equal(plan.root.name, 'SELECT STATEMENT');
  assert.equal(plan.root.children[0].children[0].name, 'TABLE ACCESS FULL');
  assert.equal(plan.root.children[0].selfCost, 5);
  assert.equal(plan.root.children[0].children[0].warnings.length, 1);
});

test('the XML reader takes attributes in either quote, self-closing tags, comments and CDATA', () => {
  const doc = parseXml('<?xml version="1.0"?><!-- x --><a x="1" y=\'2&amp;3\'><b/><![CDATA[<c>]]><d z="&#65;"></d></a>');
  const a = doc.children[0];
  assert.deepEqual(a.attrs, { x: '1', y: '2&3' });
  assert.deepEqual(a.children.map((c) => c.name), ['b', 'd']);
  assert.equal(a.children[1].attrs.z, 'A');
});

test('an answer that is not a plan is an error with a reason', () => {
  assert.throws(() => parsePlan('pg', 'pg-json', [], [['[]']]), /did not answer with a plan/);
  assert.throws(() => parsePlan('mssql', 'mssql-xml', [], [['<x/>']]), /did not answer with a plan/);
  assert.throws(() => parsePlan('oracle', 'oracle', [], []), /did not answer with a plan/);
});
