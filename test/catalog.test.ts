import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MetadataStore } from '../src/core/metadataStore.ts';
import { catalogView } from '../src/intellisense/catalog.ts';
import type { FunctionInfo } from '../src/worker/protocol.ts';

type Answer = () => Promise<unknown>;

/** The metadata cache, with only the answers a test gives and a record of what was asked. */
function fakeMetadata(answers: Partial<Record<'context' | 'schemas' | 'objects' | 'columns' | 'functions' | 'foreignKeys', Answer>>, calls: string[] = []): MetadataStore {
  const method = (name: keyof typeof answers) => async (...args: unknown[]) => {
    calls.push(`${name}(${args.join(',')})`);
    const answer = answers[name];
    if (!answer) throw new Error(`${name} was not expected`);
    return answer();
  };
  return { context: method('context'), schemas: method('schemas'), objects: method('objects'), columns: method('columns'), functions: method('functions'), foreignKeys: method('foreignKeys') } as unknown as MetadataStore;
}

const fn = (name: string, trigger = false): FunctionInfo => ({ name, kind: 'function', args: '', returns: 'text', ...(trigger ? { trigger } : {}) });

test('a connection that is not up is never asked, and every answer is empty', async () => {
  const calls: string[] = [];
  const cat = catalogView(fakeMetadata({}, calls), 'conn', false);
  assert.equal(cat.ready, false);
  assert.equal(await cat.context(), undefined);
  assert.deepEqual(await cat.schemas(), []);
  assert.deepEqual(await cat.objects('public'), []);
  assert.deepEqual(await cat.columns('public', 'users'), []);
  assert.deepEqual(await cat.functions('public'), []);
  assert.deepEqual(await cat.foreignKeys('public', 'users'), []);
  assert.deepEqual(calls, []);
});

test('what the cache holds is answered as the page asks it', async () => {
  const calls: string[] = [];
  const cat = catalogView(fakeMetadata({
    context: async () => ({ database: 'shop', searchPath: ['app', 'public'] }),
    schemas: async () => [{ name: 'app' }, { name: 'public' }],
    objects: async () => [{ name: 'users', kind: 'table', estimatedRows: 3 }],
    columns: async () => [{ name: 'id', type: 'integer', nullable: false, isKey: true, kind: 'number' }],
    foreignKeys: async () => [{ name: 'users_team', schema: 'app', table: 'users', columns: ['team_id'], refSchema: 'app', refTable: 'teams', refColumns: ['id'] }],
  }, calls), 'conn', true);
  assert.deepEqual(await cat.context(), { database: 'shop', searchPath: ['app', 'public'] });
  assert.deepEqual(await cat.schemas(), ['app', 'public']);
  assert.deepEqual(await cat.objects('app'), [{ name: 'users', kind: 'table', estimatedRows: 3 }]);
  assert.deepEqual(await cat.columns('app', 'users'), [{ name: 'id', type: 'integer', nullable: false, isKey: true, kind: 'number' }]);
  assert.deepEqual((await cat.foreignKeys('app', 'users'))[0].refTable, 'teams');
  assert.deepEqual(calls, ['context(conn)', 'schemas(conn)', 'objects(conn,app)', 'columns(conn,app,users)', 'foreignKeys(conn,app,users)']);
});

test('a query that fails gives an empty answer and is reported, and the others still answer', async () => {
  const errors: [string, string][] = [];
  const cat = catalogView(fakeMetadata({
    objects: async () => { throw new Error('relation does not exist'); },
    schemas: async () => [{ name: 'public' }],
  }), 'conn', true, (what, err) => errors.push([what, (err as Error).message]));
  assert.deepEqual(await cat.objects('public'), []);
  assert.deepEqual(await cat.schemas(), ['public']);
  assert.deepEqual(errors, [['objects of public', 'relation does not exist']]);
});

test('functions that triggers call are left out, and the list is worked once per load', async () => {
  const list = [fn('now'), fn('audit', true), fn('upper')];
  const cat = catalogView(fakeMetadata({ functions: async () => list }), 'conn', true);
  const first = await cat.functions('public');
  const second = await cat.functions('public');
  assert.deepEqual(first.map((f) => f.name), ['now', 'upper']);
  assert.equal(first, second, 'the same filtered list, not a new one');
});

test('a list with nothing to leave out is given back as it is', async () => {
  const list = [fn('now'), fn('upper')];
  const cat = catalogView(fakeMetadata({ functions: async () => list }), 'conn', true);
  assert.equal(await cat.functions('public'), list);
});
