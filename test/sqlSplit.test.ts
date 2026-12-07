import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changesSchema, splitScript, statementAt, summarize } from '../src/sql/split.ts';
import { tokenize, type Dialect } from '../src/sql/tokenize.ts';

const texts = (sql: string, dialect: Dialect) => splitScript(sql, dialect).map((u) => u.text);
const kinds = (sql: string, dialect: Dialect) => tokenize(sql, dialect).map((t) => `${t.kind}:${sql.slice(t.start, t.end)}`);

test('tokens: strings keep doubled quotes, quoted identifiers and comments stay whole', () => {
  assert.deepEqual(kinds("select 'it''s', \"a\"\"b\", 1.5e+3 -- tail", 'pg'), ['word:select', "string:'it''s'", 'punct:,', 'quoted:"a""b"', 'punct:,', 'number:1.5e+3', 'comment:-- tail']);
  assert.deepEqual(kinds('a /* x /* nested */ y */ b', 'pg'), ['word:a', 'comment:/* x /* nested */ y */', 'word:b']);
  assert.deepEqual(kinds('a /* x /* nested */ y */ b', 'mssql'), ['word:a', 'comment:/* x /* nested */ y */', 'word:b']);
});

test('tokens: PostgreSQL escape strings, dollar quotes and parameters', () => {
  assert.deepEqual(kinds("E'a\\'b' x", 'pg'), ["string:E'a\\'b'", 'word:x']);
  assert.deepEqual(kinds("'a\\' x", 'pg'), ["string:'a\\'", 'word:x']); // plain strings do not read backslashes
  assert.deepEqual(kinds('$$ a; b $$ c', 'pg'), ['string:$$ a; b $$', 'word:c']);
  assert.deepEqual(kinds('$tag$ $$ ; $tag$ x', 'pg'), ['string:$tag$ $$ ; $tag$', 'word:x']);
  assert.deepEqual(kinds('where a = $1 and b = $22', 'pg'), ['word:where', 'word:a', 'punct:=', 'word:$1', 'word:and', 'word:b', 'punct:=', 'word:$22']);
  assert.deepEqual(kinds('a$b$c', 'pg'), ['word:a$b$c']); // dollars inside an identifier are part of it
});

test('tokens: SQL Server brackets, temp tables and variables', () => {
  assert.deepEqual(kinds('select [a]]b], #t, ##g, @v, @@rowcount', 'mssql'), ['word:select', 'quoted:[a]]b]', 'punct:,', 'word:#t', 'punct:,', 'word:##g', 'punct:,', 'word:@v', 'punct:,', 'word:@@rowcount']);
});

test('tokens: unterminated strings and comments run to the end instead of failing', () => {
  assert.deepEqual(kinds("select 'abc", 'pg'), ['word:select', "string:'abc"]);
  assert.deepEqual(kinds('select /* abc', 'mssql'), ['word:select', 'comment:/* abc']);
  assert.deepEqual(kinds('select [abc', 'mssql'), ['word:select', 'quoted:[abc']);
  assert.deepEqual(kinds('x $$ never closed', 'pg'), ['word:x', 'string:$$ never closed']);
});

test('PostgreSQL: statements are cut at semicolons, the last one needs none', () => {
  assert.deepEqual(texts('select 1; select 2;\nselect 3', 'pg'), ['select 1', 'select 2', 'select 3']);
  assert.deepEqual(texts('  select 1  ;;  ; select 2 ', 'pg'), ['select 1', 'select 2']);
  assert.deepEqual(texts('', 'pg'), []);
  assert.deepEqual(texts('-- only a comment\n/* and another */', 'pg'), []);
});

test('PostgreSQL: semicolons inside strings, comments, quotes, dollar quotes and parentheses do not cut', () => {
  assert.deepEqual(texts("select ';' ; select \"a;b\"; select 1 -- ; no\n; select /* ; */ 2", 'pg'), ["select ';'", 'select "a;b"', 'select 1 -- ; no', 'select /* ; */ 2']);
  assert.deepEqual(texts("create function f() returns int as $$ begin select 1; return 2; end $$ language plpgsql; select f();", 'pg'), [
    'create function f() returns int as $$ begin select 1; return 2; end $$ language plpgsql',
    'select f()',
  ]);
  assert.deepEqual(texts('create rule r as on insert to t do also (insert into a values (1); insert into b values (2)); select 1', 'pg'), [
    'create rule r as on insert to t do also (insert into a values (1); insert into b values (2))',
    'select 1',
  ]);
});

test('PostgreSQL: BEGIN ATOMIC bodies stay in one statement, BEGIN alone starts a transaction', () => {
  assert.deepEqual(texts('begin; select 1; commit;', 'pg'), ['begin', 'select 1', 'commit']);
  assert.deepEqual(texts('create function f() returns int language sql begin atomic select 1; select case when true then 2 end; end; select 3', 'pg'), [
    'create function f() returns int language sql begin atomic select 1; select case when true then 2 end; end',
    'select 3',
  ]);
});

test('PostgreSQL: a unit remembers where it was, comments before it included', () => {
  const sql = 'select 1;\n-- the second\nselect 2;';
  const units = splitScript(sql, 'pg');
  assert.equal(units.length, 2);
  assert.equal(units[1].text, '-- the second\nselect 2');
  assert.equal(sql.slice(units[1].start, units[1].end), units[1].text);
  assert.equal(units[1].reach, sql.length);
});

test('SQL Server: scripts are cut into batches at GO lines, not at semicolons', () => {
  const sql = 'declare @x int = 1;\nselect @x;\nGO\nselect 2\ngo\n  GO 3  \nselect 3 -- end\nGO -- done\n';
  assert.deepEqual(texts(sql, 'mssql'), ['declare @x int = 1;\nselect @x;', 'select 2', 'select 3 -- end']);
});

test('SQL Server: GO inside text, or sharing its line, is not a separator', () => {
  assert.deepEqual(texts("select 'a\nGO\nb'\nGO\nselect 1", 'mssql'), ["select 'a\nGO\nb'", 'select 1']);
  assert.deepEqual(texts('select 1 /*\nGO\n*/ select 2', 'mssql'), ['select 1 /*\nGO\n*/ select 2']);
  assert.deepEqual(texts('select go from t\nselect 2', 'mssql'), ['select go from t\nselect 2']);
  assert.deepEqual(texts('GO\nselect 1\nGO\n', 'mssql'), ['select 1']);
});

test('SQL Server: the statement at the cursor is cut at semicolons, but a BEGIN...END block is one statement', () => {
  const sql = 'select 1;\nif 1 = 1 begin select 2; select case when 1 = 1 then 3 end; end;\nbegin tran;\nselect 4;';
  assert.deepEqual(
    [0, 12, 40, 80, 95].map((offset) => statementAt(sql, offset, 'mssql')?.text),
    ['select 1', 'if 1 = 1 begin select 2; select case when 1 = 1 then 3 end; end', 'if 1 = 1 begin select 2; select case when 1 = 1 then 3 end; end', 'begin tran', 'select 4'],
  );
});

test('SQL Server: TRY and CATCH blocks and GO bound the statement at the cursor', () => {
  const sql = 'begin try select 1; select 2; end try begin catch select 3; end catch;\nGO\nselect 4';
  const first = statementAt(sql, 5, 'mssql');
  assert.equal(first?.text, 'begin try select 1; select 2; end try begin catch select 3; end catch');
  assert.equal(statementAt(sql, sql.length, 'mssql')?.text, 'select 4');
});

test('the statement at the cursor: inside, right after the semicolon, in the gap, before the first, after the last', () => {
  const sql = 'select 1;\n\nselect 2;\n\n-- tail';
  const at = (offset: number) => statementAt(sql, offset, 'pg')?.text;
  assert.equal(at(3), 'select 1');
  assert.equal(at(9), 'select 1'); // right after the `;`
  assert.equal(at(10), 'select 1'); // on the blank line after it
  assert.equal(at(12), 'select 2');
  assert.equal(at(sql.length), 'select 2');
  assert.equal(statementAt('   \n -- nothing', 0, 'pg'), undefined);
  assert.equal(statementAt('\n\nselect 1', 0, 'pg')?.text, 'select 1');
});

test('summaries are one line of what the statement says', () => {
  assert.equal(summarize('-- note\n\n  select   a,\n b from t'), 'select a,');
  assert.equal(summarize('select ' + 'x'.repeat(200), 20), `select ${'x'.repeat(12)}…`);
  assert.equal(summarize('-- only a comment'), '-- only a comment');
});

test('a large script is cut in one pass', () => {
  const sql = Array.from({ length: 50_000 }, (_, i) => `select ${i}, 'a;b' from t where x = ${i};`).join('\n');
  const started = performance.now();
  const units = splitScript(sql, 'pg');
  const ms = performance.now() - started;
  assert.equal(units.length, 50_000);
  assert.ok(ms < 1500, `took ${ms.toFixed(0)} ms`);
});

test('the statements that leave the object tree out of date', () => {
  const changes = (sql: string, dialect: 'pg' | 'mssql' = 'pg') => changesSchema(sql, dialect);
  for (const sql of ['create table t (a int)', '-- new\nCREATE INDEX i ON t (a)', 'alter table t add b int', 'drop view v', 'truncate table t', "comment on table t is 'x'", 'select * into copy from t']) assert.equal(changes(sql), true, sql);
  for (const sql of ['select 1', 'insert into t values (1)', 'update t set a = 1', 'delete from t', 'begin', "select 'create table x'", 'with x as (select 1) select * from x', '', '-- create table x']) assert.equal(changes(sql), false, sql);
  assert.equal(changes('create table #t (a int)', 'mssql'), true);
});
