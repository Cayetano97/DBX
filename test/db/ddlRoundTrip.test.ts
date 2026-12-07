// A table scripted from its definition and created again has the same definition: what the catalog reads and what the
// scripts write say the same things. Against the real dev databases (see bench/README.md); everything skips when the
// containers are not running. The tables live in schemas of their own, built and removed here.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { cloneTable, type TableDef } from '../../src/ddl/model.ts';
import { createTableList, createTableScript } from '../../src/ddl/script.ts';
import type { DbConnection } from '../../src/worker/engine.ts';
import { targets, type Raw } from './helpers.ts';
import { createSchema, dropSchema, RICH, RICH_TABLES } from './schemas.ts';

const available = await targets();

if (available.length === 0) test('DDL round trip tests', { skip: 'dev containers are not running' }, () => {});

/** The definition with what is allowed to differ between two creations of the same table taken out: the schema, and names the server makes up. */
function normalize(def: TableDef): unknown {
  const copy = cloneTable(def);
  copy.schema = '*';
  for (const named of [copy.primaryKey, ...copy.uniques, ...copy.checks, ...copy.foreignKeys]) if (named?.systemNamed) named.name = '(made up)';
  for (const column of copy.columns) if (column.defaultSystemNamed) column.defaultName = '(made up)';
  // the sequence of a serial column is named after its schema
  return JSON.parse(JSON.stringify(copy).replaceAll('ddlrt2', 'ddlrt').replace(/nextval\('[^']*?\.([^'.]+)'::regclass\)/g, "nextval('*.$1'::regclass)")) as unknown;
}

for (const target of available) {
  const dialect = target.name === 'postgres' ? 'pg' : 'mssql';

  describe(`${target.name} scripts and the catalog`, () => {
    let conn: DbConnection;
    let raw: Raw;

    before(async () => {
      raw = await target.raw();
      await createSchema(target.name, 'ddlrt', raw);
      for (const sql of RICH[target.name]('ddlrt')) await raw.run(sql);
      await createSchema(target.name, 'ddlrt2', raw);
      conn = await target.open();
    });
    after(async () => {
      await conn?.close();
      for (const schema of ['ddlrt2', 'ddlrt']) await dropSchema(target.name, schema, raw).catch(() => undefined);
      await raw?.close();
    });

    for (const name of RICH_TABLES[target.name]) {
      test(`${name}: creating it from its script gives the same definition`, async () => {
        const def = await conn.tableDefinition('ddlrt', name);
        const copy = cloneTable(def);
        copy.schema = 'ddlrt2';
        for (const statement of createTableList(copy, dialect)) await raw.run(statement);
        const again = await conn.tableDefinition('ddlrt2', name);
        assert.deepEqual(normalize(again), normalize(def), createTableScript(copy, dialect));
      });
    }

    test('the definition says what the catalog holds', async () => {
      const rich = await conn.tableDefinition('ddlrt', 'rich');
      const column = (name: string) => rich.columns.find((c) => c.name === name)!;
      assert.equal(rich.comment, "it's a table");
      assert.equal(column('name').comment, 'the name');
      assert.deepEqual(rich.indexes.map((i) => i.name).sort(), target.name === 'postgres' ? ['rich_expr_idx', 'rich_inc_idx', 'rich_name_idx', 'rich_partial_idx'] : ['rich_cl_idx', 'rich_name_idx', 'rich_seen_idx']);
      if (target.name === 'postgres') {
        assert.deepEqual(column('id').identity, { mode: 'by default', start: '10', increment: '5' });
        assert.deepEqual([column('serial_col').serial, column('big').serial, column('small').serial], [true, true, true]);
        assert.equal(column('total').generated?.expr, 'qty * 2');
        assert.equal(column('collated').collation, 'pg_catalog."C"');
        assert.equal(rich.indexes.find((i) => i.name === 'rich_expr_idx')?.raw?.startsWith('CREATE INDEX rich_expr_idx'), true, 'an expression index is kept as the server writes it');
        assert.deepEqual(rich.indexes.find((i) => i.name === 'rich_name_idx')?.columns, [{ name: 'name', desc: true }, { name: 'qty' }]);
        assert.deepEqual(rich.indexes.find((i) => i.name === 'rich_inc_idx')?.include, ['qty']);
        assert.equal(rich.indexes.find((i) => i.name === 'rich_partial_idx')?.where, '(qty > 10)');
        assert.deepEqual(rich.others.map((o) => o.definition), ['EXCLUDE USING btree (qty WITH =)']);
        assert.deepEqual(rich.checks.map((c) => [c.name, c.expr, c.unchecked ?? false]).sort(), [['rich_price_check', 'price >= (0)::numeric', true], ['rich_qty_check', 'qty > 0', false]]);
        const fk = rich.foreignKeys.find((k) => k.name === 'rich_fk')!;
        assert.deepEqual([fk.onDelete, fk.onUpdate, fk.deferrable, fk.refSchema, fk.refTable], ['cascade', 'set null', 'deferred', 'ddlrt', 'parent']);
        assert.equal(rich.foreignKeys.find((k) => k.name === 'rich_fk_unchecked')?.unchecked, true);
        assert.equal((await conn.tableDefinition('ddlrt', 'fast')).unlogged, true);
        assert.equal((await conn.tableDefinition('ddlrt', 'part')).partitionBy, 'RANGE (day)');
      } else {
        assert.deepEqual(column('id').identity, { mode: 'by default', start: '10', increment: '5' });
        assert.deepEqual([column('total').generated?.stored, column('virt').generated?.stored], [true, false]);
        assert.equal(column('rv').type, 'rowversion');
        assert.equal(column('collated').collation, 'Latin1_General_BIN');
        assert.equal(column('name').defaultName, 'DF_rich_name');
        assert.equal(column('price').defaultSystemNamed, true);
        assert.equal(rich.primaryKey?.clustered, undefined, 'the key was made nonclustered');
        assert.equal(rich.indexes.find((i) => i.name === 'rich_cl_idx')?.clustered, true);
        const filtered = rich.indexes.find((i) => i.name === 'rich_name_idx')!;
        assert.deepEqual([filtered.columns, filtered.include, filtered.where], [[{ name: 'name', desc: true }, { name: 'qty' }], ['price'], '[qty]>(10)']);
        assert.deepEqual(rich.checks.map((c) => [c.expr, c.unchecked ?? false]).sort(), [['[price]>=(0)', true], ['[qty]>(0)', false]]);
        const fk = rich.foreignKeys.find((k) => k.name === 'FK_rich_parent')!;
        assert.deepEqual([fk.onDelete, fk.onUpdate, fk.refSchema, fk.refTable], ['cascade', 'set null', 'ddlrt', 'parent']);
        assert.equal(rich.foreignKeys.find((k) => k.name === 'FK_rich_unchecked')?.unchecked, true);
      }
    });

    test('asking for a table that is not there is an error, not an empty table', async () => {
      await assert.rejects(conn.tableDefinition('ddlrt', 'nothing_here'));
    });
  });
}

// The tables the viewer tests are built on have awkward names and every type there is: what is scripted from them is made again as it was.
for (const target of available) {
  const dialect = target.name === 'postgres' ? 'pg' : 'mssql';
  describe(`${target.name} scripts of the edge-case tables`, () => {
    let conn: DbConnection;
    let raw: Raw;

    before(async () => {
      raw = await target.raw();
      await createSchema(target.name, 'ddlrt2', raw);
      conn = await target.open();
    });
    after(async () => {
      await conn?.close();
      await dropSchema(target.name, 'ddlrt2', raw).catch(() => undefined);
      await raw?.close();
    });

    test('every table of the edge schema is created again from its script, with the same definition', async () => {
      const tables = (await conn.objects('edge')).filter((o) => o.kind === 'table').map((o) => o.name);
      assert.ok(tables.length >= 10, tables.join());
      for (const name of tables) {
        const def = await conn.tableDefinition('edge', name);
        const copy = cloneTable(def);
        copy.schema = 'ddlrt2';
        for (const statement of createTableList(copy, dialect)) await raw.run(statement);
        const again = await conn.tableDefinition('ddlrt2', name);
        assert.deepEqual(normalize(again), normalize(def), `${name}\n${createTableScript(copy, dialect)}`);
      }
    });
  });
}
