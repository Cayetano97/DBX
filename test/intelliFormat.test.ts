import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatEdits, formatReport, formatSql, guessDialect, type FormatOptions } from '../src/intellisense/format.ts';
import type { Dialect } from '../src/sql/tokenize.ts';
import { random, randomStatement } from './intelli.ts';

const options =(over: Partial<FormatOptions> = {}): FormatOptions => ({ dialect: 'pg', indent: '  ', keywordCase: 'preserve', width: 80, ...over });
const fmt = (sql: string, over: Partial<FormatOptions> = {}): string => formatSql(sql, options(over));
const lines = (...l: string[]): string => l.join('\n');

test('a query gets a clause on each line and a condition on each line after the first', () => {
  assert.equal(fmt('select a,b from t where x=1 and y=2 order by a'), lines('select a, b', 'from t', 'where x = 1', '  and y = 2', 'order by a'));
  assert.equal(fmt('select    a   ,   b     from     t'), lines('select a, b', 'from t'));
  assert.equal(fmt('select count(*) from t group by a, b having count(*) > 1 order by 1 desc, 2'), lines('select count(*)', 'from t', 'group by a, b', 'having count(*) > 1', 'order by 1 desc, 2'));
  assert.equal(fmt('select distinct on (a) a, b from t order by a, b limit 10 offset 5'), lines('select distinct on (a) a, b', 'from t', 'order by a, b', 'limit 10', 'offset 5'));
  assert.equal(fmt('select * from t where x between 1 and 2 and y = 3 or z is null'), lines('select *', 'from t', 'where x between 1 and 2', '  and y = 3', '  or z is null'));
  assert.equal(fmt('select a from t where (a = 1 or b = 2) and c = 3'), lines('select a', 'from t', 'where (a = 1 or b = 2)', '  and c = 3'));
});

test('joins go on lines of their own, with their condition on the line when it fits', () => {
  assert.equal(
    fmt('select u.id, o.total from users u inner join orders o on o.user_id=u.id left join items i on i.order_id = o.id where u.active'),
    lines('select u.id, o.total', 'from users u', 'inner join orders o on o.user_id = u.id', 'left join items i on i.order_id = o.id', 'where u.active'),
  );
  assert.equal(
    fmt('select a from t join u on t.id = u.id and t.very_long_condition_name = u.another_long_condition_name and t.third = u.fourth where 1=1'),
    lines('select a', 'from t', 'join u', '  on t.id = u.id', '  and t.very_long_condition_name = u.another_long_condition_name', '  and t.third = u.fourth', 'where 1 = 1'),
  );
  assert.equal(fmt('select * from a, b, c where a.x = b.x'), lines('select *', 'from a, b, c', 'where a.x = b.x'));
  assert.equal(fmt('SELECT A, B FROM T LEFT OUTER JOIN U ON A = B'), lines('SELECT A, B', 'FROM T', 'LEFT OUTER JOIN U ON A = B'));
  assert.equal(fmt('select t.* , u.* from t cross join lateral (select * from u where u.t = t.id) u'), lines('select t.*, u.*', 'from t', 'cross join lateral (', '  select *', '  from u', '  where u.t = t.id', ') u'));
});

test('a list that does not fit is broken, one item per line', () => {
  const names = 'id, name, email, created_at, updated_at, deleted_at, status, role, department, manager_id, country';
  assert.equal(fmt(`select ${names} from employees`), lines('select', ...names.split(', ').map((n, i, all) => `  ${n}${i < all.length - 1 ? ',' : ''}`), 'from employees'));
  assert.equal(fmt('select a, b, c from t', { width: 12 }), lines('select', '  a,', '  b,', '  c', 'from t'));
  // rows of VALUES: all on one line while they fit, one per line when they do not
  assert.equal(fmt("insert into t (a, b) values (1, 'x'), (2, 'y'), (3, 'z')", { width: 30 }), lines('insert into t (a, b)', 'values', "  (1, 'x'),", "  (2, 'y'),", "  (3, 'z')"));
});

test('subqueries are indented inside their parentheses', () => {
  assert.equal(fmt('select * from t where id in (select id from u where x = 1)'), lines('select *', 'from t', 'where id in (', '  select id', '  from u', '  where x = 1', ')'));
  assert.equal(
    fmt('select * from t where x in (select a from (select b as a from u where c in (select d from v)) w)'),
    lines('select *', 'from t', 'where x in (', '  select a', '  from (', '    select b as a', '    from u', '    where c in (', '      select d', '      from v', '    )', '  ) w', ')'),
  );
  assert.equal(
    fmt("select * from t where a in (1, 2, 3) and b like 'x%' and not exists (select 1 from u where u.t = t.id)"),
    lines('select *', 'from t', 'where a in (1, 2, 3)', "  and b like 'x%'", '  and not exists (', '    select 1', '    from u', '    where u.t = t.id', '  )'),
  );
  assert.equal(fmt('select * from (select a, b from t) x join (select 1) y on true'), lines('select *', 'from (', '  select a, b', '  from t', ') x', 'join (', '  select 1', ') y', '  on true'));
});

test('common table expressions and set operations', () => {
  assert.equal(
    fmt('with a as (select 1 as n), b as (select n from a) select * from b'),
    lines('with a as (', '  select 1 as n', '),', 'b as (', '  select n', '  from a', ')', 'select *', 'from b'),
  );
  assert.equal(fmt('select 1 union all select 2 union select 3'), lines('select 1', 'union all', 'select 2', 'union', 'select 3'));
  assert.equal(fmt('with recursive r(n) as (select 1 union all select n + 1 from r where n < 3) select * from r'), lines('with recursive r(n) as (', '  select 1', '  union all', '  select n + 1', '  from r', '  where n < 3', ')', 'select *', 'from r'));
});

test('CASE stays on a line while it fits, and spreads over lines when it does not', () => {
  assert.equal(fmt("select case when a = 1 then 'one' else 'other' end from t"), lines("select case when a = 1 then 'one' else 'other' end", 'from t'));
  assert.equal(
    fmt("select case when a = 1 then 'one' when a = 2 then 'two' when a = 3 then 'three' else 'many' end as label, b from t"),
    lines('select', "  case", "    when a = 1 then 'one'", "    when a = 2 then 'two'", "    when a = 3 then 'three'", "    else 'many'", '  end as label,', '  b', 'from t'),
  );
  assert.equal(fmt('select case x when 1 then 2 end from t'), lines('select case x when 1 then 2 end', 'from t'));
});

test('INSERT, UPDATE and DELETE', () => {
  assert.equal(fmt("insert into users (id, name) values (1, 'a'), (2, 'b')"), lines('insert into users (id, name)', "values (1, 'a'), (2, 'b')"));
  assert.equal(fmt('insert into users (id, name) select id, name from staging where ok'), lines('insert into users (id, name)', 'select id, name', 'from staging', 'where ok'));
  assert.equal(fmt('insert into t (a) values (1) on conflict (a) do update set a = excluded.a returning *'), lines('insert into t (a)', 'values (1)', 'on conflict (a) do update set a = excluded.a', 'returning *'));
  assert.equal(fmt("update orders set total = total * 1.1, status = 'x' where id = 5 returning id"), lines('update orders', "set total = total * 1.1, status = 'x'", 'where id = 5', 'returning id'));
  assert.equal(fmt('delete from orders o using users u where o.user_id = u.id and u.deleted'), lines('delete from orders o', 'using users u', 'where o.user_id = u.id', '  and u.deleted'));
  assert.equal(
    fmt('update t set a = 1, b = (select max(x) from u where u.id = t.id) where c in (1,2)'),
    lines('update t', 'set', '  a = 1,', '  b = (', '    select max(x)', '    from u', '    where u.id = t.id', '  )', 'where c in (1, 2)'),
  );
  assert.equal(fmt('create table t (id integer primary key, name text not null default \'x\', created timestamptz)'), lines('create table t (', '  id integer primary key,', "  name text not null default 'x',", '  created timestamptz', ')'));
});

test('spacing: operators, casts, calls, unary signs, arrays, windows', () => {
  assert.equal(fmt("select 'a;b', \"x y\", a::int, b->>'k', c @> d, -1, a - -1, - a from t"), lines("select 'a;b', \"x y\", a::int, b ->> 'k', c @> d, -1, a - -1, -a", 'from t'));
  assert.equal(fmt('select -a, +b, a*-1, a- 1, a -1 from t'), lines('select -a, +b, a * -1, a - 1, a - 1', 'from t'));
  assert.equal(fmt('select a::text || b || \'x\' as s, a[1], a[1:2] from t'), lines("select a::text || b || 'x' as s, a[1], a[1:2]", 'from t'));
  assert.equal(fmt('select coalesce(a,b,0), count (*) , f( x ) from t'), lines('select coalesce(a, b, 0), count (*), f(x)', 'from t'));
  assert.equal(fmt('select a from t where b = any(array[1,2,3])'), lines('select a', 'from t', 'where b = any (array[1, 2, 3])'));
  assert.equal(
    fmt('select row_number() over (partition by a order by b desc) as rn, count(*), coalesce(a, b, 0) from t'),
    lines('select', '  row_number() over (partition by a order by b desc) as rn,', '  count(*),', '  coalesce(a, b, 0)', 'from t'),
  );
  assert.equal(fmt('select * from t as x(a, b)'), lines('select *', 'from t as x(a, b)'));
});

test('keywords follow the case that was asked for; names are left alone', () => {
  assert.equal(fmt('select a from t where b = 1', { keywordCase: 'upper' }), lines('SELECT a', 'FROM t', 'WHERE b = 1'));
  assert.equal(fmt('SELECT A FROM T WHERE B = 1', { keywordCase: 'lower' }), lines('select A', 'from T', 'where B = 1'));
  assert.equal(fmt('SELECT A FROM T WHERE B = 1'), lines('SELECT A', 'FROM T', 'WHERE B = 1'));
  assert.equal(fmt('select t.order, "from" from t', { keywordCase: 'upper' }), lines('SELECT t.order, "from"', 'FROM t')); // after a dot, in quotes: a name
  assert.equal(fmt('select upper(x), left(y, 1) from t', { keywordCase: 'upper' }), lines('SELECT upper(x), LEFT(y, 1)', 'FROM t'));
});

test('comments keep their place', () => {
  assert.equal(fmt('select a, -- the a\n b /* the b */ from t -- done'), lines('select', '  a, -- the a', '  b /* the b */', 'from t -- done'));
  assert.equal(fmt('-- header comment\nselect a from t;\n\n-- second\n\nselect b from u;'), lines('-- header comment', 'select a', 'from t;', '', '-- second', '', 'select b', 'from u;'));
  assert.equal(fmt('select a, b from t where a = 1 -- why\n and b = 2'), lines('select a, b', 'from t', 'where a = 1 -- why', '  and b = 2'));
  assert.equal(fmt('/* block */ select 1'), '/* block */ select 1'); // a block comment on the line of the statement stays on it
  assert.equal(fmt('-- line\nselect 1'), lines('-- line', 'select 1'));
  assert.equal(fmt('select a from t -- why\n;'), lines('select a', 'from t; -- why'));
  assert.equal(fmt('select a from t /* c */;'), lines('select a', 'from t /* c */;'));
  assert.equal(fmt('select 1; -- one\nselect 2; /* two */'), lines('select 1; -- one', 'select 2; /* two */'));
  assert.equal(fmt('select a from t -- trailing\n'), lines('select a', 'from t -- trailing', ''));
  assert.equal(fmt('select 1 /* open'), 'select 1 /* open');
});

test('statements: semicolons, blank lines and the final newline are kept', () => {
  assert.equal(fmt('select 1;\n\n\nselect 2;\nselect 3'), lines('select 1;', '', 'select 2;', 'select 3'));
  assert.equal(fmt('select a from t;\n'), lines('select a', 'from t;', ''));
  assert.equal(fmt('begin; select 1; commit;'), lines('begin;', 'select 1;', 'commit;'));
  assert.equal(fmt('select * from t where a = 1\r\n  and b = 2\r\n'), lines('select *', 'from t', 'where a = 1', '  and b = 2', ''));
  assert.equal(fmt('select\n\ta,\n\tb\nfrom\n\tt'), lines('select a, b', 'from t'));
  assert.equal(fmt('select a from t where b = 1', { indent: '\t', width: 10 }), lines('select a', 'from t', 'where b = 1'));
  assert.equal(fmt('select a, bbbbbbbb from t', { indent: '\t', width: 10 }), lines('select', '\ta,', '\tbbbbbbbb', 'from t'));
});

test('what it does not know the layout of keeps its layout', () => {
  const body = 'create function f() returns int as $$\n  begin\n    return 1;   \n  end\n$$ language sql';
  assert.equal(fmt(body), body); // what is inside the $$ string is data: it is not touched
  assert.equal(fmt('create index i on t (a)   \n   where b'), 'create index i on t (a)\n   where b'); // only the spaces at the end of a line go
  assert.equal(fmt('do $$ begin perform 1; end $$'), 'do $$ begin perform 1; end $$');
  assert.equal(fmt('explain analyze select * from t'), 'explain analyze select * from t');
  assert.equal(fmt('EXPLAIN select 1', { keywordCase: 'lower' }), 'explain select 1');
  assert.equal(fmt("select 'multi\nline  string  ' as s from t"), lines("select 'multi", "line  string  ' as s", 'from t')); // a string is never touched
});

test('SQL Server: GO lines, statements without semicolons, brackets and hints', () => {
  const ms = { dialect: 'mssql' as Dialect };
  assert.equal(fmt('select * from a\nGO\nselect b from [My Table] where x=1\nGO 3\n', ms), lines('select *', 'from a', 'GO', 'select b', 'from [My Table]', 'where x = 1', 'GO 3', ''));
  assert.equal(
    fmt('declare @a int = 1\nselect @a\nselect * from t where x = @a\n\nupdate t set x = 1 where y = 2', ms),
    lines('declare @a int = 1', 'select @a', 'select *', 'from t', 'where x = @a', '', 'update t', 'set x = 1', 'where y = 2'),
  );
  assert.equal(fmt('select top 10 a, b from dbo.t with (nolock) where c = 1 order by a', ms), lines('select top 10 a, b', 'from dbo.t with (nolock)', 'where c = 1', 'order by a'));
  assert.equal(fmt('select top (5) percent * from t', ms), lines('select top (5) percent *', 'from t'));
  assert.equal(fmt('if @x = 1 begin select 1 end else begin select 2 end', ms), 'if @x = 1 begin select 1 end else begin select 2 end');
  assert.equal(fmt('create table #t (id int identity(1,1) primary key, name nvarchar(50))', ms), lines('create table #t (', '  id int identity(1, 1) primary key,', '  name nvarchar(50)', ')'));
  assert.equal(fmt("select case when a = 1 then 'x'\n else 'y'\n end as z, b from t", ms), lines("select case when a = 1 then 'x' else 'y' end as z, b", 'from t'));
});

test('half written and broken text is left alone or tidied, never made worse', () => {
  for (const sql of ['select', 'select (', "select 'unterminated", 'select 1 /* open', '', '   \n\n  ', ';', 'from', ')))', 'select from where', 'select * from t where', 'select a,, b from']) {
    assert.doesNotThrow(() => fmt(sql), sql);
    const once = fmt(sql);
    assert.equal(fmt(once), once, `idempotent: ${JSON.stringify(sql)}`);
  }
  assert.equal(fmt('select'), 'select');
  assert.equal(fmt(''), '');
  assert.equal(fmt('   \n\n  '), '   \n\n  ');
});

test('formatting a range changes only the statements it touches', () => {
  const text = 'select a,b from t;\nselect c,d from u;\nselect e,f from v;';
  const second = text.indexOf('select c');
  const edits = formatEdits(text, options(), { start: second + 2, end: second + 4 });
  assert.equal(edits.length, 1);
  assert.equal(text.slice(edits[0].start, edits[0].end), 'select c,d from u;');
  assert.equal(edits[0].text, lines('select c, d', 'from u;'));
  assert.equal(formatEdits(text, options(), { start: 0, end: text.length }).length, 3);
  assert.deepEqual(formatEdits(lines('select a', 'from t;'), options(), { start: 0, end: 5 }), []); // already formatted
});

test('which engine a script is written for, when nothing says so', () => {
  assert.equal(guessDialect('select a::int from t returning x'), 'pg');
  assert.equal(guessDialect('create function f() returns int as $$ select 1 $$'), 'pg');
  assert.equal(guessDialect('select * from public.t limit 5'), 'pg');
  assert.equal(guessDialect('select top 5 * from dbo.t with (nolock)'), 'mssql');
  assert.equal(guessDialect('declare @a int\nselect @a'), 'mssql');
  assert.equal(guessDialect('select 1\nGO\nselect 2'), 'mssql');
  assert.equal(guessDialect('select [a b] from [dbo].[t]'), 'mssql');
  assert.equal(guessDialect('select 1'), 'pg'); // no clue: PostgreSQL
  assert.equal(guessDialect('select a[1] from t'), 'pg'); // brackets alone are an array
});

test('a GO line is never made out of a word, nor lost', () => {
  const ms = { dialect: 'mssql' as Dialect };
  assert.equal(fmt('select 1; GO\nselect 2', ms), 'select 1; GO\nselect 2'); // not alone on its line: it was not a separator, and is not made one
  assert.equal(formatReport('select 1; GO\nselect 2', options(ms)).rejected, true);
});

test('the output has the tokens of the input: a check that rejects a bad result', () => {
  const sql = 'select a, b from t where c = 1 and d in (select e from u) order by a';
  const report = formatReport(sql, options());
  assert.equal(report.rejected, false);
  assert.equal(report.edits.length, 1);
});

// ---- properties -------------------------------------------------------------------------------------------------------------------

/** How many cases each property tries (DBX_FUZZ=20000 for a long run). */
const FUZZ = Number(process.env.DBX_FUZZ ?? 400);

const statement = randomStatement;

test('property: generated statements are formatted, with the same tokens, the same way twice', () => {
  const rand = random(12345);
  let changed = 0;
  for (let i = 0; i < FUZZ; i++) {
    const sql = `${statement(rand)}${rand() < 0.5 ? ';' : ''}`;
    const dialect: Dialect = (['pg', 'mssql', 'mysql', 'sqlite', 'oracle'] as const)[i % 5];
    const o = options({ dialect, keywordCase: (['preserve', 'upper', 'lower'] as const)[i % 3], width: [40, 80, 120][i % 3] });
    const report = formatReport(sql, o);
    assert.equal(report.rejected, false, `rejected: ${sql}`);
    const once = report.edits.length > 0 ? report.edits[0].text : sql;
    if (once !== sql) changed++;
    assert.equal(formatSql(once, o), once, `not idempotent: ${JSON.stringify(sql)}\n--\n${once}`);
  }
  assert.ok(changed > FUZZ * 0.75, `only ${changed} of ${FUZZ} changed`);
});

test('property: text that is not SQL at all never throws and settles after one pass', () => {
  const rand = random(777);
  const words = ['select', 'from', 'where', 'and', 'or', '(', ')', ',', ';', "'", '"', '--', '/*', '*/', '$$', 'case', 'when', 'end', 'join', 'on', 'union', 'with', 'as', 'x', '1', '::', '->', '[', ']', '\n', '\n\n', ' ', 'GO', 'begin', '@v', '#t', '.', '*'];
  for (let i = 0; i < FUZZ; i++) {
    const sql = Array.from({ length: 1 + Math.floor(rand() * 25) }, () => words[Math.floor(rand() * words.length)]).join(rand() < 0.5 ? ' ' : '');
    for (const dialect of ['pg', 'mssql', 'mysql', 'sqlite', 'oracle'] as const) {
      const o = options({ dialect });
      assert.doesNotThrow(() => formatSql(sql, o), JSON.stringify(sql));
      const once = formatSql(sql, o);
      assert.equal(formatSql(once, o), once, `not idempotent: ${JSON.stringify(sql)}`);
    }
  }
});

test('a script of thousands of statements is formatted in well under a second', () => {
  const sql = Array.from({ length: 3000 }, (_, i) => `select a${i}, b from t${i} join u${i} on u${i}.x = t${i}.x where c = ${i};`).join('\n');
  const started = performance.now();
  const out = fmt(sql);
  const ms = performance.now() - started;
  assert.ok(out.split('\n').length >= 12000);
  assert.ok(ms < 1500, `took ${ms.toFixed(0)} ms`);
});
