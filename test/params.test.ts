import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findParameters, parameterLiteral, parameterNames, substituteParameters } from '../src/sql/params.ts';

const names = (sql: string, dialect: Parameters<typeof findParameters>[1]): string[] => parameterNames(findParameters(sql, dialect));

test(':name is a parameter in PostgreSQL, MySQL, SQLite and Oracle, once however often it is used', () => {
  for (const d of ['pg', 'mysql', 'sqlite', 'oracle'] as const) {
    assert.deepEqual(names('select * from t where a = :id and b = :name or c = :id', d), ['id', 'name'], d);
  }
  assert.equal(findParameters('select :a, :a', 'pg').length, 2);
});

test('strings, comments and quoted names are not looked into', () => {
  assert.deepEqual(names("select ':nope', \":nope2\" -- :c1\n /* :c2 */ , :yes from t", 'pg'), ['yes']);
  assert.deepEqual(names('select $$ :body $$, :real', 'pg'), ['real']);
});

test('casts, assignments, slices and times are not parameters', () => {
  assert.deepEqual(names('select a::int, b::text, c[1:2], now()::time from t where x = :p', 'pg'), ['p']);
  assert.deepEqual(names('begin x := 1; y := :v; end;', 'oracle'), ['v']);
  assert.deepEqual(names("select '12:30'::time, :t", 'pg'), ['t']);
  assert.deepEqual(names('select 1 where a = :1', 'pg'), [], 'a number is not a name');
});

test("a trigger's :new and :old are not parameters in Oracle", () => {
  assert.deepEqual(names(':new.id := :old.id + :step', 'oracle'), ['step']);
});

test('SQL Server: @name is a parameter unless the batch declares it, and @@vars never are', () => {
  assert.deepEqual(names('select * from t where a = @id and b = @@rowcount', 'mssql'), ['id']);
  assert.deepEqual(names('declare @x int = 1, @y int; select @x + @y + @z', 'mssql'), ['z']);
  assert.deepEqual(names('declare @x int;\nset @x = @from;\nselect @x', 'mssql'), ['from']);
  assert.deepEqual(names('create procedure p @a int, @b int as select @a + @b', 'mssql'), [], 'a procedure being created has its own');
  assert.deepEqual(names("select '@no', @yes -- @never", 'mssql'), ['yes']);
});

test('values become literals: numbers, NULL, booleans by engine, text escaped, =raw as it is', () => {
  assert.equal(parameterLiteral('pg', '42'), '42');
  assert.equal(parameterLiteral('pg', ' -1.5e3 '), '-1.5e3');
  assert.equal(parameterLiteral('pg', 'null'), 'NULL');
  assert.equal(parameterLiteral('pg', 'true'), 'TRUE');
  assert.equal(parameterLiteral('mssql', 'TRUE'), '1');
  assert.equal(parameterLiteral('oracle', 'false'), '0');
  assert.equal(parameterLiteral('pg', "O'Brien"), "'O''Brien'");
  assert.equal(parameterLiteral('pg', ''), "''", 'empty text is an empty string, not NULL');
  assert.equal(parameterLiteral('pg', '=now()'), 'now()');
  assert.equal(parameterLiteral('pg', '12abc'), "'12abc'");
  assert.equal(parameterLiteral('mysql', 'a\\b'), literalFor('mysql', 'a\\b'));
});

import { literal } from '../src/ddl/script.ts';
const literalFor = (d: Parameters<typeof literal>[0], v: string): string => literal(d, v);

test('substituting writes every use, the same value for the same name, and leaves the rest of the text as it was', () => {
  const sql = "select ':keep', :a, :b, :a from t -- :a\nwhere x = :b";
  const uses = findParameters(sql, 'pg');
  const out = substituteParameters(sql, uses, 'pg', new Map([['a', '5'], ['b', "x'y"]]));
  assert.equal(out, "select ':keep', 5, 'x''y', 5 from t -- :a\nwhere x = 'x''y'");
});

test('a value that looks like SQL cannot get out of its literal', () => {
  const out = substituteParameters('select * from t where a = :a', findParameters('select * from t where a = :a', 'pg'), 'pg', new Map([['a', "1'; drop table t; --"]]));
  assert.equal(out, "select * from t where a = '1''; drop table t; --'");
});
