import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MetadataStore, type CacheRef, type CatalogLoader } from '../src/core/metadataStore.ts';
import type { ColumnInfo, ObjectInfo, SchemaInfo } from '../src/worker/protocol.ts';

interface Harness {
  store: MetadataStore;
  calls: string[];
  refreshed: CacheRef[];
  clock: { now: number };
  data: { schemas: SchemaInfo[]; objects: ObjectInfo[]; columns: ColumnInfo[] };
  fail: { next: boolean };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function harness(ttlMs = 1000): Harness {
  const calls: string[] = [];
  const refreshed: CacheRef[] = [];
  const clock = { now: 0 };
  const fail = { next: false };
  const data = {
    schemas: [{ name: 'public' }] as SchemaInfo[],
    objects: [{ name: 't', kind: 'table', estimatedRows: 1 }] as ObjectInfo[],
    columns: [{ name: 'id', type: 'int', nullable: false, isKey: true }] as ColumnInfo[],
  };
  const answer = async <T>(label: string, value: T): Promise<T> => {
    calls.push(label);
    await Promise.resolve();
    if (fail.next) {
      fail.next = false;
      throw new Error('boom');
    }
    return structuredClone(value);
  };
  const loader: CatalogLoader = {
    schemas: (conn) => answer(`schemas ${conn}`, data.schemas),
    objects: (conn, schema) => answer(`objects ${conn} ${schema}`, data.objects),
    columns: (conn, schema, object) => answer(`columns ${conn} ${schema} ${object}`, data.columns),
    context: (conn) => answer(`context ${conn}`, { database: 'db', searchPath: ['public'] }),
    functions: (conn, schema) => answer(`functions ${conn} ${schema}`, []),
    triggers: (conn, schema) => answer(`triggers ${conn} ${schema}`, []),
    foreignKeys: (conn, schema, object) => answer(`fks ${conn} ${schema} ${object}`, []),
  };
  const store = new MetadataStore(loader, { ttlMs, now: () => clock.now, onRefreshed: (ref) => refreshed.push(ref) });
  return { store, calls, refreshed, clock, data, fail };
}

test('serves repeated lookups from memory while fresh', async () => {
  const h = harness();
  await h.store.schemas('a');
  h.clock.now = 999;
  await h.store.schemas('a');
  assert.deepEqual(h.calls, ['schemas a']);
});

test('concurrent lookups share one load', async () => {
  const h = harness();
  const [x, y] = await Promise.all([h.store.objects('a', 's'), h.store.objects('a', 's')]);
  assert.deepEqual(x, y);
  assert.equal(h.calls.length, 1);
});

test('keeps connections and schemas apart', async () => {
  const h = harness();
  await h.store.objects('a', 's1');
  await h.store.objects('a', 's2');
  await h.store.objects('b', 's1');
  assert.equal(h.calls.length, 3);
});

test('stale data is served immediately and refreshed in the background', async () => {
  const h = harness();
  await h.store.objects('a', 's');
  h.clock.now = 5000;
  h.data.objects = [{ name: 't', kind: 'table', estimatedRows: 1 }, { name: 'u', kind: 'view', estimatedRows: null }];
  const served = await h.store.objects('a', 's');
  assert.equal(served.length, 1, 'old data comes back first');
  await flush();
  assert.deepEqual(h.refreshed, [{ conn: 'a', schema: 's' }]);
  assert.equal((await h.store.objects('a', 's')).length, 2);
});

test('a background refresh that finds nothing new stays quiet', async () => {
  const h = harness();
  await h.store.columns('a', 's', 't');
  h.clock.now = 5000;
  await h.store.columns('a', 's', 't');
  await flush();
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.refreshed, []);
});

test('a refresh that finds nothing new keeps the very same list, so what is worked out from it stays valid', async () => {
  const h = harness();
  const first = await h.store.objects('c', 's');
  h.clock.now = 2000;
  assert.equal(await h.store.objects('c', 's'), first, 'stale: served from memory');
  await flush();
  h.clock.now = 2100;
  assert.equal(await h.store.objects('c', 's'), first, 'the refreshed copy is the cached one');
  h.data.objects = [...h.data.objects, { name: 'u', kind: 'table', estimatedRows: 2 }];
  h.clock.now = 4000;
  await h.store.objects('c', 's');
  await flush();
  const changed = await h.store.objects('c', 's');
  assert.notEqual(changed, first, 'a change is a new list');
  assert.equal(changed.length, 2);
});

test('the per-table entries are capped, the lists of the tree are not', async () => {
  const h = harness();
  await h.store.objects('c', 's');
  for (let i = 0; i < 4100; i++) await h.store.columns('c', 's', `t${i}`);
  h.calls.length = 0;
  await h.store.objects('c', 's');
  assert.deepEqual(h.calls, [], 'the list of objects is still there');
  await h.store.columns('c', 's', 't0');
  assert.equal(h.calls.length, 1, 'the oldest columns were dropped and are read again');
  await h.store.columns('c', 's', 't4099');
  assert.equal(h.calls.length, 1, 'the newest are kept');
});

test('ttl 0 always reads fresh data and never reports refreshes', async () => {
  const h = harness(0);
  await h.store.schemas('a');
  await h.store.schemas('a');
  await flush();
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.refreshed, []);
});

test('a failed first load rejects and is not cached', async () => {
  const h = harness();
  h.fail.next = true;
  await assert.rejects(h.store.schemas('a'), /boom/);
  assert.equal((await h.store.schemas('a')).length, 1);
  assert.equal(h.calls.length, 2);
});

test('a failed background refresh keeps serving the stale value', async () => {
  const h = harness();
  await h.store.schemas('a');
  h.clock.now = 5000;
  h.fail.next = true;
  assert.equal((await h.store.schemas('a')).length, 1);
  await flush();
  assert.deepEqual(h.refreshed, []);
  h.clock.now = 5001;
  assert.equal((await h.store.schemas('a')).length, 1);
});

test('invalidate narrows from connection to schema to object', async () => {
  const h = harness();
  const fill = async () => {
    await h.store.schemas('a');
    await h.store.objects('a', 's1');
    await h.store.objects('a', 's2');
    await h.store.columns('a', 's1', 't1');
    await h.store.columns('a', 's1', 't2');
    await h.store.columns('a', 's2', 't1');
    await h.store.schemas('b');
    h.calls.length = 0;
  };
  const reloaded = async () => {
    await h.store.schemas('a');
    await h.store.objects('a', 's1');
    await h.store.objects('a', 's2');
    await h.store.columns('a', 's1', 't1');
    await h.store.columns('a', 's1', 't2');
    await h.store.columns('a', 's2', 't1');
    await h.store.schemas('b');
    return [...h.calls];
  };

  await fill();
  h.store.invalidate('a', 's1', 't1');
  assert.deepEqual(await reloaded(), ['columns a s1 t1']);

  await fill();
  h.store.invalidate('a', 's1');
  assert.deepEqual((await reloaded()).sort(), ['columns a s1 t1', 'columns a s1 t2', 'objects a s1']);

  await fill();
  h.store.invalidate('a');
  assert.deepEqual((await reloaded()).sort(), ['columns a s1 t1', 'columns a s1 t2', 'columns a s2 t1', 'objects a s1', 'objects a s2', 'schemas a']);
});
