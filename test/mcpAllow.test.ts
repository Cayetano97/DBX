import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedIds, migratedList } from '../src/mcp/allow.ts';

const profiles = [
  { id: 'a1b2c3d4', name: 'Shop' },
  { id: 'e5f6a7b8', name: 'Billing' },
];

test('an entry may be an id or a name, and both stand for the connection', () => {
  assert.deepEqual([...allowedIds(['Shop', 'e5f6a7b8', 'Gone'], profiles)].sort(), ['a1b2c3d4', 'e5f6a7b8']);
  assert.equal(allowedIds([], profiles).size, 0);
});

test('a renamed connection keeps its access when the list is by id', () => {
  const renamed = [{ id: 'a1b2c3d4', name: 'Shop (old)' }, profiles[1]];
  assert.deepEqual([...allowedIds(['a1b2c3d4'], renamed)], ['a1b2c3d4']);
  // by name, the same rename takes it away: that is why names are migrated
  assert.equal(allowedIds(['Shop'], renamed).size, 0);
});

test('names are turned into ids once, and what matches nothing is kept', () => {
  assert.deepEqual(migratedList(['Shop', 'Later'], profiles), ['a1b2c3d4', 'Later']);
  assert.equal(migratedList(['a1b2c3d4', 'Later'], profiles), undefined, 'already in ids: nothing to write');
  assert.equal(migratedList([], profiles), undefined);
  assert.deepEqual(migratedList(['Shop', 'a1b2c3d4'], profiles), ['a1b2c3d4'], 'a name and its id are one entry');
});

test('an id that is also the name of another connection stays the id', () => {
  const tricky = [{ id: 'x', name: 'y' }, { id: 'y', name: 'x' }];
  assert.deepEqual([...allowedIds(['x'], tricky)], ['x']);
  assert.equal(migratedList(['x'], tricky), undefined);
});
