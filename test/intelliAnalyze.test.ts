import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callAt, itemsOf, outputsOf, targetOf } from '../src/intellisense/analyze.ts';
import { cteNames, cursor, scope } from './intelli.ts';

const slotOf = (sql: string, dialect: 'pg' | 'mssql' = 'pg') => cursor(sql, dialect).slot;

test('where a statement starts, and what is typed there', () => {
  assert.equal(slotOf('|'), 'statement');
  const a = cursor('sel|');
  assert.equal(a.slot, 'statement');
  assert.equal(a.word.prefix, 'sel');
  assert.equal(a.word.typing, true);
  assert.equal(slotOf('select 1; |'), 'statement');
  assert.equal(slotOf('select 1;|'), 'statement');
  assert.equal(slotOf('select 1;\n\nsel|'), 'statement');
});

test('the select list, the clauses after it and the keywords that start an operand', () => {
  assert.equal(slotOf('select |'), 'column');
  assert.equal(slotOf('select a, |'), 'column');
  assert.equal(slotOf('select a +|'), 'column');
  assert.equal(slotOf('select a = |'), 'column');
  assert.equal(slotOf('select * |'), 'after-operand');
  assert.equal(slotOf('select a |'), 'after-operand');
  assert.equal(slotOf('select count(*) |'), 'after-operand');
  assert.equal(slotOf('select distinct |'), 'column');
  assert.equal(slotOf('select case when |'), 'column');
  assert.equal(slotOf('select * from t where |'), 'column');
  assert.equal(slotOf('select * from t where a = 1 and |'), 'column');
  assert.equal(slotOf('select * from t where a in (|'), 'column');
  assert.equal(slotOf('select * from t group by |'), 'column');
  assert.equal(slotOf('select * from t order by a, |'), 'column');
  assert.equal(slotOf('select * from t having |'), 'column');
  assert.equal(slotOf('select * from t limit |'), 'value');
  assert.equal(slotOf('select top |', 'mssql'), 'value');
  assert.equal(slotOf('select count(|'), 'column');
  assert.equal(slotOf('select f(a, |'), 'column');
});

test('where a table is expected', () => {
  assert.equal(slotOf('select * from |'), 'table');
  assert.equal(slotOf('select * from users |'), 'after-operand');
  assert.equal(slotOf('select * from users u |'), 'after-operand');
  assert.equal(slotOf('select * from users, |'), 'table');
  assert.equal(slotOf('select * from users u join |'), 'table');
  assert.equal(slotOf('select * from users u left outer join |'), 'table');
  assert.equal(slotOf('select * from users u cross apply |', 'mssql'), 'table');
  assert.equal(slotOf('select * from users u join orders o on |'), 'column');
  assert.equal(slotOf('select * from users u join orders o on o.a = |'), 'column');
  assert.equal(slotOf('select * from users as |'), 'none');
  assert.equal(slotOf('select * from (|'), 'table');
  assert.equal(slotOf('select * from generate_series(|'), 'column');
  assert.equal(slotOf('insert into |'), 'table');
  assert.equal(slotOf('update |'), 'table');
  assert.equal(slotOf('delete from |'), 'table');
  assert.equal(slotOf('drop table |'), 'table');
  assert.equal(slotOf('drop table if exists |'), 'table');
  assert.equal(slotOf('create table if not exists |'), 'none');
  assert.equal(slotOf('alter table |'), 'table');
  assert.equal(slotOf('truncate |'), 'table');
  assert.equal(slotOf('truncate table |'), 'table');
  assert.equal(slotOf('create table |'), 'none');
  assert.equal(slotOf('create index i on |'), 'table');
});

test('writes: insert column lists and values, update sets, delete conditions', () => {
  const list = cursor('insert into orders (|)');
  assert.equal(list.slot, 'column-list');
  assert.equal(list.listOf?.path[0].text, 'orders');
  assert.equal(slotOf('insert into orders (a, |'), 'column-list');
  assert.equal(slotOf('insert into orders (a) values (|'), 'value');
  assert.equal(slotOf('insert into orders (a) values (1, |'), 'value');
  assert.equal(slotOf('insert into orders (a) select |'), 'column');
  assert.equal(slotOf('update orders set |'), 'column');
  assert.equal(slotOf('update orders set a = 1, |'), 'column');
  assert.equal(slotOf('update orders set a = |'), 'column');
  assert.equal(slotOf('delete from orders where |'), 'column');
  assert.equal(cursor('create index ix on orders (|)').listOf?.path[0].text, 'orders');
  assert.equal(slotOf('insert into t (a) on conflict (|', 'pg'), 'column-list');
});

test('types: after ::, AS in a cast, and column definitions', () => {
  assert.equal(slotOf('select x::|'), 'type');
  assert.equal(slotOf('select cast(x as |'), 'type');
  assert.equal(slotOf('select convert(|', 'mssql'), 'type');
  assert.equal(slotOf('create table t (|'), 'none');
  assert.equal(slotOf('create table t (id |'), 'type');
  assert.equal(slotOf('create table t (id int, name |'), 'type');
  assert.equal(slotOf('create table t (id int, |'), 'none');
  assert.equal(slotOf('declare @x |', 'mssql'), 'type');
  assert.equal(slotOf('exec |', 'mssql'), 'routine');
  assert.equal(slotOf('call |'), 'routine');
});

test('nothing is completed in comments, strings and numbers', () => {
  assert.equal(slotOf("select 'abc|"), 'none');
  assert.equal(slotOf("select 'ab|c' from t"), 'none');
  assert.equal(slotOf('select 1 -- hi|'), 'none');
  assert.equal(slotOf('select 1 /* hi|'), 'none');
  assert.equal(slotOf('select 12|'), 'none');
  assert.equal(slotOf("select 'abc'|"), 'after-operand'); // right after the closing quote
  assert.equal(slotOf('select /* x */ |'), 'column');
  assert.equal(slotOf('select 1 -- hi\n, |'), 'column');
  assert.equal(slotOf('select $$ a|', 'pg'), 'none');
});

test('qualifiers and the word being typed', () => {
  const a = cursor('select o.tot| from orders o');
  assert.equal(a.word.prefix, 'tot');
  assert.deepEqual(a.qualifier.map((n) => n.text), ['o']);
  assert.equal(a.slot, 'column');
  const b = cursor('select * from public.|');
  assert.deepEqual(b.qualifier.map((n) => n.text), ['public']);
  assert.equal(b.slot, 'table');
  const c = cursor('select s.t.|');
  assert.deepEqual(c.qualifier.map((n) => n.text), ['s', 't']);
  const d = cursor('select "My Al|" from t');
  assert.equal(d.word.quote, '"');
  assert.equal(d.word.prefix, 'My Al');
  const e = cursor('select [My Al| from t', 'mssql');
  assert.equal(e.word.quote, '[');
  assert.equal(e.word.prefix, 'My Al');
  const f = cursor('select "A"."b|" from t');
  assert.deepEqual(f.qualifier.map((n) => [n.text, n.quoted]), [['A', true]]);
  const g = cursor('select a. |');
  assert.deepEqual(g.qualifier.map((n) => n.text), ['a']); // spaces after the dot do not matter
  const h = cursor('select us|ers from t');
  assert.equal(h.word.prefix, 'us');
  assert.equal(h.word.end - h.word.start, 5); // the whole word is what a completion replaces
});

test('statements are cut at semicolons, a cursor after one is in the next', () => {
  const a = cursor('select 1; select * from users where |; select 3');
  assert.equal(a.stmt, 'select');
  assert.deepEqual(scope(a), ['users']);
  const b = cursor('select | from a; select * from b');
  assert.deepEqual(scope(b), ['a']);
  const c = cursor('select * from a; select | from b');
  assert.deepEqual(scope(c), ['b']);
  // a parenthesis that is never closed does not glue the next statement to this one
  const d = cursor('select * from (select 1; select | from c');
  assert.deepEqual(scope(d), ['c']);
});

test('a word right after a dot is a name, even when it is a keyword; a dot with nothing after it is not', () => {
  assert.deepEqual(scope(cursor('select t.order, t.from from t where |')), ['t']);
  assert.deepEqual(scope(cursor('select t. from users t where |')), ['users=users'].map(() => 't=users'));
  assert.deepEqual(scope(cursor('select t.| from users t')), ['t=users']); // the dot is the one being typed after
});

test('SQL Server cuts batches at GO and does not need semicolons', () => {
  const batch = cursor('select * from a\nGO\nselect | from b', 'mssql');
  assert.deepEqual(scope(batch), ['b']);
  const plain = cursor('select * from a\nwhere x = 1\n\nselect | from b', 'mssql');
  assert.deepEqual(scope(plain), ['b']);
  const sameLine = cursor('select | from a where x = 1', 'mssql');
  assert.deepEqual(scope(sameLine), ['a']);
  const cte = cursor('with x as (select 1 as n)\nselect | from x', 'mssql');
  assert.deepEqual(scope(cte), ['x']);
  assert.deepEqual(cteNames(cte), ['x']);
  const insertSelect = cursor('insert into t (a)\nselect | from u', 'mssql');
  assert.deepEqual(scope(insertSelect), ['u']);
  const caseEnd = cursor("select case when a = 1 then 'x'\n else 'y'\n end as z, | from t", 'mssql');
  assert.deepEqual(scope(caseEnd), ['t']); // END of a CASE does not end the statement
  const vars = cursor('declare @a int = 1\ndeclare @b int\nselect @a, @|', 'mssql');
  assert.deepEqual(vars.variables.sort(), ['@a', '@b']);
  const varsGo = cursor('declare @a int\nGO\nselect @|', 'mssql');
  assert.deepEqual(varsGo.variables, []);
  const vars2 = cursor('declare @a int; select @|', 'mssql');
  assert.deepEqual(vars2.variables, ['@a']); // a variable lives in its batch, not in its statement
});

test('tables of FROM: schemas, aliases with and without AS, joins, functions, hints', () => {
  assert.deepEqual(scope(cursor('select | from users')), ['users']);
  assert.deepEqual(scope(cursor('select | from public.users u')), ['u=public.users']);
  assert.deepEqual(scope(cursor('select | from users as u, orders as o')), ['u=users', 'o=orders']);
  assert.deepEqual(scope(cursor('select | from a join b on a.x = b.x left join c using (x) cross join d')), ['a', 'b', 'c', 'd']);
  assert.deepEqual(scope(cursor('select | from "My Table" t')), ['t="My Table"']);
  assert.deepEqual(scope(cursor('select | from [dbo].[My Table] t', 'mssql')), ['t="dbo"."My Table"']);
  assert.deepEqual(scope(cursor('select | from generate_series(1, 3) g')), ['g=generate_series()']);
  assert.deepEqual(scope(cursor('select | from dbo.users u with (nolock) join orders o with (nolock) on o.u = u.id', 'mssql')), ['u=dbo.users', 'o=orders']);
  assert.deepEqual(scope(cursor('select | from only t')), ['t']);
  assert.deepEqual(scope(cursor('select | from a inner join b on (a.x = b.x and a.y = b.y) join c on c.x = a.x')), ['a', 'b', 'c']);
  assert.deepEqual(scope(cursor('select * from users wh|')), ['users']); // what is being typed is not an alias
  assert.deepEqual(scope(cursor('select | from a cross apply f(a.x) t', 'mssql')), ['a', 't=f()']);
});

test('derived tables, correlated subqueries and common table expressions', () => {
  const derived = cursor('select | from (select id, name from users) x join orders o on o.id = x.id');
  assert.deepEqual(scope(derived), ['x=(subquery)', 'o=orders']);
  const inner = cursor('select * from (select | from users) x');
  assert.deepEqual(scope(inner), ['users']); // a derived table does not see its neighbours
  const correlated = cursor('select * from users u where exists (select 1 from orders o where o.user_id = |)');
  assert.deepEqual(scope(correlated), ['o=orders', '^u=users']);
  const exprSub = cursor('select (select max(x) from t2 where |) from t1');
  assert.deepEqual(scope(exprSub), ['t2', '^t1']);
  const lateral = cursor('select * from users u, lateral (select * from orders o where o.u = |) x');
  assert.deepEqual(scope(lateral), ['o=orders', '^u=users']);

  const cte = cursor('with a as (select 1 as n), b as (select n from a) select | from b');
  assert.deepEqual(scope(cte), ['b']);
  assert.deepEqual(cteNames(cte).sort(), ['a', 'b']);
  const inFirst = cursor('with a as (select | from t), b as (select 2) select * from a');
  assert.deepEqual(cteNames(inFirst), []); // the first one sees no CTE, not even itself
  const inSecond = cursor('with a as (select 1), b as (select | from a) select * from b');
  assert.deepEqual(cteNames(inSecond), ['a']);
  const recursive = cursor('with recursive r as (select 1 union all select | from r) select * from r');
  assert.deepEqual(cteNames(recursive), ['r']);
  assert.deepEqual(scope(recursive), ['r']);
  const nested = cursor('with a as (select 1) select * from (with c as (select 2) select | from c) x');
  assert.deepEqual(cteNames(nested).sort(), ['a', 'c']);
  const union = cursor('with a as (select 1) select 1 union select | from a');
  assert.deepEqual(cteNames(union), ['a']); // the branches of a UNION share the WITH list
});

test('UNION branches have their own tables', () => {
  assert.deepEqual(scope(cursor('select a from t1 union select | from t2')), ['t2']);
  assert.deepEqual(scope(cursor('select | from t1 union all select a from t2')), ['t1']);
  assert.deepEqual(scope(cursor('select a from t1 intersect select b from t2 except select | from t3')), ['t3']);
  assert.deepEqual(scope(cursor('(select a from t1) union (select | from t2)')), ['t2']);
});

test('writes see their target, and only the right tables', () => {
  assert.deepEqual(scope(cursor('update orders o set | from users u where u.id = o.uid')), ['o=orders', 'u=users']);
  assert.deepEqual(scope(cursor('update orders set a = 1 where |')), ['orders']);
  assert.deepEqual(scope(cursor('delete from orders where |')), ['orders']);
  assert.deepEqual(scope(cursor('delete from orders o using users u where |')), ['o=orders', 'u=users']);
  assert.deepEqual(scope(cursor('delete a from orders a join users u on a.uid = u.id where |', 'mssql')), ['a=orders', 'u=users']);
  assert.deepEqual(scope(cursor('insert into t (a, b) select | from u')), ['u']);
  assert.deepEqual(scope(cursor('insert into t (a, b) values (1, 2) returning |')), ['t']);
  assert.deepEqual(scope(cursor('insert into t (a) values (|)')), []);
  assert.deepEqual(scope(cursor('merge into target t using source s on t.id = s.id when matched then update set | = 1', 'mssql')), ['t=target', 's=source']);
  const update = cursor('update only public.orders o set x = 1 |');
  assert.equal(targetOf(update.parsed, update.block)?.path.map((n) => n.text).join('.'), 'public.orders');
  assert.equal(targetOf(update.parsed, update.block)?.alias?.text, 'o');
  assert.deepEqual(scope(cursor('update top (5) orders set | = 1', 'mssql')), ['orders']);
});

test('what a SELECT calls its columns', () => {
  const names = (sql: string, dialect: 'pg' | 'mssql' = 'pg') => {
    const a = cursor(`select * from (${sql}) x |`, dialect);
    return outputsOf(a.parsed, a.block.children[0]).map((o) => (o.star ? `${o.star.map((n) => n.text).join('.')}${o.star.length ? '.' : ''}*` : (o.name ?? '?')));
  };
  assert.deepEqual(names('select id, name from t'), ['id', 'name']);
  assert.deepEqual(names('select t.id, t.name as n, t.x y from t'), ['id', 'n', 'y']);
  assert.deepEqual(names('select a + 1 as inc, a + 1, count(*) from t'), ['inc', '?', 'count']);
  assert.deepEqual(names('select *, t.* , s.t.* from t'), ['*', 't.*', 's.t.*']);
  assert.deepEqual(names('select distinct on (a) a, b from t'), ['a', 'b']);
  assert.deepEqual(names('select top 5 a, b from t', 'mssql'), ['a', 'b']);
  assert.deepEqual(names('select top (5) percent a from t', 'mssql'), ['a']);
  assert.deepEqual(names('select total = sum(x), n = count(*) from t', 'mssql'), ['total', 'n']);
  assert.deepEqual(names("select f(a, 'x,y'), (select 1, 2) from t"), ['f', '?']);
  assert.deepEqual(names('select case when a then 1 else 2 end c from t'), ['c']);
  assert.deepEqual(names('select "A b", [c] from t', 'mssql'), ['A b', 'c']);
});

test('the call whose parentheses the cursor is inside', () => {
  const at = (sql: string) => {
    const a = cursor(sql);
    const call = callAt(a.parsed, a.k);
    return call ? `${call.path.map((n) => n.text).join('.')}:${call.arg}` : undefined;
  };
  assert.equal(at('select coalesce(|'), 'coalesce:0');
  assert.equal(at('select coalesce(a, |'), 'coalesce:1');
  assert.equal(at('select coalesce(a, f(b), |'), 'coalesce:2');
  assert.equal(at('select coalesce(a, f(b, |'), 'f:1');
  assert.equal(at('select s.f(a, |'), 's.f:1');
  assert.equal(at('select a in (|'), undefined);
  assert.equal(at('select (a + |'), undefined);
  assert.equal(at('select f(a) + |'), undefined);
  assert.equal(at('select x where y in (select f(|'), 'f:0');
  assert.equal(at('select max(coalesce(a, (select 1, |'), undefined);
});

test('the case reserved words are written in', () => {
  const upper = cursor('SELECT a FROM t WHERE |');
  assert.ok(upper.upperWords > 0 && upper.lowerWords === 0);
  const lower = cursor('select a from t where |');
  assert.ok(lower.lowerWords > 0 && lower.upperWords === 0);
  const none = cursor('|');
  assert.equal(none.upperWords + none.lowerWords, 0);
});

test('half typed and broken text never throws', () => {
  for (const sql of ['select * from (', 'select ((((|', ')))) select |', "select 'unterminated", 'select /* never closed', 'with', 'with a as', 'with a as (', 'select from |', 'from |', 'where |', ',,,|', '. |', '::|']) {
    const text = sql.includes('|') ? sql : `${sql}|`;
    for (const dialect of ['pg', 'mssql', 'mysql', 'sqlite', 'oracle'] as const) assert.doesNotThrow(() => cursor(text, dialect), `${dialect}: ${sql}`);
  }
  const a = cursor('select * from users u where |');
  assert.deepEqual(itemsOf(a.parsed, a.block).map((s) => s.alias?.text), ['u']);
});

test('a large script is analysed fast enough to run on every keystroke', () => {
  const sql = Array.from({ length: 5000 }, (_, i) => `select a${i}, b from t${i} join u${i} on u${i}.x = t${i}.x where c = ${i};`).join('\n') + '\nselect | from last_table';
  const offset = sql.indexOf('|');
  // CPU time, in ms: what the analysis costs, not how long it waited for a machine busy with the other test files.
  const cpuMs = (): number => {
    const usage = process.cpuUsage();
    return (usage.user + usage.system) / 1000;
  };
  let a = cursor(sql);
  let ms = Number.POSITIVE_INFINITY;
  // The first run of a code path also pays for V8 compiling it (or for a garbage collection) and a shared CI core is
  // slower than a developer's: count the best of three runs. A real regression is slow every time.
  for (let attempt = 0; attempt < 3; attempt++) {
    const started = cpuMs();
    a = cursor(sql);
    ms = Math.min(ms, cpuMs() - started);
  }
  assert.deepEqual(scope(a), ['last_table']);
  assert.ok(offset > 100_000);
  assert.ok(ms < 200, `took ${ms.toFixed(0)} ms`);
});
