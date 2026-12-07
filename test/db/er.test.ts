// The ER diagram's data on the real servers: the foreign keys and columns the catalog gives become the model the page draws, in each engine's own way
// of naming things. Skipped for the engines whose container is not up.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layout } from '../../src/er/layout.ts';
import { loadErModel, tablesOf, type ErSource } from '../../src/er/load.ts';
import { tableId, toMermaid } from '../../src/er/model.ts';
import type { DbConnection } from '../../src/worker/engine.ts';
import { extraTargets, targets, type Target } from './helpers.ts';

const P = 'dbx_er';
const LETTERS = ['a', 'b', 'c', 'd', 'e', 'z'];
const NAMES = LETTERS.map((n) => `${P}_${n}`);

const DDL = (rel: (n: string) => string): string[] => [
  `create table ${rel('a')} (id integer primary key, name varchar(20))`,
  `create table ${rel('b')} (id integer primary key, a_id integer not null, constraint ${P}_b_a foreign key (a_id) references ${rel('a')} (id))`,
  `create table ${rel('c')} (id integer primary key, b_id integer not null, a_id integer null, constraint ${P}_c_b foreign key (b_id) references ${rel('b')} (id), constraint ${P}_c_a foreign key (a_id) references ${rel('a')} (id))`,
  `create table ${rel('d')} (id integer primary key, boss_id integer null, constraint ${P}_d_self foreign key (boss_id) references ${rel('d')} (id))`,
  `create table ${rel('e')} (a_id integer primary key, constraint ${P}_e_a foreign key (a_id) references ${rel('a')} (id))`,
  `create table ${rel('z')} (id integer primary key)`,
];

const sourceOver = (conn: DbConnection): ErSource => ({
  objects: (_c, schema) => conn.objects(schema),
  columns: (_c, schema, object) => conn.columns(schema, object),
  foreignKeys: (_c, schema, object) => conn.foreignKeys(schema, object),
});

async function every(): Promise<Target[]> {
  return [...(await targets()), ...(await extraTargets())].filter((t) => t.engine !== 'oracle');
}

for (const name of ['postgres', 'sql server', 'mysql', 'sqlite']) {
  test(`${name}: the schema becomes tables with keys, relations that say what they allow, and a picture without overlaps`, async (t) => {
    const target = (await every()).find((x) => x.name === name);
    if (!target) return t.skip(`${name} is not available`);
    const conn = await target.open();
    const raw = await target.raw();
    const rel = (n: string): string => (target.schema === 'main' ? `${P}_${n}` : `${target.schema}.${P}_${n}`);
    for (const n of [...LETTERS].reverse()) await raw.run(`drop table if exists ${rel(n)}`).catch(() => undefined);
    try {
      for (const sql of DDL(rel)) await raw.run(sql);
      const src = sourceOver(conn);
      const { model, total } = await loadErModel(src, target.engine, 'c', target.schema, { only: NAMES });
      assert.ok(total >= 6);
      assert.deepEqual(model.tables.filter((x) => !x.external).map((x) => x.name).sort(), NAMES.slice().sort());
      const id = (n: string): string => tableId(target.schema, `${P}_${n}`);
      assert.equal(model.relations.length, 5, JSON.stringify(model.relations.map((r) => r.name)));
      const find = (from: string, to: string) => model.relations.find((r) => r.from === id(from) && r.to === id(to));
      const ba = find('b', 'a')!;
      assert.deepEqual([ba.fromColumns, ba.toColumns, ba.optional, ba.one], [['a_id'], ['id'], false, false], 'b.a_id is required: every b has an a');
      assert.equal(find('c', 'a')!.optional, true, 'c.a_id accepts NULL');
      assert.equal(find('d', 'd')!.optional, true);
      assert.equal(find('e', 'a')!.one, true, 'the key is the primary key: one to one');
      const c = model.tables.find((x) => x.id === id('c'))!;
      assert.deepEqual(c.columns.map((x) => [x.name, x.pk, x.fk]), [['id', true, false], ['b_id', false, true], ['a_id', false, true]]);

      // one table and its neighbours
      const around = await loadErModel(src, target.engine, 'c', target.schema, { focus: `${P}_b`, depth: 1 });
      assert.deepEqual(around.model.tables.map((x) => x.name).sort(), [`${P}_a`, `${P}_b`, `${P}_c`], 'what b points to and what points to b');
      assert.ok(around.model.omitted >= 3);
      assert.deepEqual(around.model.relations.map((r) => r.name.replace(/^fk_/, '')).length, 3, 'b→a, c→b, and c→a (both ends are in the picture)');
      const two = await loadErModel(src, target.engine, 'c', target.schema, { focus: `${P}_b`, depth: 2 });
      assert.ok(two.model.tables.some((x) => x.name === `${P}_e`), 'two steps reach e (it points to a)');
      assert.ok(!two.model.tables.some((x) => x.name === `${P}_z`), 'z is tied to nothing');

      // the picture
      const l = layout(model, { columns: 'all' });
      assert.equal(l.edges.length, 5);
      for (let i = 0; i < l.boxes.length; i++) for (let j = i + 1; j < l.boxes.length; j++) {
        const a = l.boxes[i];
        const b = l.boxes[j];
        assert.ok(!(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h), `${a.label} overlaps ${b.label}`);
      }
      assert.match(toMermaid(model), /erDiagram[\s\S]*dbx_er_a \|\|--o\{ dbx_er_b/);

      // a limit keeps the tables with most relations
      const limited = await loadErModel(src, target.engine, 'c', target.schema, { limit: 3, only: undefined });
      assert.ok(limited.model.tables.filter((x) => !x.external).length <= 3 || total <= 3);
      const listed = await tablesOf(src, 'c', target.schema);
      assert.ok(NAMES.every((n) => listed.some((x) => x.name === n)));
    } finally {
      for (const n of [...LETTERS].reverse()) await raw.run(`drop table if exists ${rel(n)}`).catch(() => undefined);
      await raw.close();
      await conn.close();
    }
  });
}

test('postgres: a key that points to another schema draws that table as an outside table', async (t) => {
  const target = (await every()).find((x) => x.name === 'postgres');
  if (!target) return t.skip('postgres is not available');
  const conn = await target.open();
  const raw = await target.raw();
  await raw.run('drop schema if exists dbx_er_other cascade');
  await raw.run(`drop table if exists ${target.schema}.${P}_x`);
  try {
    await raw.run('create schema dbx_er_other');
    await raw.run('create table dbx_er_other.people (id integer primary key)');
    await raw.run(`create table ${target.schema}.${P}_x (id integer primary key, person_id integer references dbx_er_other.people (id))`);
    const { model } = await loadErModel(sourceOver(conn), 'pg', 'c', target.schema, { only: [`${P}_x`] });
    const outside = model.tables.find((x) => x.external)!;
    assert.deepEqual([outside.schema, outside.name, outside.columns.map((c) => c.name)], ['dbx_er_other', 'people', ['id']]);
    assert.equal(model.relations.length, 1);
    assert.deepEqual(model.schemas, [target.schema]);
  } finally {
    await raw.run(`drop table if exists ${target.schema}.${P}_x`);
    await raw.run('drop schema if exists dbx_er_other cascade');
    await raw.close();
    await conn.close();
  }
});

test('reading a big schema is quick: the dev database has the tables of the other suites', async (t) => {
  const target = (await every()).find((x) => x.name === 'postgres');
  if (!target) return t.skip('postgres is not available');
  const conn = await target.open();
  try {
    const started = performance.now();
    const { model, total } = await loadErModel(sourceOver(conn), 'pg', 'c', target.schema, {});
    assert.ok(model.tables.length >= 1 && total >= model.tables.filter((x) => !x.external).length);
    assert.ok(performance.now() - started < 10_000);
    layout(model, { columns: 'keys' });
  } finally {
    await conn.close();
  }
});
