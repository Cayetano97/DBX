import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkFilter, checkSort, isPlain, isSortable, MAX_FILTER_CHARS, MAX_SORT_COLUMNS, orderBySql, sameView, whereSql } from '../src/shared/view.ts';
import type { ColumnInfo } from '../src/worker/protocol.ts';

const column = (name: string, type: string): ColumnInfo => ({ name, type, nullable: true, isKey: false, kind: 'text' });

test('what cannot be sorted by', () => {
  for (const type of ['integer', 'text', 'character varying(20)', 'jsonb', 'uuid', 'numeric(10,2)', 'timestamp with time zone', 'bytea', 'integer[]', 'text[]']) assert.equal(isSortable('pg', type), true, type);
  for (const type of ['json', 'xml', 'point', 'box', 'circle', 'polygon', 'json[]']) assert.equal(isSortable('pg', type), false, type);
  for (const type of ['int', 'nvarchar(40)', 'nvarchar(max)', 'varbinary(max)', 'datetime2(3)', 'uniqueidentifier', 'sql_variant', 'hierarchyid', 'timestamp']) assert.equal(isSortable('mssql', type), true, type);
  for (const type of ['text', 'ntext', 'image', 'xml', 'geography', 'geometry']) assert.equal(isSortable('mssql', type), false, type);
});

test('a filter is one condition', () => {
  for (const ok of ['qty > 5', "name LIKE 'a%'", "note = 'a;b'", 'a = 1 AND (b = 2 OR c = 3)', '"odd;name" = 1', '[odd;name] = 1', "x = 'it''s;'", 'a = 1 -- a comment; with a semicolon', '/* ; */ a = 1', '']) {
    assert.equal(checkFilter(ok, 'pg') === undefined || /\[/.test(ok), true, `pg: ${ok}`);
    assert.equal(checkFilter(ok, 'mssql'), undefined, `mssql: ${ok}`);
  }
  assert.equal(checkFilter("a = '$$;$$'", 'pg'), undefined, 'a dollar-quoted string may hold a semicolon');
});

test('a filter cannot end the condition and start another statement', () => {
  for (const bad of ['1); DROP TABLE t; --', 'a = 1; select 1', ';', 'a = 1;', '1) OR (1=1', ') a = 1', 'a = 1)', '(a = 1', '((a = 1)']) {
    for (const dialect of ['pg', 'mssql'] as const) assert.notEqual(checkFilter(bad, dialect), undefined, `${dialect}: ${bad}`);
  }
  assert.match(checkFilter('x'.repeat(MAX_FILTER_CHARS + 1), 'pg') ?? '', /more than/);
  assert.match(checkFilter('a; b', 'pg') ?? '', /";"/);
  assert.match(checkFilter('a)', 'pg') ?? '', /no "\("/);
  assert.match(checkFilter('(a', 'pg') ?? '', /never closed/);
});

test('the condition is put in parentheses on a line of its own, so that a comment cannot swallow the closing one', () => {
  assert.equal(whereSql(''), '');
  assert.equal(whereSql('   '), '');
  assert.equal(whereSql('qty > 5'), 'WHERE (\nqty > 5\n)');
  assert.equal(whereSql('  qty > 5 -- big ones  '), 'WHERE (\nqty > 5 -- big ones\n)');
});

test('the sort, then the key so that the order is always the same', () => {
  assert.equal(orderBySql('pg', [{ column: 'name', desc: false }, { column: 'qty', desc: true }], ['id']), '"name" ASC, "qty" DESC, "id"');
  assert.equal(orderBySql('mssql', [{ column: 'name', desc: true }], ['id', 'part']), '[name] DESC, [id], [part]');
  assert.equal(orderBySql('pg', [{ column: 'id', desc: true }], ['id']), '"id" DESC', 'a key column that is sorted by is not repeated');
  assert.equal(orderBySql('pg', [], ['a', 'b']), '"a", "b"');
  assert.equal(orderBySql('pg', [], []), '');
  assert.equal(orderBySql('pg', [{ column: 'we"ird', desc: false }], []), '"we""ird" ASC');
  assert.equal(orderBySql('mssql', [{ column: 'we]ird', desc: false }], []), '[we]]ird] ASC');
  // with the table in front, so that a select list that calls a column the same cannot take its place
  assert.equal(orderBySql('pg', [{ column: 'note', desc: true }], ['id'], '"s"."t"'), '"s"."t"."note" DESC, "s"."t"."id"');
  assert.equal(orderBySql('mssql', [{ column: 'score', desc: false }], ['id'], '[s].[t]'), '[s].[t].[score] ASC, [s].[t].[id]');
});

test('a sort that cannot be applied says why', () => {
  const columns = [column('id', 'integer'), column('doc', 'json'), column('name', 'text')];
  assert.equal(checkSort('pg', [{ column: 'id', desc: false }, { column: 'name', desc: true }], columns), undefined);
  assert.equal(checkSort('pg', [], columns), undefined);
  assert.match(checkSort('pg', [{ column: 'nope', desc: false }], columns) ?? '', /no column "nope"/);
  assert.match(checkSort('pg', [{ column: 'doc', desc: false }], columns) ?? '', /"doc" is json, which cannot be sorted/);
  assert.match(checkSort('pg', [{ column: 'id', desc: false }, { column: 'id', desc: true }], columns) ?? '', /twice/);
  const many = Array.from({ length: MAX_SORT_COLUMNS + 1 }, (_, i) => ({ column: `c${i}`, desc: false }));
  assert.match(checkSort('pg', many, columns) ?? '', /up to 8 columns/);
});

test('views are compared by what they say', () => {
  assert.equal(isPlain({ sort: [], filter: '' }), true);
  assert.equal(isPlain({ sort: [], filter: '  ' }), true);
  assert.equal(isPlain({ sort: [{ column: 'a', desc: false }], filter: '' }), false);
  assert.equal(isPlain({ sort: [], filter: 'a = 1' }), false);
  assert.equal(sameView({ sort: [], filter: 'a = 1' }, { sort: [], filter: ' a = 1 ' }), true);
  assert.equal(sameView({ sort: [{ column: 'a', desc: false }], filter: '' }, { sort: [{ column: 'a', desc: true }], filter: '' }), false);
  assert.equal(sameView({ sort: [{ column: 'a', desc: false }, { column: 'b', desc: false }], filter: '' }, { sort: [{ column: 'b', desc: false }, { column: 'a', desc: false }], filter: '' }), false);
});
