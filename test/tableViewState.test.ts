import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanState, isEmptyState, MAX_REMEMBERED, TableStates, type Memory } from '../src/table/viewState.ts';

function memory(initial: unknown = []): Memory & { stored: unknown } {
  const m = {
    stored: initial,
    get: <T>(_key: string, fallback: T): T => (m.stored === undefined ? fallback : (m.stored as T)),
    update: (_key: string, value: unknown) => {
      m.stored = JSON.parse(JSON.stringify(value));
      return Promise.resolve();
    },
  };
  return m;
}

test('what the page sends is cleaned: unknown fields, wrong types and absurd values are dropped', () => {
  const state = cleanState({
    widths: { id: 120.4, name: 5, bad: 'x', huge: 1e9, ok: 300 },
    view: { sort: [{ column: 'id', desc: true }, { column: 7, desc: false }, { column: 'x' }], filter: "name = 'a'" },
    layout: { order: ['a', 2, 'b'], hidden: ['b'] },
    filterOpen: true,
    binary: { data: 'hex', other: 'weird' },
    frozen: 2,
    peekHeight: 260.4,
    extra: 'ignored',
  });
  assert.deepEqual(state, {
    widths: { id: 120, ok: 300 },
    view: { sort: [{ column: 'id', desc: true }], filter: "name = 'a'" },
    layout: { order: ['a', 'b'], hidden: ['b'] },
    filterOpen: true,
    binary: { data: 'hex' },
    frozen: 2,
    peekHeight: 260,
  });
  assert.equal(cleanState({ peekHeight: 10 }).peekHeight, undefined, 'a height too small to be the value panel is dropped');
  assert.equal(cleanState({ peekHeight: 99_999 }).peekHeight, undefined, 'as is an absurd one');
  assert.equal(cleanState({ peekHeight: '260' }).peekHeight, undefined, 'and one that is not a number');
});

test('a plain view, nothing frozen and nothing else leave an empty state', () => {
  assert.ok(isEmptyState(cleanState({ view: { sort: [], filter: '  ' }, frozen: 0, filterOpen: false, widths: {}, binary: {} })));
  assert.ok(isEmptyState(cleanState(null)));
  assert.ok(isEmptyState(cleanState('nope')));
  assert.ok(isEmptyState(cleanState([1, 2])));
});

test('a table comes back as it was left, per connection, schema and table', () => {
  const memo = memory();
  const states = new TableStates(memo);
  states.set('c1', 'public', 'orders', { widths: { id: 90 }, frozen: 1 });
  states.set('c1', 'public', 'items', { view: { sort: [{ column: 'id', desc: false }], filter: '' } });
  assert.deepEqual(states.get('c1', 'public', 'orders'), { widths: { id: 90 }, frozen: 1 });
  assert.equal(states.get('c2', 'public', 'orders'), undefined, 'another connection');
  assert.equal(states.get('c1', 'sales', 'orders'), undefined, 'another schema');
  // a new run of the extension reads it back from the memory
  const again = new TableStates(memo);
  assert.deepEqual(again.get('c1', 'public', 'items'), { view: { sort: [{ column: 'id', desc: false }], filter: '' } });
});

test('names that look alike do not collide', () => {
  const states = new TableStates(memory());
  states.set('a', 'b/c', 'd', { frozen: 1 });
  states.set('a/b', 'c', 'd', { frozen: 2 });
  assert.equal(states.get('a', 'b/c', 'd')?.frozen, 1);
  assert.equal(states.get('a/b', 'c', 'd')?.frozen, 2);
});

test('an empty state forgets the table, and the least recently used ones are forgotten past the limit', () => {
  const states = new TableStates(memory());
  states.set('c', 's', 't', { frozen: 1 });
  states.set('c', 's', 't', {});
  assert.equal(states.get('c', 's', 't'), undefined);
  for (let i = 0; i < MAX_REMEMBERED + 5; i++) states.set('c', 's', `t${i}`, { frozen: 1 });
  assert.equal(states.get('c', 's', 't0'), undefined, 'the oldest went');
  assert.ok(states.get('c', 's', `t${MAX_REMEMBERED + 4}`), 'the newest stays');
  states.set('c', 's', 't10', { frozen: 3 }); // used again: it moves to the front
  for (let i = 0; i < MAX_REMEMBERED - 1; i++) states.set('c', 's', `u${i}`, { frozen: 1 });
  assert.equal(states.get('c', 's', 't10')?.frozen, 3, 'a table that was used again outlives older ones');
});

test('forgetting a connection drops its tables only, and damaged memory is ignored', () => {
  const states = new TableStates(memory());
  states.set('gone', 's', 't', { frozen: 1 });
  states.set('kept', 's', 't', { frozen: 1 });
  states.forget('gone');
  assert.equal(states.get('gone', 's', 't'), undefined);
  assert.ok(states.get('kept', 's', 't'));
  assert.equal(new TableStates(memory('garbage')).get('c', 's', 't'), undefined);
  assert.equal(new TableStates(memory([['x', { frozen: 'many' }], 'junk', [1, 2]])).get('c', 's', 't'), undefined);
});

test('damaged keys are ignored instead of throwing when the connection list is asked or a connection is forgotten', () => {
  const states = new TableStates(memory([['junk', { frozen: 1 }], [JSON.stringify(['c', 's', 't']), { frozen: 2 }], ['["only-one"]', { frozen: 3 }], [JSON.stringify([1, 's', 't']), { frozen: 4 }]]));
  assert.deepEqual(states.connections(), ['c']);
  assert.equal(states.get('c', 's', 't')?.frozen, 2);
  assert.doesNotThrow(() => states.connections());
  assert.doesNotThrow(() => states.forget('c'));
  assert.equal(states.get('c', 's', 't'), undefined);
});
