// Oracle's and SQLite's pure helpers: type mapping, the select list that writes values as text, statements and their messages.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  blobIsWhole,
  compileTarget,
  describeStatement,
  isCancelled,
  isPlsql,
  numberCell,
  oracleFormatter,
  oracleKeyPredicate,
  oracleKind,
  oracleQueryColumn,
  oracleSelectExpr,
  oracleTypeDisplay,
  oracleValueExpr,
  prepareUnit,
  toOracleQueryError,
  type OracleColumn,
} from '../src/worker/oracleSql.ts';
import { affectedText, commandTag, formatCell, formatReal, sqliteAffinity, sqliteKind, sqliteSelectExpr, statementKind } from '../src/worker/sqliteSql.ts';

const column = (name: string, dataType: string, extra: Partial<OracleColumn> = {}): OracleColumn => ({ name, dataType, length: 0, precision: null, scale: null, type: dataType, nullable: true, isKey: false, kind: oracleKind(dataType), ...extra });
const type = (dataType: string, extra: Partial<Parameters<typeof oracleTypeDisplay>[0]> = {}) => oracleTypeDisplay({ dataType, typeOwner: null, dataLength: 0, charLength: 0, charUsed: null, precision: null, scale: null, ...extra });

describe('Oracle types', () => {
  test('a type as a column definition writes it', () => {
    assert.equal(type('VARCHAR2', { dataLength: 80, charLength: 20, charUsed: 'C' }), 'VARCHAR2(20 CHAR)');
    assert.equal(type('VARCHAR2', { dataLength: 40, charLength: 40, charUsed: 'B' }), 'VARCHAR2(40 BYTE)');
    assert.equal(type('NVARCHAR2', { dataLength: 40, charLength: 20 }), 'NVARCHAR2(20)');
    assert.equal(type('NUMBER', { precision: 10, scale: 2 }), 'NUMBER(10,2)');
    assert.equal(type('NUMBER', { precision: 10, scale: 0 }), 'NUMBER(10)');
    assert.equal(type('NUMBER'), 'NUMBER');
    assert.equal(type('NUMBER', { scale: 0 }), 'NUMBER(*,0)');
    assert.equal(type('FLOAT', { precision: 126 }), 'FLOAT');
    assert.equal(type('RAW', { dataLength: 16 }), 'RAW(16)');
    assert.equal(type('TIMESTAMP(6) WITH TIME ZONE'), 'TIMESTAMP(6) WITH TIME ZONE');
    assert.equal(type('MY_TYPE', { typeOwner: 'APP' }), '"APP"."MY_TYPE"');
  });
  test('kinds', () => {
    assert.deepEqual(['NUMBER', 'BINARY_FLOAT', 'DATE', 'TIMESTAMP(6) WITH TIME ZONE', 'RAW', 'BLOB', 'JSON', 'BOOLEAN', 'CLOB', 'VARCHAR2', 'INTERVAL DAY(2) TO SECOND(6)'].map(oracleKind), ['number', 'number', 'datetime', 'datetime', 'binary', 'binary', 'json', 'boolean', 'text', 'text', 'text']);
  });
});

describe('Oracle select lists', () => {
  test('values are written by the server as text, cut one past the cap', () => {
    assert.equal(oracleValueExpr(column('NAME', 'VARCHAR2', { length: 20 }), 100), '"NAME"');
    assert.equal(oracleValueExpr(column('NAME', 'VARCHAR2', { length: 4000 }), 100), 'SUBSTR("NAME", 1, 101)');
    assert.equal(oracleValueExpr(column('D', 'DATE'), 100), `TO_CHAR("D", 'YYYY-MM-DD HH24:MI:SS')`);
    assert.equal(oracleValueExpr(column('T', 'TIMESTAMP(3)'), 100), `TO_CHAR("T", 'YYYY-MM-DD HH24:MI:SS.FF3')`);
    assert.equal(oracleValueExpr(column('T', 'TIMESTAMP(6) WITH TIME ZONE'), 100), `TO_CHAR("T", 'YYYY-MM-DD HH24:MI:SS.FF6 TZH:TZM')`);
    assert.equal(oracleValueExpr(column('I', 'NUMBER', { precision: 10, scale: 0 }), 100), `TO_CHAR("I", 'TM9')`);
    assert.match(oracleValueExpr(column('N', 'NUMBER', { precision: 10, scale: 2 }), 100), /REGEXP_REPLACE\(TO_CHAR\("N", 'TM9'\)/);
    assert.equal(oracleValueExpr(column('B', 'RAW', { length: 8 }), 100), `CASE WHEN "B" IS NULL THEN NULL ELSE '0x' || RAWTOHEX("B") END`);
    assert.match(oracleValueExpr(column('B', 'RAW', { length: 100 }), 100), /UTL_RAW\.SUBSTR\("B", 1, 51\)/);
    assert.match(oracleValueExpr(column('C', 'CLOB'), 100), /^SUBSTR\("C", 1, 101\)$/);
    assert.match(oracleValueExpr(column('X', 'BLOB'), 100), /DBMS_LOB\.SUBSTR\("X", 51, 1\)/);
    assert.equal(oracleSelectExpr(column('NAME', 'VARCHAR2', { length: 20 }), 100), '"NAME"');
    assert.equal(oracleSelectExpr(column('D', 'DATE'), 100), `TO_CHAR("D", 'YYYY-MM-DD HH24:MI:SS') AS "D"`);
  });
  test('a BLOB is cut in pieces of RAW, and read whole when that would take too many', () => {
    assert.match(oracleValueExpr(column('X', 'BLOB'), 8000), /TO_CLOB\('0x'\) \|\| TO_CLOB\(RAWTOHEX\(DBMS_LOB\.SUBSTR\("X", 2000, 1\)\)\)/);
    assert.equal(blobIsWhole(100), false);
    assert.equal(blobIsWhole(1_000_000_000), true);
  });
  test('no row-value comparison: the key predicate is expanded', () => {
    assert.equal(oracleKeyPredicate(['A', 'B'], [':k0', ':k1']), '("A" > :k0) OR ("A" = :k0 AND "B" >= :k1)');
    assert.equal(oracleKeyPredicate(['A'], [':k0']), '("A" >= :k0)');
  });
});

describe('Oracle statements', () => {
  test('what a statement is, and what SQL*Plus says when it is done', () => {
    assert.equal(describeStatement('select 1 from dual').query, true);
    assert.equal(describeStatement('insert into t values (1)').message(3), '3 rows created.');
    assert.equal(describeStatement('update t set a = 1').message(1), '1 row updated.');
    assert.equal(describeStatement('delete from t').message(0), '0 rows deleted.');
    assert.equal(describeStatement('create or replace view v as select 1 from dual').message(undefined), 'View created.');
    assert.equal(describeStatement('create unique index i on t (a)').message(undefined), 'Index created.');
    assert.equal(describeStatement('drop materialized view m').message(undefined), 'Materialized view dropped.');
    assert.equal(describeStatement('commit').message(undefined), 'Commit complete.');
    assert.equal(describeStatement('rollback to savepoint s').message(undefined), 'Rollback to savepoint complete.');
    assert.equal(describeStatement('begin null; end;').message(undefined), 'PL/SQL procedure successfully completed.');
    assert.equal(describeStatement('alter session set nls_date_format = \'x\'').command, 'ALTER SESSION');
  });
  test('PL/SQL units keep their semicolon, plain statements lose it', () => {
    assert.equal(isPlsql('BEGIN NULL; END;'), true);
    assert.equal(isPlsql('create or replace procedure p is begin null; end;'), true);
    assert.equal(isPlsql('create table t (a number)'), false);
    assert.equal(prepareUnit('select 1 from dual;'), 'select 1 from dual');
    assert.equal(prepareUnit('begin null; end;'), 'begin null; end;');
    assert.equal(prepareUnit('begin null; end;\n/'), 'begin null; end;');
    assert.equal(prepareUnit('  select 1 from dual ;; '), 'select 1 from dual');
  });
  test('what a CREATE of a stored program made, to ask what was wrong with it', () => {
    assert.deepEqual(compileTarget('create or replace procedure app.p is begin null; end;'), { type: 'PROCEDURE', owner: 'APP', name: 'P' });
    assert.deepEqual(compileTarget('CREATE OR REPLACE PACKAGE BODY "Pk" AS END;'), { type: 'PACKAGE BODY', name: 'Pk' });
    assert.equal(compileTarget('create table t (a number)'), undefined);
  });
  test('errors', () => {
    const error = toOracleQueryError(Object.assign(new Error('ORA-00942: table or view "S"."T" does not exist\nHelp: https://docs.oracle.com/error-help/db/ora-00942/'), { errorNum: 942, offset: 14 }));
    assert.deepEqual(error, { message: 'ORA-00942: table or view "S"."T" does not exist', code: 'ORA-00942', position: 15 });
    assert.equal(isCancelled({ errorNum: 1013 }), true);
    assert.equal(isCancelled({ errorNum: 942 }), false);
  });
});

describe('Oracle result values', () => {
  test('the formatter turns what the driver hands over into the text the viewer shows', () => {
    const f = (type: string, scale = 6) => oracleFormatter(type, scale);
    assert.equal(f('NUMBER')('.5'), '0.5');
    assert.equal(f('NUMBER')('-.25'), '-0.25');
    assert.equal(f('VARCHAR2')('x'), 'x');
    assert.equal(f('RAW')(Buffer.from([0xca, 0xfe])), '0xCAFE');
    assert.equal(f('BOOLEAN')(true), 'true');
    assert.equal(f('BINARY_FLOAT')(1.2000000476837158), '1.2');
    assert.equal(f('DATE')(new Date(2026, 0, 2, 3, 4, 5)), '2026-01-02 03:04:05');
    assert.equal(f('TIMESTAMP', 6)(new Date(2026, 0, 2, 3, 4, 5, 123)), '2026-01-02 03:04:05.123');
    assert.equal(f('TIMESTAMP', 0)(new Date(2026, 0, 2, 3, 4, 5, 123)), '2026-01-02 03:04:05');
    assert.equal(f('INTERVAL DAY TO SECOND')({ days: 1, hours: 2, minutes: 3, seconds: 4, fseconds: 500_000_000 }), '+01 02:03:04.500000');
    assert.equal(f('NUMBER')(null), null);
    assert.equal(numberCell('.5'), '0.5');
  });
  test('the columns of a query, from the driver’s metadata', () => {
    assert.deepEqual(oracleQueryColumn({ name: 'N', dbTypeName: 'NUMBER', precision: 10, scale: 2 }), { name: 'N', type: 'NUMBER(10,2)', nullable: true, isKey: false, kind: 'number' });
    assert.equal(oracleQueryColumn({ name: 'V', dbTypeName: 'VARCHAR2', byteSize: 40 }).type, 'VARCHAR2(40)');
    assert.equal(oracleQueryColumn({ name: 'T', dbTypeName: 'TIMESTAMP', precision: 6 }).type, 'TIMESTAMP(6)');
    assert.equal(oracleQueryColumn({ name: 'N', dbTypeName: 'NUMBER', precision: 0, scale: -127 }).type, 'NUMBER');
  });
});

describe('SQLite', () => {
  test('affinity and kind come from the declared type', () => {
    assert.deepEqual(['INTEGER', 'BIGINT', 'VARCHAR(20)', 'TEXT', 'BLOB', '', 'REAL', 'DOUBLE PRECISION', 'DECIMAL(10,2)', 'BOOLEAN', 'DATETIME'].map(sqliteAffinity), ['integer', 'integer', 'text', 'text', 'blob', 'blob', 'real', 'real', 'numeric', 'numeric', 'numeric']);
    assert.deepEqual(['INTEGER', 'BOOLEAN', 'DATETIME', 'JSON', 'UUID', 'BLOB', 'TEXT', 'DECIMAL(10,2)', ''].map(sqliteKind), ['number', 'boolean', 'datetime', 'json', 'uuid', 'binary', 'text', 'number', 'text']);
  });
  test('values: integers exact, reals shortest, blobs hex, NULL', () => {
    assert.equal(formatCell(9007199254740993n), '9007199254740993');
    assert.equal(formatCell(2.5), '2.5');
    assert.equal(formatCell(null), null);
    assert.equal(formatCell(new Uint8Array([0xca, 0xfe])), '0xCAFE');
    assert.equal(formatReal(1e21), '1.0e+21');
    assert.equal(formatReal(0.1), '0.1');
    assert.equal(sqliteSelectExpr({ name: 'a' }, 100).includes('"a"'), true);
  });
  test('statements', () => {
    assert.deepEqual(['SELECT 1', 'with x as (select 1) select * from x', 'insert into t values (1)', 'UPDATE t SET a = 1', 'delete from t', 'pragma foreign_keys'].map(statementKind), ['select', 'select', 'insert', 'update', 'delete', 'other']);
    assert.equal(commandTag('  create table t (a)'), 'CREATE TABLE');
    assert.equal(affectedText(1), '1 row affected');
    assert.equal(affectedText(3), '3 rows affected');
  });
});
