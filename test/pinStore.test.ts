import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PinStore, type Memento, type Pin } from '../src/core/pinStore.ts';

function memory(initial?: unknown): Memento & { data: Map<string, unknown>; writes: number } {
  const data = new Map<string, unknown>(initial === undefined ? [] : [['dbx.pins', initial]]);
  return {
    data,
    writes: 0,
    get: <T>(key: string) => data.get(key) as T | undefined,
    update(key: string, value: unknown) {
      this.writes++;
      data.set(key, value);
      return Promise.resolve();
    },
  } as Memento & { data: Map<string, unknown>; writes: number };
}

const pin = (name: string, schema = 'public', conn = 'c1', database = 'app'): Pin => ({ conn, database, schema, name });

test('pins keep the order they were made in and are not added twice', async () => {
  const store = new PinStore(memory());
  assert.equal(await store.add([pin('b'), pin('a'), pin('b')]), 2);
  assert.equal(await store.add([pin('a'), pin('c')]), 1);
  assert.deepEqual(store.list('c1', 'app').map((p) => p.name), ['b', 'a', 'c']);
  assert.equal(store.has(pin('a')), true);
  assert.equal(store.has(pin('a', 'other')), false, 'the schema is part of the name');
});

test('the same table in another connection or database is another pin', async () => {
  const store = new PinStore(memory());
  await store.add([pin('t'), pin('t', 'public', 'c2'), pin('t', 'public', 'c1', 'other')]);
  assert.equal(store.list('c1', 'app').length, 1);
  assert.equal(store.list('c2', 'app').length, 1);
  assert.equal(store.list('c1', 'other').length, 1);
  assert.deepEqual(store.list('c1', 'nope'), []);
});

test('removing and clearing', async () => {
  const store = new PinStore(memory());
  await store.add([pin('a'), pin('b'), pin('c', 'public', 'c2'), pin('d', 'public', 'c1', 'other')]);
  await store.remove([pin('a'), pin('zzz')]);
  assert.deepEqual(store.list('c1', 'app').map((p) => p.name), ['b']);
  await store.clear('c1', 'app');
  assert.deepEqual(store.list('c1', 'app'), []);
  assert.equal(store.list('c1', 'other').length, 1, 'another database of the connection stays');
  await store.clear('c1');
  assert.equal(store.list('c1', 'other').length, 0, 'a removed connection takes every pin of it');
  assert.equal(store.list('c2', 'app').length, 1);
});

test('what changes nothing writes nothing and tells nobody', async () => {
  const memento = memory();
  const store = new PinStore(memento);
  let calls = 0;
  store.onDidChange(() => calls++);
  assert.equal(await store.add([]), 0);
  await store.remove([pin('x')]);
  await store.clear('c1', 'app');
  assert.equal(memento.writes, 0);
  assert.equal(calls, 0);
  await store.add([pin('a')]);
  await store.add([pin('a')]);
  assert.equal(memento.writes, 1);
  assert.equal(calls, 1);
});

test('listeners are told after the change is kept, and can stop listening', async () => {
  const memento = memory();
  const store = new PinStore(memento);
  const seen: number[] = [];
  const subscription = store.onDidChange(() => seen.push(store.list('c1', 'app').length));
  await store.add([pin('a'), pin('b')]);
  await store.remove([pin('a')]);
  subscription.dispose();
  await store.add([pin('z')]);
  assert.deepEqual(seen, [2, 1]);
});

test('pins come back from the saved state, and a damaged state is ignored piece by piece', () => {
  const saved = new PinStore(memory({ v: 1, pins: [pin('a'), pin('a'), pin('b')] }));
  assert.deepEqual(saved.list('c1', 'app').map((p) => p.name), ['a', 'b'], 'a repeated pin is kept once');
  const damaged = new PinStore(memory({ v: 1, pins: [pin('a'), { conn: 'c1' }, 7, null, { ...pin('b'), schema: 3 }] }));
  assert.deepEqual(damaged.list('c1', 'app').map((p) => p.name), ['a']);
  for (const nonsense of ['text', 42, { v: 2, pins: [pin('a')] }, { v: 1, pins: 'x' }, null]) assert.deepEqual(new PinStore(memory(nonsense)).list('c1', 'app'), []);
});

test('what is kept is what is listed', async () => {
  const memento = memory();
  const store = new PinStore(memento);
  await store.add([pin('a'), pin('b', 'sales')]);
  const again = new PinStore(memento);
  assert.deepEqual(again.list('c1', 'app'), [pin('a'), pin('b', 'sales')]);
});
