import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTablePath, tablePath } from '../src/table/uri.ts';

test('a table address survives the round trip, whatever the names contain', () => {
  const names = ['plain', 'My Table', 'a/b', '100%', '%2F', '%252F', 'ünï', 'a.b', '"quoted"', 'back\\slash', '日本語', '[brackets]', 'a b/c%d'];
  for (const conn of ['local-pg', 'Prod (read only)', 'x/y']) {
    for (const name of names) {
      const target = { conn, schema: name, table: name.toUpperCase() };
      assert.deepEqual(parseTablePath(tablePath(target)), target, `${conn} / ${name}`);
    }
  }
});

test('the last path segment is the table name, so the tab is labelled with it', () => {
  assert.equal(tablePath({ conn: 'c', schema: 'public', table: 'orders' }), '/c/public/orders');
  assert.equal(tablePath({ conn: 'c', schema: 's', table: 'a/b' }).split('/').pop(), 'a%2Fb');
});

test('paths that are not table addresses are refused', () => {
  for (const path of ['', '/', '/a', '/a/b', '/a/b/c/d', 'a/b/c', '//b/c', '/a//c', '/a/b/']) {
    assert.equal(parseTablePath(path), undefined, JSON.stringify(path));
  }
});
