import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkFilter } from '../src/shared/view.ts';
import { andFilter, cellCondition, type Condition, type FilterColumn } from '../src/webview/table/filter.ts';

const col = (name: string, type: string, kind: FilterColumn['kind'], nullable = true): FilterColumn => ({ name, type, kind, nullable });
const sql = (c: Condition): string => {
  assert.ok('sql' in c, 'reason' in c ? c.reason : '');
  return c.sql;
};
const reason = (c: Condition): string => {
  assert.ok('reason' in c, 'sql' in c ? c.sql : '');
  return c.reason;
};

test('only this value: text, with its quotes doubled', () => {
  const name = col('name', 'text', 'text');
  assert.equal(sql(cellCondition('pg', name, 'plain', false)), `"name" = 'plain'`);
  assert.equal(sql(cellCondition('pg', name, "O'Brien", false)), `"name" = 'O''Brien'`);
  assert.equal(sql(cellCondition('pg', name, '', false)), `"name" = ''`);
  assert.equal(sql(cellCondition('pg', name, 'two\nlines', false)), `"name" = 'two\nlines'`);
  assert.equal(sql(cellCondition('mssql', col('name', 'nvarchar(40)', 'text'), "O'Brien", false)), `[name] = 'O''Brien'`);
});

test('a backslash in PostgreSQL is written so that it means the same whatever standard_conforming_strings is', () => {
  const name = col('name', 'text', 'text');
  assert.equal(sql(cellCondition('pg', name, 'a\\b', false)), `"name" = E'a\\\\b'`);
  // with the setting off, 'x\' OR 1=1 --' would end the string at the escaped quote and run the rest
  assert.equal(sql(cellCondition('pg', name, "x\\' OR 1=1 --", false)), `"name" = E'x\\\\'' OR 1=1 --'`);
  assert.equal(checkFilter(sql(cellCondition('pg', name, "x\\' OR 1=1 --", false)), 'pg'), undefined);
});

test('SQL Server gets an N only when the text is not plain ASCII', () => {
  const name = col('name', 'nvarchar(40)', 'text');
  assert.equal(sql(cellCondition('mssql', name, 'plain', false)), `[name] = 'plain'`);
  assert.equal(sql(cellCondition('mssql', name, 'ñandú ✓', false)), `[name] = N'ñandú ✓'`);
  assert.equal(sql(cellCondition('pg', name, 'ñandú ✓', false)), `"name" = 'ñandú ✓'`, 'PostgreSQL has no N');
});

test('names are quoted the way the engine does', () => {
  assert.equal(sql(cellCondition('pg', col('we"ird', 'text', 'text'), 'x', false)), `"we""ird" = 'x'`);
  assert.equal(sql(cellCondition('mssql', col('we]ird', 'varchar(5)', 'text'), 'x', false)), `[we]]ird] = 'x'`);
});

test('numbers are written as numbers when they are, and as text when they are not', () => {
  const n = col('n', 'numeric', 'number');
  assert.equal(sql(cellCondition('pg', n, '42', false)), '"n" = 42');
  assert.equal(sql(cellCondition('pg', n, '-3.10', false)), '"n" = -3.10');
  assert.equal(sql(cellCondition('pg', n, '1.5e+20', false)), '"n" = 1.5e+20');
  assert.equal(sql(cellCondition('pg', n, 'NaN', false)), `"n" = 'NaN'`);
  assert.equal(sql(cellCondition('pg', col('m', 'money', 'number'), '$1,234.50', false)), `"m" = '$1,234.50'`);
  assert.equal(sql(cellCondition('mssql', col('n', 'decimal(10,2)', 'number'), '12.50', false)), '[n] = 12.50');
  assert.equal(sql(cellCondition('pg', n, '1; DROP TABLE t', false)), `"n" = '1; DROP TABLE t'`, 'whatever it is, it is data');
});

test('booleans: TRUE and FALSE in PostgreSQL, 1 and 0 in SQL Server', () => {
  assert.equal(sql(cellCondition('pg', col('f', 'boolean', 'boolean'), 't', false)), '"f" = TRUE');
  assert.equal(sql(cellCondition('pg', col('f', 'boolean', 'boolean'), 'f', false)), '"f" = FALSE');
  assert.equal(sql(cellCondition('mssql', col('f', 'bit', 'boolean'), '1', false)), '[f] = 1');
  assert.equal(sql(cellCondition('mssql', col('f', 'bit', 'boolean'), 'false', false)), '[f] = 0');
  assert.equal(sql(cellCondition('mssql', col('f', 'bit', 'boolean'), 'true', true)), '([f] <> 1 OR [f] IS NULL)');
});

test('dates and identifiers are text the server reads', () => {
  assert.equal(sql(cellCondition('pg', col('born', 'date', 'datetime'), '2026-01-02', false)), `"born" = '2026-01-02'`);
  assert.equal(sql(cellCondition('pg', col('seen', 'timestamp without time zone', 'datetime'), '2026-01-02 03:04:05', false)), `"seen" = '2026-01-02 03:04:05'`);
  assert.equal(sql(cellCondition('mssql', col('seen', 'datetime2', 'datetime'), '2026-01-02 03:04:05.1234567', false)), `[seen] = '2026-01-02 03:04:05.1234567'`);
  assert.equal(sql(cellCondition('pg', col('u', 'uuid', 'uuid'), '123e4567-e89b-12d3-a456-426614174000', false)), `"u" = '123e4567-e89b-12d3-a456-426614174000'`);
});

test('NULL has its own test, and "not this value" keeps the NULLs', () => {
  const name = col('name', 'text', 'text');
  assert.equal(sql(cellCondition('pg', name, null, false)), '"name" IS NULL');
  assert.equal(sql(cellCondition('pg', name, null, true)), '"name" IS NOT NULL');
  assert.equal(sql(cellCondition('pg', name, 'x', true)), `("name" <> 'x' OR "name" IS NULL)`);
  assert.equal(sql(cellCondition('pg', col('name', 'text', 'text', false), 'x', true)), `"name" <> 'x'`, 'a column that cannot be NULL has no NULLs to keep');
  assert.equal(sql(cellCondition('mssql', name, null, true)), '[name] IS NOT NULL');
});

test('what cannot be compared says so, except for NULL', () => {
  assert.match(reason(cellCondition('pg', col('doc', 'jsonb', 'json'), '{"a":1}', false)), /jsonb.*cannot be compared/);
  assert.match(reason(cellCondition('pg', col('raw', 'bytea', 'binary'), '\\xdead', false)), /cannot be compared/);
  assert.match(reason(cellCondition('mssql', col('raw', 'varbinary(10)', 'binary'), '0xDEAD', true)), /cannot be compared/);
  assert.match(reason(cellCondition('mssql', col('body', 'ntext', 'text'), 'x', false)), /ntext/);
  assert.match(reason(cellCondition('pg', col('x', 'xml', 'text'), '<a/>', false)), /xml/);
  assert.match(reason(cellCondition('pg', col('t', 'text', 'text'), 'a\0b', false)), /cannot be written/);
  assert.equal(sql(cellCondition('pg', col('doc', 'jsonb', 'json'), null, false)), '"doc" IS NULL');
});

test('a condition added to another keeps both', () => {
  assert.equal(andFilter('', `"a" = 1`), `"a" = 1`);
  assert.equal(andFilter('   ', `"a" = 1`), `"a" = 1`);
  assert.equal(andFilter('b > 2', `"a" = 1`), `(b > 2) AND "a" = 1`);
  assert.equal(andFilter('  b > 2 OR c < 1  ', `"a" = 1`), `(b > 2 OR c < 1) AND "a" = 1`);
  // a comment would eat the parenthesis after it
  assert.equal(andFilter('b > 2 -- big', `"a" = 1`), `(b > 2 -- big\n) AND "a" = 1`);
});

test('what a click writes is a filter the server is given as it is written', () => {
  for (const dialect of ['pg', 'mssql'] as const) {
    const name = col('name', dialect === 'pg' ? 'text' : 'nvarchar(40)', 'text');
    for (const value of ["O'Brien", ');--', 'a;b', '"quoted"', '[x]', '']) {
      const first = sql(cellCondition(dialect, name, value, false));
      assert.equal(checkFilter(first, dialect), undefined, first);
      const both = andFilter(first, sql(cellCondition(dialect, name, value, true)));
      assert.equal(checkFilter(both, dialect), undefined, both);
    }
  }
});
