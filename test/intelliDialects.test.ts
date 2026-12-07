// IntelliSense on MySQL, SQLite and Oracle: how names are written and read back, what is offered where, the functions of each
// engine, hover and parameter help, the formatter. (PostgreSQL and SQL Server are in the other intelli*.test.ts files.)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze } from '../src/intellisense/analyze.ts';
import { complete, type Candidate } from '../src/intellisense/complete.ts';
import { formatSql, type FormatOptions } from '../src/intellisense/format.ts';
import { hoverAt } from '../src/intellisense/hover.ts';
import { signatureAt } from '../src/intellisense/signature.ts';
import type { Dialect } from '../src/sql/tokenize.ts';
import { cursor, fakeCatalog, sampleData, type FakeData } from './intelli.ts';

type More = 'mysql' | 'sqlite' | 'oracle';
const ENGINES: More[] = ['mysql', 'sqlite', 'oracle'];

/** The sample catalog with the schema and the names of the engine: the schema is a database in MySQL, `main` in SQLite and a user (in capitals) in Oracle. */
function dataFor(dialect: More): FakeData {
  const base = sampleData('mssql');
  const schema = dialect === 'mysql' ? 'shop' : dialect === 'sqlite' ? 'main' : 'SHOP';
  const up = (s: string): string => (dialect === 'oracle' ? s.toUpperCase() : s);
  const out: FakeData = { searchPath: [schema], schemas: [schema, up('sales')], objects: {}, columns: {}, functions: {}, keys: {} };
  for (const [key, list] of Object.entries(base.objects)) out.objects[key === 'dbo' ? schema : up(key)] = list.map((o) => ({ ...o, name: up(o.name) }));
  for (const [key, list] of Object.entries(base.columns)) {
    const [s, t] = key.split('.');
    out.columns[`${s === 'dbo' ? schema : up(s)}.${up(t)}`] = list.map((c) => ({ ...c, name: up(c.name) }));
  }
  for (const [key, list] of Object.entries(base.keys)) {
    const [s, t] = key.split('.');
    const fix = (k: (typeof list)[number]) => ({ ...k, name: up(k.name), schema: k.schema === 'dbo' ? schema : up(k.schema), table: up(k.table), columns: k.columns.map(up), refSchema: k.refSchema === 'dbo' ? schema : up(k.refSchema), refTable: up(k.refTable), refColumns: k.refColumns.map(up) });
    out.keys[`${s === 'dbo' ? schema : up(s)}.${up(t)}`] = list.map(fix);
  }
  const fn = (name: string, kind: 'function' | 'procedure', args: string, returns: string) => ({ name: up(name), kind, args, returns });
  out.functions[schema] = [fn('my_func', 'function', 'a integer, b text', 'integer'), fn('do_it', 'procedure', '', '')];
  return out;
}

const offer = (sql: string, dialect: More, keywordCase: 'auto' | 'upper' | 'lower' = 'auto'): Promise<Candidate[]> =>
  complete(cursor(sql, dialect), fakeCatalog(dialect, dataFor(dialect)), { keywordCase });
const labels = (items: Candidate[], kind?: string): string[] => items.filter((c) => !kind || c.kind === kind).map((c) => c.label);
const names = (dialect: More, ...lower: string[]): string[] => lower.map((n) => (dialect === 'oracle' ? n.toUpperCase() : n));

for (const dialect of ENGINES) {
  const schema = dialect === 'mysql' ? 'shop' : dialect === 'sqlite' ? 'main' : 'SHOP';

  test(`${dialect}: tables, views and schemas after FROM and after JOIN`, async () => {
    for (const sql of ['select * from |', 'select * from users u join |']) {
      const items = await offer(sql, dialect);
      assert.deepEqual(labels(items, 'table').sort(), names(dialect, 'Mixed Case', 'order', 'order_items', 'orders', 'products', 'users').sort(), sql);
      assert.deepEqual(labels(items, 'view'), names(dialect, 'active_users'));
      assert.deepEqual(labels(items, 'schema').sort(), [schema, names(dialect, 'sales')[0]].sort());
      assert.ok(!items.some((c) => c.kind === 'column'));
    }
  });

  test(`${dialect}: a name is written the way the engine reads it back`, async () => {
    const items = await offer('select * from |', dialect);
    const open = dialect === 'mysql' ? '`' : '"';
    const close = open;
    assert.equal(items.find((c) => c.label === names(dialect, 'Mixed Case')[0])!.insert, `${open}${names(dialect, 'Mixed Case')[0]}${close}`, 'a name with a space is quoted');
    assert.equal(items.find((c) => c.label === names(dialect, 'order')[0])!.insert, `${open}${names(dialect, 'order')[0]}${close}`, 'a reserved word is quoted');
    assert.equal(items.find((c) => c.label === names(dialect, 'users')[0])!.insert, undefined, 'a plain name is not');
    assert.equal(items.find((c) => c.label === schema)!.insert, `${schema}.`, 'a schema asks for the dot');
  });

  test(`${dialect}: columns after a qualifier, in a list of columns and in WHERE`, async () => {
    const cols = names(dialect, 'id', 'name', 'email');
    assert.deepEqual(labels(await offer('select u.| from users u', dialect)), cols);
    assert.deepEqual(labels(await offer('select * from users u where u.|', dialect)), cols);
    assert.deepEqual(labels(await offer('insert into users (|', dialect)), cols);
    assert.deepEqual(labels(await offer('select | from users u', dialect), 'column'), cols);
    assert.deepEqual(labels(await offer('update users set | = 1', dialect), 'column'), cols);
  });

  test(`${dialect}: an alias is offered as it was written, and a column that two tables share is qualified with it`, async () => {
    const select = await offer('select | from users u join orders o on o.user_id = u.id', dialect);
    const alias = select.find((c) => c.kind === 'alias' && c.label === 'u')!;
    assert.equal(alias.insert, undefined, 'u is u, not a quoted lower case name (Oracle would read "u" as another alias than U)');
    const id = names(dialect, 'id')[0];
    const shared = select.filter((c) => c.kind === 'column' && c.label.endsWith(`.${id}`));
    assert.deepEqual(shared.map((c) => c.insert).sort(), [`o.${id}`, `u.${id}`]);
    const quoted = await offer(`select | from users ${dialect === 'mysql' ? '`My Alias`' : '"My Alias"'}`, dialect);
    assert.equal(quoted.find((c) => c.kind === 'alias')!.insert, dialect === 'mysql' ? '`My Alias`' : '"My Alias"', 'a quoted alias stays quoted');
  });

  test(`${dialect}: a schema in front lists its objects (and only a schema that is there)`, async () => {
    const own = await offer(`select * from ${schema}.|`, dialect);
    assert.deepEqual(labels(own, 'table').sort(), names(dialect, 'Mixed Case', 'order', 'order_items', 'orders', 'products', 'users').sort());
    assert.deepEqual(labels(await offer('select * from nothing.|', dialect)), []);
  });

  test(`${dialect}: a join offers the tables a foreign key leads to first`, async () => {
    const items = await offer('select * from orders o join |', dialect);
    const first = items.filter((c) => c.group === 0 && c.kind === 'table').map((c) => c.label).sort();
    assert.deepEqual(first, names(dialect, 'order_items', 'users'));
    const on = await offer('select * from orders o join users u on |', dialect);
    assert.ok(on.some((c) => c.kind === 'join' && /\bo\./.test(c.insert ?? c.label) && /\bu\./.test(c.insert ?? c.label)), 'the condition of the key');
  });

  test(`${dialect}: the engine's own routines are offered and the catalog's too`, async () => {
    const items = await offer('select | from users', dialect);
    assert.ok(labels(items, 'function').includes(names(dialect, 'my_func')[0]) || labels(items, 'function').includes('my_func'), 'a function of the schema');
    assert.ok(!labels(items, 'function').includes(names(dialect, 'do_it')[0]), 'a procedure is not an operand');
  });
}

test('each engine has its own functions, and not the others', async () => {
  const fns = async (dialect: More) => new Set(labels(await offer('select | from users', dialect), 'function').concat(labels(await offer('select | from users', dialect), 'aggregate')).map((l) => l.toLowerCase()));
  const my = await fns('mysql');
  const lite = await fns('sqlite');
  const ora = await fns('oracle');
  for (const f of ['group_concat', 'ifnull', 'date_format', 'concat_ws', 'json_extract', 'now']) assert.ok(my.has(f), `mysql ${f}`);
  for (const f of ['ifnull', 'strftime', 'json_group_array', 'total', 'typeof', 'randomblob', 'iif']) assert.ok(lite.has(f), `sqlite ${f}`);
    for (const f of ['listagg', 'nvl', 'to_char', 'decode', 'add_months', 'regexp_substr', 'median']) assert.ok(ora.has(f), `oracle ${f}`);
  assert.ok(!my.has('nvl') && !my.has('listagg') && !my.has('strftime'));
  assert.ok(!lite.has('nvl') && !lite.has('date_format') && !lite.has('listagg'));
  assert.ok(!ora.has('ifnull') && !ora.has('group_concat') && !ora.has('date_format') && !ora.has('strftime'));
});

test('keywords of each engine after SELECT and after a table', async () => {
  const my = labels(await offer('select * from users |', 'mysql'), 'keyword').map((k) => k.toLowerCase());
  assert.ok(my.includes('where') && my.includes('limit') && my.includes('straight_join'), my.join(' '));
  const lite = labels(await offer('select * from users |', 'sqlite'), 'keyword').map((k) => k.toLowerCase());
  assert.ok(lite.includes('where') && lite.includes('limit') && lite.includes('indexed by'), lite.join(' '));
  const ora = labels(await offer('select * from users |', 'oracle'), 'keyword').map((k) => k.toLowerCase());
  assert.ok(ora.includes('where') && ora.includes('fetch first') && ora.includes('connect by'), ora.join(' '));
  assert.ok(!ora.includes('limit') && !ora.includes('top'));
  assert.ok(!lite.includes('fetch first') && !my.includes('fetch first'));
});

test('keywords follow the case of what was typed', async () => {
  for (const dialect of ENGINES) {
    const upper = labels(await offer('SELECT * FROM users |', dialect), 'keyword');
    assert.ok(upper.includes('WHERE'), `${dialect} ${upper.slice(0, 5).join(' ')}`);
    const lower = labels(await offer('select * from users |', dialect), 'keyword');
    assert.ok(lower.includes('where'), dialect);
  }
});

test('statements the engine reads differently are still analysed (no crash, the right source)', () => {
  const sources = (sql: string, dialect: Dialect) => cursor(sql, dialect).block;
  assert.ok(sources('select `a b`, `c``d` from `x y` `z z` where |', 'mysql'));
  assert.ok(sources("select 'it''s', 'a\\'b' from t where |", 'mysql'));
  assert.ok(sources('select # a comment\n a from t where |', 'mysql'));
  assert.ok(sources('select -- a comment\n a from t where |', 'mysql'));
  assert.ok(sources("select q'[it's]', q'{a}' from dual where |", 'oracle'));
  assert.ok(sources('select a from t where x = :bind and y = :1 and |', 'oracle'));
  assert.ok(sources('select a from t fetch first 5 rows only |', 'oracle'));
  assert.ok(sources('select a || b from t where |', 'sqlite'));
  assert.ok(sources('select [a b], "c" from t where |', 'sqlite'));
  assert.ok(sources('select a from t where x = ?1 and y = :n and |', 'sqlite'));
});

test('a MySQL # comment and a backslash escape do not hide or show names', async () => {
  const names = labels(await offer("select 'a\\'b' as x, | from users u # from nowhere", 'mysql'), 'column');
  assert.deepEqual(names, ['id', 'name', 'email']);
  const commented = await offer('select * from users u # where nothing\n where 1 = 1 and |', 'mysql');
  assert.ok(commented.some((c) => c.label === 'id'), 'the comment is not read as SQL');
  assert.deepEqual(await offer('select * from users u # where |', 'mysql'), [], 'nothing is offered inside a comment');
});

test('Oracle reads a name in capitals unless it is quoted', async () => {
  assert.deepEqual(labels(await offer('select u.| from users u', 'oracle')), ['ID', 'NAME', 'EMAIL']);
  assert.deepEqual(labels(await offer('select u.| from "USERS" u', 'oracle')), ['ID', 'NAME', 'EMAIL']);
  assert.deepEqual(labels(await offer('select u.| from "users" u', 'oracle')), [], 'a quoted lower case name is another table');
  assert.deepEqual(labels(await offer('select u.| from sHoP.uSeRs u', 'oracle')), ['ID', 'NAME', 'EMAIL']);
});

test('SQLite and MySQL keep the case they are given and still find the table', async () => {
  for (const dialect of ['sqlite', 'mysql'] as const) {
    assert.deepEqual(labels(await offer('select u.| from USERS u', dialect)), ['id', 'name', 'email'], dialect);
  }
});

// ---- hover and parameter help ----

const hover = (sqlWithBar: string, dialect: More) => {
  const offset = sqlWithBar.indexOf('|');
  const text = sqlWithBar.slice(0, offset) + sqlWithBar.slice(offset + 1);
  return hoverAt(text, offset + 1, dialect, fakeCatalog(dialect, dataFor(dialect)));
};
const signature = (sqlWithBar: string, dialect: More) => {
  const offset = sqlWithBar.indexOf('|');
  const text = sqlWithBar.slice(0, offset) + sqlWithBar.slice(offset + 1);
  return signatureAt(text, offset, dialect, fakeCatalog(dialect, dataFor(dialect)));
};

test('hovering a table, a column and an alias on the three engines', async () => {
  for (const dialect of ENGINES) {
    const schema = dialect === 'mysql' ? 'shop' : dialect === 'sqlite' ? 'main' : 'SHOP';
    const table = names(dialect, 'users')[0];
    const h = await hover(`select * from us|ers`, dialect);
    assert.equal(h?.kind, 'table', dialect);
    assert.equal(h?.title, `${schema}.${table}`);
    assert.equal(h?.lines.length, 3);
    assert.equal((await hover('select |u.id from users u', dialect))?.kind, 'table', dialect);
    assert.equal((await hover('select u.i|d from users u', dialect))?.kind, 'column', dialect);
    assert.equal(await hover('select * from nothing|here', dialect), undefined);
  }
});

test('parameter help: the functions of each engine and the ones of the catalog', async () => {
  const label = async (sql: string, dialect: More) => (await signature(sql, dialect))?.signatures[0].label;
  const starts = (text: string | undefined, name: string) => assert.ok(text?.toLowerCase().startsWith(`${name}(`), `${name}: ${text}`);
  starts(await label('select ifnull(|', 'mysql'), 'ifnull');
  starts(await label('select date_format(a, |', 'mysql'), 'date_format');
  starts(await label('select strftime(|', 'sqlite'), 'strftime');
  starts(await label('select ifnull(|', 'sqlite'), 'ifnull');
  starts(await label('select nvl(|', 'oracle'), 'nvl');
  starts(await label('select to_char(a, |', 'oracle'), 'to_char');
  assert.equal((await signature('select ifnull(a, |', 'mysql'))?.param, 1);
  assert.equal((await signature('select nvl(a, |', 'oracle'))?.param, 1);
  assert.equal(await signature('select a + |', 'oracle'), undefined);
  for (const [dialect, schema] of [['mysql', 'shop'], ['oracle', 'SHOP']] as const) {
    const help = await signature(`select ${schema}.${names(dialect, 'my_func')[0]}(1, |`, dialect);
    assert.ok(help, dialect);
    assert.match(help!.signatures[0].label, /my_func/i);
    assert.equal(help!.param, 1);
  }
});

// ---- the formatter ----

const options = (dialect: Dialect, over: Partial<FormatOptions> = {}): FormatOptions => ({ dialect, indent: '  ', keywordCase: 'preserve', width: 80, ...over });

test('the formatter keeps the quotes, comments and operators of each engine', () => {
  const my = formatSql('select `a b`,`c` from `x y` where `a b`=1 # tail\n and c<>2', options('mysql'));
  assert.ok(my.includes('`a b`') && my.includes('`x y`') && my.includes('# tail'), my);
  assert.equal(formatSql(my, options('mysql')), my, 'mysql: formatting twice changes nothing');

  const ora = formatSql("select a||b, q'[it's]' from dual where x=:bind and y=:1 fetch first 5 rows only", options('oracle'));
  assert.ok(ora.includes('a || b') || ora.includes('a||b'), ora);
  assert.ok(ora.includes("q'[it's]'") && ora.includes(':bind') && ora.includes(':1'), ora);
  assert.equal(formatSql(ora, options('oracle')), ora, 'oracle: formatting twice changes nothing');

  const lite = formatSql('select "a b",[c],`d` from t where x=?1 and y=:n and z=$p limit 5 offset 2', options('sqlite'));
  assert.ok(lite.includes('"a b"') && lite.includes('[c]') && lite.includes('`d`') && lite.includes('?1') && lite.includes(':n') && lite.includes('$p'), lite);
  assert.equal(formatSql(lite, options('sqlite')), lite, 'sqlite: formatting twice changes nothing');
});

test('the formatter puts the clauses of each engine on their own lines', () => {
  assert.equal(formatSql('select a from t where x=1 limit 5 offset 2', options('mysql')), 'select a\nfrom t\nwhere x = 1\nlimit 5\noffset 2');
  assert.equal(formatSql('select a from t where x=1 fetch first 5 rows only', options('oracle')), 'select a\nfrom t\nwhere x = 1\nfetch first 5 rows only');
  assert.equal(formatSql('select a from t order by a limit 5', options('sqlite')), 'select a\nfrom t\norder by a\nlimit 5');
});

test('analysis never throws, wherever the cursor is, on text of the three engines', () => {
  const texts: Record<More, string[]> = {
    mysql: ['select `a`, b from `t` join u using (id) where a in (select 1) # x\n group by 1 having count(*) > 1 limit 1, 2', 'insert into t (a) values (1) on duplicate key update a = values(a)', 'delimiter //\ncreate procedure p() begin select 1; end//\ndelimiter ;', 'select * from t force index (i) where a regexp "x"'],
    sqlite: ['select * from t where a glob "x*" and b is not null order by 1 limit 3 offset 1', 'insert or replace into t (a) values (?1)', 'with recursive c(n) as (select 1 union all select n+1 from c where n < 5) select * from c', 'create trigger tr after insert on t begin update t set a = 1; end'],
    oracle: ['select * from t connect by prior id = parent start with parent is null order siblings by id', "select a, q'[x]' from dual where rownum <= 5 fetch first 2 rows only", 'begin dbms_output.put_line(:x); end;', 'merge into t using s on (t.id = s.id) when matched then update set t.a = s.a when not matched then insert (a) values (s.a)'],
  };
  for (const dialect of ENGINES) {
    for (const text of texts[dialect]) {
      for (let offset = 0; offset <= text.length; offset++) assert.doesNotThrow(() => analyze(text, offset, dialect), `${dialect} ${JSON.stringify(text)} at ${offset}`);
    }
  }
});
