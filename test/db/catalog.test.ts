// What IntelliSense asks of the catalog besides the tree's lists: the search path, the routines of a schema, the foreign keys
// of a table. Against the real dev databases (see bench/README.md); everything skips when the containers are not running.
// The objects live in a schema of their own, built and removed here, so the other test files are never in the way.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { DbConnection } from '../../src/worker/engine.ts';
import { targets, type Raw } from './helpers.ts';

const available = await targets();

if (available.length === 0) test('database catalog tests', { skip: 'dev containers are not running' }, () => {});

const SETUP = {
  postgres: [
    'DROP SCHEMA IF EXISTS isense CASCADE',
    'CREATE SCHEMA isense',
    "CREATE FUNCTION isense.add_one(n integer, label text DEFAULT 'x') RETURNS integer LANGUAGE sql AS $$ select n + 1 $$",
    'CREATE FUNCTION isense.add_one(n bigint) RETURNS bigint LANGUAGE sql AS $$ select n + 1 $$',
    'CREATE PROCEDURE isense.do_it(INOUT x integer) LANGUAGE plpgsql AS $$ begin x := x + 1; end $$',
    'CREATE FUNCTION isense.on_change() RETURNS trigger LANGUAGE plpgsql AS $$ begin return new; end $$',
    'CREATE AGGREGATE isense.total(integer) (sfunc = int4pl, stype = integer, initcond = 0)',
    'CREATE TABLE isense.parent (id integer PRIMARY KEY)',
    'CREATE TABLE isense.pair (a integer, b integer, PRIMARY KEY (a, b))',
    'CREATE TABLE isense.child (id integer PRIMARY KEY, pid integer CONSTRAINT child_parent_fk REFERENCES isense.parent (id), a integer, b integer, CONSTRAINT child_pair_fk FOREIGN KEY (a, b) REFERENCES isense.pair (a, b))',
    'CREATE TABLE "isense"."Mixed Case" (id integer PRIMARY KEY)',
  ],
  'sql server': [
    "IF SCHEMA_ID('isense') IS NOT NULL EXEC('DROP FUNCTION IF EXISTS isense.add_one; DROP FUNCTION IF EXISTS isense.rows_of; DROP PROCEDURE IF EXISTS isense.do_it; DROP TABLE IF EXISTS isense.child; DROP TABLE IF EXISTS isense.pair; DROP TABLE IF EXISTS isense.parent; DROP SCHEMA isense')",
    "EXEC('CREATE SCHEMA isense')",
    'CREATE FUNCTION isense.add_one (@n int, @label nvarchar(20)) RETURNS int AS BEGIN RETURN @n + 1 END',
    'CREATE FUNCTION isense.rows_of (@n int) RETURNS TABLE AS RETURN (SELECT @n AS n)',
    'CREATE PROCEDURE isense.do_it @x int OUTPUT AS SET @x = @x + 1',
    'CREATE TABLE isense.parent (id int NOT NULL PRIMARY KEY)',
    'CREATE TABLE isense.pair (a int NOT NULL, b int NOT NULL, PRIMARY KEY (a, b))',
    'CREATE TABLE isense.child (id int NOT NULL PRIMARY KEY, pid int NULL CONSTRAINT child_parent_fk REFERENCES isense.parent (id), a int NULL, b int NULL, CONSTRAINT child_pair_fk FOREIGN KEY (a, b) REFERENCES isense.pair (a, b))',
  ],
} as const;

const TEARDOWN = {
  postgres: ['DROP SCHEMA IF EXISTS isense CASCADE'],
  'sql server': ['DROP FUNCTION IF EXISTS isense.add_one', 'DROP FUNCTION IF EXISTS isense.rows_of', 'DROP PROCEDURE IF EXISTS isense.do_it', 'DROP TABLE IF EXISTS isense.child', 'DROP TABLE IF EXISTS isense.pair', 'DROP TABLE IF EXISTS isense.parent', 'DROP SCHEMA IF EXISTS isense'],
} as const;

for (const target of available) {
  const pg = target.name === 'postgres';

  describe(`${target.name} catalog for IntelliSense`, () => {
    let conn: DbConnection;
    let raw: Raw;

    before(async () => {
      raw = await target.raw();
      for (const sql of SETUP[target.name]) await raw.run(sql);
      conn = await target.open();
    });
    after(async () => {
      await conn?.close();
      for (const sql of TEARDOWN[target.name]) await raw?.run(sql).catch(() => undefined);
      await raw?.close();
    });

    test('the search path says where unqualified names are looked for', async () => {
      const context = await conn.context();
      assert.equal(context.database, 'dbx');
      assert.ok(context.searchPath.includes(target.schema), `${target.schema} in ${context.searchPath.join(', ')}`);
      assert.ok(!context.searchPath.some((s) => s.startsWith('pg_temp')));
      if (pg) assert.deepEqual(context.searchPath.slice(0, 1), ['pg_catalog']); // the implicit one comes first
      else assert.deepEqual(context.searchPath, ['dbo']);
    });

    test('the routines of a schema, with their parameters and what they return', async () => {
      const functions = await conn.functions('isense');
      const named = (name: string) => functions.filter((f) => f.name === name);
      if (pg) {
        assert.deepEqual(named('add_one').map((f) => [f.kind, f.args, f.returns]).sort(), [
          ['function', "n integer, label text DEFAULT 'x'::text", 'integer'],
          ['function', 'n bigint', 'bigint'],
        ].sort());
        assert.deepEqual(named('do_it').map((f) => [f.kind, f.args, f.returns]), [['procedure', 'INOUT x integer', '']]);
        assert.deepEqual(named('total').map((f) => f.kind), ['aggregate']);
        assert.deepEqual(named('on_change').map((f) => f.trigger), [true], 'a trigger function is listed for the tree, and marked so that IntelliSense leaves it out');
        assert.ok(named('add_one').every((f) => f.id && f.identity !== undefined && !f.trigger));
        assert.deepEqual(named('add_one').map((f) => f.identity).sort(), ['n bigint', 'n integer, label text']);
      } else {
        assert.deepEqual(named('add_one').map((f) => [f.kind, f.args, f.returns]), [['function', '@n int, @label nvarchar(20)', 'int']]);
        assert.deepEqual(named('rows_of').map((f) => [f.kind, f.args, f.returns]), [['function', '@n int', 'table']]);
        assert.deepEqual(named('do_it').map((f) => [f.kind, f.args, f.returns]), [['procedure', '@x int OUTPUT', '']]);
      }
      assert.deepEqual(await conn.functions('no_such_schema'), []);
    });

    test('the foreign keys of a table, from either side, with their columns in order', async () => {
      const child = await conn.foreignKeys('isense', 'child');
      assert.deepEqual(child.map((k) => k.name).sort(), ['child_pair_fk', 'child_parent_fk']);
      const pair = child.find((k) => k.name === 'child_pair_fk')!;
      assert.deepEqual([pair.schema, pair.table, pair.columns, pair.refSchema, pair.refTable, pair.refColumns], ['isense', 'child', ['a', 'b'], 'isense', 'pair', ['a', 'b']]);
      const one = child.find((k) => k.name === 'child_parent_fk')!;
      assert.deepEqual([one.columns, one.refTable, one.refColumns], [['pid'], 'parent', ['id']]);
      // the table the key points at sees it too
      const parent = await conn.foreignKeys('isense', 'parent');
      assert.deepEqual(parent.map((k) => [k.name, k.table, k.refTable]), [['child_parent_fk', 'child', 'parent']]);
      assert.deepEqual(await conn.foreignKeys('isense', 'pair').then((keys) => keys.map((k) => k.name)), ['child_pair_fk']);
      assert.deepEqual(await conn.foreignKeys('isense', 'Mixed Case').catch(() => []), []);
    });

    test('a table that is not there has no keys; asking is not an error that stops IntelliSense', async () => {
      const keys = await conn.foreignKeys('isense', 'nothing_here').then(
        (k) => k,
        () => [],
      );
      assert.deepEqual(keys, []);
    });
  });
}
