// The text of views, routines and triggers as the servers give it, the scripts made from it (running one changes nothing
// when the text is the same), the triggers of a schema, and DDL applied in one transaction. Against the real dev databases
// (see bench/README.md); everything skips when the containers are not running. The objects live in a schema of their own.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { definitionScript, majorVersion } from '../../src/ddl/script.ts';
import { writeLimits, type DbConnection } from '../../src/worker/engine.ts';
import { targets, type Raw } from './helpers.ts';
import { createSchema, dropSchema, type EngineName } from './schemas.ts';

const available = await targets();

if (available.length === 0) test('DDL definition tests', { skip: 'dev containers are not running' }, () => {});

const SETUP: Record<EngineName, string[]> = {
  postgres: [
    'CREATE TABLE ddldef.base (id integer PRIMARY KEY, v text)',
    'CREATE VIEW ddldef.vw WITH (security_barrier = true) AS SELECT id, v FROM ddldef.base',
    'CREATE MATERIALIZED VIEW ddldef.mv AS SELECT id FROM ddldef.base WITH NO DATA',
    'CREATE FUNCTION ddldef.add_one(n integer) RETURNS integer LANGUAGE sql AS $$ select n + 1 $$',
    'CREATE FUNCTION ddldef.add_one(n bigint) RETURNS bigint LANGUAGE sql AS $$ select n + 100 $$',
    'CREATE PROCEDURE ddldef.bump(INOUT x integer) LANGUAGE plpgsql AS $$ begin x := x + 1; end $$',
    'CREATE FUNCTION ddldef.on_change() RETURNS trigger LANGUAGE plpgsql AS $$ begin return new; end $$',
    'CREATE TRIGGER audit BEFORE INSERT OR UPDATE ON ddldef.base FOR EACH ROW EXECUTE FUNCTION ddldef.on_change()',
    'CREATE AGGREGATE ddldef.total(integer) (sfunc = int4pl, stype = integer, initcond = 0)',
  ],
  'sql server': [
    'CREATE TABLE ddldef.base (id int NOT NULL PRIMARY KEY, v nvarchar(20) NULL)',
    'CREATE VIEW ddldef.vw AS SELECT id, v FROM ddldef.base',
    'CREATE FUNCTION ddldef.add_one (@n int) RETURNS int AS BEGIN RETURN @n + 1 END',
    'CREATE PROCEDURE ddldef.bump @x int OUTPUT AS SET @x = @x + 1',
    'CREATE TRIGGER ddldef.audit ON ddldef.base AFTER INSERT, UPDATE AS BEGIN SET NOCOUNT ON; END',
    'CREATE PROCEDURE ddldef.secret WITH ENCRYPTION AS SELECT 1',
  ],
};

const squash = (text: string | null): string => (text ?? '').replace(/\s+/g, ' ').trim();

for (const target of available) {
  const dialect = target.name === 'postgres' ? 'pg' : 'mssql';
  const pg = dialect === 'pg';

  describe(`${target.name} definitions and DDL`, () => {
    let conn: DbConnection;
    let raw: Raw;
    let serverMajor = 0;

    before(async () => {
      raw = await target.raw();
      await createSchema(target.name, 'ddldef', raw);
      for (const sql of SETUP[target.name]) await raw.run(sql);
      conn = await target.open();
      serverMajor = majorVersion(conn.serverVersion);
    });
    after(async () => {
      await conn?.close();
      await dropSchema(target.name, 'ddldef', raw).catch(() => undefined);
      await raw?.close();
    });

    test('a view: its text, and the script that replaces it leaves it as it was', async () => {
      const info = await conn.definition('ddldef', 'vw', 'view');
      assert.match(squash(info.text), /SELECT/i);
      assert.match(squash(info.text), /base/);
      if (pg) assert.deepEqual(info.options, ['security_barrier=true']);
      const script = definitionScript(dialect, { kind: 'view', schema: 'ddldef', name: 'vw' }, info, 'alter', serverMajor)!;
      assert.match(script, pg ? /^CREATE OR REPLACE VIEW ddldef\.vw WITH \(security_barrier=true\) AS/ : /^ALTER VIEW/i);
      await raw.run(script);
      assert.equal(squash((await conn.definition('ddldef', 'vw', 'view')).text), squash(info.text));
    });

    test('the routines of a schema have an id each, and the definition asked for by id is that overload', async () => {
      const functions = await conn.functions('ddldef');
      const addOne = functions.filter((f) => f.name === 'add_one');
      assert.equal(addOne.length, pg ? 2 : 1);
      assert.equal(new Set(addOne.map((f) => f.id)).size, addOne.length);
      const texts = await Promise.all(addOne.map((f) => conn.definition('ddldef', f.name, 'function', f.id)));
      if (pg) {
        const bigint = texts.find((t) => /bigint/.test(t.text ?? ''))!;
        assert.match(bigint.text!, /n \+ 100/);
        assert.equal(texts.filter((t) => /n \+ 1 /.test(t.text ?? '')).length, 1);
      }
      for (const [i, f] of addOne.entries()) {
        const script = definitionScript(dialect, { kind: 'function', schema: 'ddldef', name: f.name }, texts[i], 'alter', serverMajor)!;
        await raw.run(script);
        assert.equal(squash((await conn.definition('ddldef', f.name, 'function', f.id)).text), squash(texts[i].text));
      }
    });

    test('a procedure', async () => {
      const bump = (await conn.functions('ddldef')).find((f) => f.name === 'bump')!;
      assert.equal(bump.kind, 'procedure');
      const info = await conn.definition('ddldef', 'bump', 'procedure', bump.id);
      assert.match(squash(info.text), pg ? /CREATE OR REPLACE PROCEDURE ddldef\.bump/ : /CREATE PROCEDURE/i);
      await raw.run(definitionScript(dialect, { kind: 'procedure', schema: 'ddldef', name: 'bump' }, info, 'alter', serverMajor)!);
      assert.equal(squash((await conn.definition('ddldef', 'bump', 'procedure', bump.id)).text), squash(info.text));
    });

    test('the triggers of a schema, by the table they are on, and the definition of one', async () => {
      const [trigger] = await conn.triggers('ddldef');
      assert.deepEqual([trigger.name, trigger.table, trigger.enabled], ['audit', 'base', true]);
      assert.equal(trigger.summary, pg ? 'BEFORE INSERT OR UPDATE' : 'AFTER INSERT OR UPDATE');
      assert.deepEqual((await conn.triggers('no_such_schema')), []);
      const info = await conn.definition('ddldef', trigger.name, 'trigger', trigger.id);
      assert.match(squash(info.text), /audit/);
      const script = definitionScript(dialect, { kind: 'trigger', schema: 'ddldef', name: trigger.name }, info, 'alter', serverMajor)!;
      if (pg) assert.match(script, serverMajor >= 14 ? /^CREATE OR REPLACE TRIGGER audit/ : /^-- Before PostgreSQL 14/);
      await raw.run(script);
      assert.equal(squash((await conn.definition('ddldef', trigger.name, 'trigger', trigger.id)).text), squash(info.text));
    });

    if (pg) {
      test('a materialized view says whether it holds data, and its script creates it again', async () => {
        const info = await conn.definition('ddldef', 'mv', 'matview');
        assert.equal(info.populated, false);
        const script = definitionScript('pg', { kind: 'matview', schema: 'ddldef', name: 'mv' }, info, 'create')!;
        assert.match(script, /^CREATE MATERIALIZED VIEW ddldef\.mv AS[\s\S]*WITH NO DATA;\n$/);
        await raw.run('DROP MATERIALIZED VIEW ddldef.mv');
        await raw.run(script);
        assert.equal((await conn.definition('ddldef', 'mv', 'matview')).populated, false);
      });

      test('an aggregate has no text to show', async () => {
        const info = await conn.definition('ddldef', 'total', 'aggregate');
        assert.equal(info.text, null);
        assert.match(info.note ?? '', /Aggregates/);
      });
    } else {
      test('an encrypted module has no text to show, and says why', async () => {
        const secret = (await conn.functions('ddldef')).find((f) => f.name === 'secret')!;
        const info = await conn.definition('ddldef', 'secret', 'procedure', secret.id);
        assert.equal(info.text, null);
        assert.match(info.note ?? '', /encrypted/);
      });
    }

    test('what is not there is an error', async () => {
      await assert.rejects(conn.definition('ddldef', 'no_such_view', 'view'));
      await assert.rejects(conn.definition('ddldef', 'no_such_fn', 'function', undefined));
    });

    test('DDL is applied in one transaction: all of it, or none of it', async () => {
      const first = await conn.applyDdl(['CREATE TABLE ddldef.t1 (a int)', 'CREATE TABLE ddldef.t2 (a int)']);
      assert.deepEqual(first, { ok: true });
      assert.deepEqual(await raw.rows(pg ? "SELECT count(*) FROM pg_tables WHERE schemaname = 'ddldef' AND tablename IN ('t1', 't2')" : "SELECT COUNT(*) FROM sys.tables WHERE schema_id = SCHEMA_ID('ddldef') AND name IN ('t1', 't2')"), [['2']]);

      const failed = await conn.applyDdl(['CREATE TABLE ddldef.t3 (a int)', 'ALTER TABLE ddldef.t3 ADD b int', 'CREATE TABLE ddldef.t1 (a int)', 'CREATE TABLE ddldef.t4 (a int)']);
      assert.equal(failed.ok, false);
      if (!failed.ok) {
        assert.equal(failed.at, 2, 'the statement that failed');
        assert.match(failed.message, /t1/);
      }
      assert.deepEqual(await raw.rows(pg ? "SELECT count(*) FROM pg_tables WHERE schemaname = 'ddldef' AND tablename IN ('t3', 't4')" : "SELECT COUNT(*) FROM sys.tables WHERE schema_id = SCHEMA_ID('ddldef') AND name IN ('t3', 't4')"), [['0']], 'nothing of the failed batch is left');
    });

    test('a statement that waits for a lock gives up instead of waiting for ever', async () => {
      await raw.run('CREATE TABLE ddldef.locked (a int)');
      const holder = await target.raw();
      const saved = writeLimits.lockTimeoutSeconds;
      writeLimits.lockTimeoutSeconds = 1;
      try {
        await holder.run(pg ? 'BEGIN' : 'BEGIN TRANSACTION');
        await holder.run('INSERT INTO ddldef.locked VALUES (1)');
        const started = Date.now();
        const result = await conn.applyDdl(['ALTER TABLE ddldef.locked ADD b int']);
        assert.equal(result.ok, false);
        assert.ok(Date.now() - started < 15_000);
      } finally {
        writeLimits.lockTimeoutSeconds = saved;
        await holder.run(pg ? 'ROLLBACK' : 'ROLLBACK TRANSACTION').catch(() => undefined);
        await holder.close();
      }
    });
  });
}
