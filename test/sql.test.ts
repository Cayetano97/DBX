import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ColumnInfo } from '../src/worker/protocol.ts';
import {
  mssqlKeyExpr,
  mssqlKeyPredicate,
  mssqlKind,
  mssqlPositionable,
  mssqlSelectExpr,
  mssqlTypeDisplay,
  pgKeyEquals,
  pgKeyPredicate,
  pgKind,
  pgSelectExpr,
  type MssqlColumn,
} from '../src/worker/sql.ts';

const pg = (name: string, type: string): ColumnInfo => ({ name, type, nullable: true, isKey: false, kind: pgKind(type) });
const ms = (name: string, typeName: string, maxLength = 4): MssqlColumn => ({ name, typeName, maxLength, type: typeName, nullable: true, isKey: false, kind: mssqlKind(typeName) });

test('PostgreSQL types map to display kinds, arrays included', () => {
  const cases: [string, string][] = [
    ['integer', 'number'],
    ['numeric(30,10)', 'number'],
    ['double precision', 'number'],
    ['money', 'number'],
    ['integer[]', 'text'],
    ['boolean', 'boolean'],
    ['timestamp with time zone', 'datetime'],
    ['time(3) without time zone', 'datetime'],
    ['date', 'datetime'],
    ['interval', 'text'],
    ['bytea', 'binary'],
    ['jsonb', 'json'],
    ['json', 'json'],
    ['uuid', 'uuid'],
    ['character varying(20)', 'text'],
    ['edge.mood', 'text'],
  ];
  for (const [type, kind] of cases) assert.equal(pgKind(type), kind, type);
});

test('SQL Server types map to display kinds and readable names', () => {
  const kinds: [string, string][] = [['int', 'number'], ['decimal', 'number'], ['bit', 'boolean'], ['datetimeoffset', 'datetime'], ['varbinary', 'binary'], ['timestamp', 'binary'], ['uniqueidentifier', 'uuid'], ['xml', 'text'], ['nvarchar', 'text']];
  for (const [type, kind] of kinds) assert.equal(mssqlKind(type), kind, type);
  assert.equal(mssqlTypeDisplay('nvarchar', 100, 0, 0), 'nvarchar(50)');
  assert.equal(mssqlTypeDisplay('nvarchar', -1, 0, 0), 'nvarchar(max)');
  assert.equal(mssqlTypeDisplay('varchar', 20, 0, 0), 'varchar(20)');
  assert.equal(mssqlTypeDisplay('decimal', 17, 12, 2), 'decimal(12,2)');
  assert.equal(mssqlTypeDisplay('datetime2', 8, 27, 7), 'datetime2(7)');
  assert.equal(mssqlTypeDisplay('int', 4, 10, 0), 'int');
});

test('PostgreSQL select list cuts only what can be big', () => {
  const cap = 100;
  assert.equal(pgSelectExpr(pg('id', 'integer'), cap), '"id"');
  assert.equal(pgSelectExpr(pg('n', 'numeric(30,10)'), cap), '"n"');
  assert.equal(pgSelectExpr(pg('t', 'timestamp with time zone'), cap), '"t"');
  assert.equal(pgSelectExpr(pg('small', 'character varying(50)'), cap), '"small"');
  assert.equal(pgSelectExpr(pg('fixed', 'character(5)'), cap), '"fixed"');
  assert.equal(pgSelectExpr(pg('u', 'uuid'), cap), '"u"');
  for (const type of ['text', 'character varying', 'character varying(500)', 'jsonb', 'json', 'xml', 'integer[]', 'edge.mood']) {
    assert.equal(pgSelectExpr(pg('c', type), cap), 'left("c"::text, 101) AS "c"', type);
  }
  assert.match(pgSelectExpr(pg('b', 'bytea'), cap), /encode\(substring\("b" from 1 for 51\), 'hex'\)/);
  assert.equal(pgSelectExpr(pg('we"ird', 'text'), cap), 'left("we""ird"::text, 101) AS "we""ird"');
});

test('PostgreSQL key predicates are row comparisons', () => {
  assert.equal(pgKeyPredicate(['id'], 1), '"id" >= $1');
  assert.equal(pgKeyPredicate(['a', 'b c'], 3), '("a", "b c") >= ($3, $4)');
  assert.equal(pgKeyEquals(['a', 'b'], 1), '"a" = $1 AND "b" = $2');
});

test('SQL Server key predicates expand to the lexicographic form', () => {
  assert.equal(mssqlKeyPredicate(['id'], ['@k0']), '([id] >= @k0)');
  assert.equal(mssqlKeyPredicate(['a', 'b'], ['@k0', '@k1']), '([a] > @k0) OR ([a] = @k0 AND [b] >= @k1)');
  assert.equal(
    mssqlKeyPredicate(['a', 'b', 'c'], ['@k0', '@k1', '@k2']),
    '([a] > @k0) OR ([a] = @k0 AND [b] > @k1) OR ([a] = @k0 AND [b] = @k1 AND [c] >= @k2)',
  );
});

test('SQL Server select list formats on the server and cuts oversized values', () => {
  const cap = 100;
  assert.equal(mssqlSelectExpr(ms('i', 'int'), cap), '[i]');
  assert.equal(mssqlSelectExpr(ms('d', 'datetime2', 8), cap), 'CONVERT(nvarchar(40), [d], 121) AS [d]');
  assert.equal(mssqlSelectExpr(ms('d', 'date', 3), cap), 'CONVERT(nvarchar(10), [d], 23) AS [d]');
  assert.equal(mssqlSelectExpr(ms('n', 'decimal', 17), cap), 'CONVERT(nvarchar(60), [n]) AS [n]');
  assert.equal(mssqlSelectExpr(ms('m', 'money', 8), cap), 'CONVERT(nvarchar(30), [m], 2) AS [m]');
  assert.equal(mssqlSelectExpr(ms('s', 'nvarchar', 100), cap), '[s]', 'nvarchar(50) fits the cap');
  assert.equal(mssqlSelectExpr(ms('s', 'nvarchar', 400), cap), 'LEFT([s], 101) AS [s]', 'nvarchar(200) does not');
  assert.equal(mssqlSelectExpr(ms('s', 'nvarchar', -1), cap), 'LEFT([s], 101) AS [s]');
  assert.equal(mssqlSelectExpr(ms('x', 'xml', -1), cap), 'LEFT(CAST([x] AS nvarchar(max)), 101) AS [x]');
  assert.equal(mssqlSelectExpr(ms('t', 'ntext', 16), cap), 'SUBSTRING([t], 1, 101) AS [t]');
  assert.equal(mssqlSelectExpr(ms('b', 'varbinary', 4), cap), 'CONVERT(varchar(10), [b], 1) AS [b]');
  assert.equal(mssqlSelectExpr(ms('b', 'varbinary', -1), cap), 'CONVERT(varchar(108), SUBSTRING([b], 1, 51), 1) AS [b]');
  assert.equal(mssqlSelectExpr(ms('b', 'varbinary', -1), 20_000), 'CONVERT(varchar(max), SUBSTRING([b], 1, 10001), 1) AS [b]');
  assert.equal(mssqlSelectExpr(ms('r', 'timestamp', 8), cap), 'CONVERT(varchar(18), [r], 1) AS [r]');
});

test('SQL Server key columns are read back as strings that round-trip', () => {
  assert.equal(mssqlKeyExpr(ms('d', 'datetime'), 's.'), 'CONVERT(nvarchar(40), s.[d], 126)');
  assert.equal(mssqlKeyExpr(ms('d', 'datetime2'), 's.'), 'CONVERT(nvarchar(40), s.[d], 121)');
  assert.equal(mssqlKeyExpr(ms('f', 'float', 8), 's.'), 'CONVERT(nvarchar(50), s.[f], 3)');
  assert.equal(mssqlKeyExpr(ms('i', 'int'), 's.'), 'CAST(s.[i] AS nvarchar(450))');
  assert.equal(mssqlPositionable([ms('a', 'int'), ms('b', 'varchar', 20)]), true);
  assert.equal(mssqlPositionable([ms('a', 'int'), ms('b', 'varbinary', 16)]), false);
});
