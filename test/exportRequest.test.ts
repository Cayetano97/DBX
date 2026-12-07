// What the export page asks for, as the worker is given it, and what a click in the tree starts the page with chosen.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Node } from '../src/explorer/model.ts';
import type { PageRequest } from '../src/export/protocol.ts';
import { checkRequest, csvOptionsFor, FORMAT_EXTENSION, targetOf, toSpec } from '../src/export/request.ts';

const request = (over: Partial<PageRequest> = {}): PageRequest => ({
  format: 'csv',
  items: [{ schema: 'public', name: 't', kind: 'table' }],
  data: true,
  structure: false,
  layout: 'file',
  path: '/tmp/t.csv',
  header: true,
  nullText: '',
  ...over,
});

test('a request that is fine has nothing said against it', () => {
  assert.equal(checkRequest(request()), undefined);
  assert.equal(checkRequest(request({ format: 'sql', structure: true, items: [request().items[0], { schema: 'public', name: 'u', kind: 'table' }] })), undefined, 'SQL holds several tables in one file');
  assert.equal(checkRequest(request({ layout: 'folder', path: '/tmp/out', items: [request().items[0], { schema: 'public', name: 'u', kind: 'table' }] })), undefined);
  assert.equal(checkRequest(request({ data: false, structure: true, items: [request().items[0], { schema: 'public', name: 'u', kind: 'table' }] })), undefined, 'a structure alone is SQL, whatever the format says');
});

test('what cannot be run is said in words', () => {
  assert.match(checkRequest(request({ items: [] }))!, /at least one/i);
  assert.match(checkRequest(request({ data: false, structure: false }))!, /data|structure/i);
  assert.match(checkRequest(request({ path: '  ' }))!, /file/i);
  assert.match(checkRequest(request({ path: '', layout: 'folder' }))!, /folder/i);
  const two = [request().items[0], { schema: 'public', name: 'u', kind: 'table' as const }];
  assert.match(checkRequest(request({ items: two }))!, /one table/i, 'CSV in one file holds one table');
  assert.match(checkRequest(request({ structure: true }))!, /structure is SQL/i, 'the structure is not CSV');
  assert.match(checkRequest(request({ nullText: 'a,b' }))!, /NULL/);
  assert.match(checkRequest(request({ nullText: 'a;b', format: 'csv-excel' }))!, /NULL/);
  assert.equal(checkRequest(request({ nullText: 'a;b' })), undefined, 'a semicolon is not the delimiter of a plain CSV');
});

test('the three CSV ways, and what they change', () => {
  const plain = csvOptionsFor('csv', { header: true, nullText: '' }, '\r\n');
  assert.deepEqual(plain, { delimiter: ',', header: true, nullText: '', bom: false, newline: '\r\n' });
  assert.deepEqual(csvOptionsFor('csv-excel', { header: false, nullText: 'NULL' }, '\n'), { delimiter: ';', header: false, nullText: 'NULL', bom: true, newline: '\n' });
  assert.equal(csvOptionsFor('tsv', { header: true, nullText: '' }, '\r\n').delimiter, '\t');
  assert.deepEqual(Object.fromEntries(Object.entries(FORMAT_EXTENSION)), { csv: 'csv', 'csv-excel': 'csv', tsv: 'tsv', json: 'json', ndjson: 'ndjson', sql: 'sql' });
});

test('the job the worker gets', () => {
  const spec = toSpec(
    request({ format: 'csv-excel', rowLimit: 100.7, parallel: 99, items: [{ schema: 's', name: 't', kind: 'table', columns: ['a', 'b'] }, { schema: 's', name: 'v', kind: 'view', columns: [] }], path: '  /out/x.csv ' }),
    '\r\n',
  );
  assert.equal(spec.format, 'csv');
  assert.equal(spec.csv.delimiter, ';');
  assert.equal(spec.rowLimit, 100);
  assert.equal(spec.parallel, 8, 'no more than eight tables at once');
  assert.equal(spec.path, '/out/x.csv');
  assert.deepEqual(spec.items, [{ schema: 's', name: 't', kind: 'table', columns: ['a', 'b'] }, { schema: 's', name: 'v', kind: 'view' }], 'a list of no columns is all of them');
  const bare = toSpec(request({ rowLimit: 0 }), '\n');
  assert.equal(bare.rowLimit, undefined);
  assert.equal(bare.parallel, undefined);
  assert.equal(toSpec(request({ format: 'sql' }), '\n').format, 'sql');
  assert.equal(toSpec(request({ format: 'ndjson' }), '\n').format, 'ndjson');
});

test('what a node of the tree starts the export with chosen', () => {
  const column = { name: 'id', type: 'integer', nullable: false, isKey: true, kind: 'number' as const };
  const nodes: [Node, ReturnType<typeof targetOf>][] = [
    [{ kind: 'connection', conn: 'c' }, { conn: 'c', target: { scope: 'database' } }],
    [{ kind: 'pinned', conn: 'c', count: 2 }, { conn: 'c', target: { scope: 'database' } }],
    [{ kind: 'schema', conn: 'c', schema: 's' }, { conn: 'c', target: { scope: 'schema', schema: 's' } }],
    [{ kind: 'folder', conn: 'c', schema: 's', folder: 'views', count: 1 }, { conn: 'c', target: { scope: 'schema', schema: 's', only: 'views' } }],
    [{ kind: 'folder', conn: 'c', schema: 's', folder: 'functions', count: 1 }, { conn: 'c', target: { scope: 'schema', schema: 's' } }],
    [{ kind: 'object', conn: 'c', schema: 's', name: 't', objectKind: 'table', estimatedRows: null }, { conn: 'c', target: { scope: 'object', schema: 's', object: 't' } }],
    [{ kind: 'column', conn: 'c', schema: 's', object: 't', column }, { conn: 'c', target: { scope: 'column', schema: 's', object: 't', column: 'id' } }],
    [{ kind: 'message', id: 'x', text: 'nothing', severity: 'info' }, undefined],
    [{ kind: 'missing', conn: 'c', schema: 's', name: 't' }, undefined],
  ];
  for (const [node, expected] of nodes) assert.deepEqual(targetOf(node), expected, node.kind);
});
