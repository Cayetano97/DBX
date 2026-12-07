// What the dialect table says, and the code that asks it: quoting, parameters, views, filters, write statements.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkFilter, checkSort, isSortable, orderBySql } from '../src/shared/view.ts';
import { DIALECTS, dialectInfo, paramMarker, quoteIdent, quoteRef, selectFirstRows } from '../src/sql/dialect.ts';
import { foldUnquoted } from '../src/sql/names.ts';
import { validateValue, type ColumnRules } from '../src/table/validate.ts';
import { andFilter, cellCondition } from '../src/webview/table/filter.ts';
import { buildStatements, inlineParams, previewSql, type WriteShape } from '../src/worker/writeSql.ts';
import type { ColumnInfo, EngineKind } from '../src/worker/protocol.ts';

describe('the table', () => {
  test('every engine has a way to quote a name that survives the quote character', () => {
    assert.equal(quoteIdent('pg', 'a"b'), '"a""b"');
    assert.equal(quoteIdent('mssql', 'a]b'), '[a]]b]');
    assert.equal(quoteIdent('mysql', 'a`b'), '`a``b`');
    assert.equal(quoteIdent('sqlite', 'a"b'), '"a""b"');
    assert.equal(quoteIdent('oracle', 'a"b'), '"a""b"');
  });
  test('parameter markers', () => {
    assert.deepEqual(DIALECTS.map((d) => paramMarker(d, 2)), ['$2', '@p2', '?', '?', ':p2']);
    assert.deepEqual(DIALECTS.map((d) => dialectInfo(d).numberedParams), [true, true, false, false, true]);
  });
  test('folding of unquoted names', () => {
    assert.deepEqual(DIALECTS.map((d) => foldUnquoted(d, 'MyTable')), ['mytable', 'MyTable', 'MyTable', 'MyTable', 'MYTABLE']);
  });
  test('the first rows are asked for in each engine’s way', () => {
    assert.equal(selectFirstRows('pg', '*', 't', 5), 'SELECT * FROM t LIMIT 5');
    assert.equal(selectFirstRows('mssql', '*', 't', 5), 'SELECT TOP (5) * FROM t');
    assert.equal(selectFirstRows('oracle', '*', 't', 5), 'SELECT * FROM t FETCH FIRST 5 ROWS ONLY');
    assert.equal(selectFirstRows('mysql', 'a', 't', 5), 'SELECT a FROM t LIMIT 5');
  });
  test('only Oracle leaves the row address unquoted', () => {
    assert.equal(quoteRef('oracle', 'ROWID', 'S.T'), 'S.T.ROWID');
    assert.equal(quoteRef('oracle', 'ID', 'S.T'), 'S.T."ID"');
    assert.equal(quoteRef('pg', 'ctid'), '"ctid"');
    assert.equal(quoteRef('sqlite', 'rowid', 'main.t'), 'main.t."rowid"');
  });
});

describe('views', () => {
  test('ORDER BY is qualified and ends with the tie breakers, each engine quoting its own way', () => {
    const sort = [{ column: 'name', desc: true }];
    assert.equal(orderBySql('mysql', sort, ['id'], '`s`.`t`'), '`s`.`t`.`name` DESC, `s`.`t`.`id`');
    assert.equal(orderBySql('oracle', sort, ['ROWID'], 'S.T'), 'S.T."name" DESC, S.T.ROWID');
    assert.equal(orderBySql('sqlite', [], ['rowid'], 'main.t'), 'main.t."rowid"');
  });
  test('what cannot be sorted', () => {
    assert.equal(isSortable('oracle', 'CLOB'), false);
    assert.equal(isSortable('oracle', 'VARCHAR2(20 CHAR)'), true);
    assert.equal(isSortable('mysql', 'json'), false);
    assert.equal(isSortable('mysql', 'longtext'), true);
    assert.equal(isSortable('sqlite', 'BLOB'), true);
    const columns: ColumnInfo[] = [{ name: 'doc', type: 'json', nullable: true, isKey: false, kind: 'json' }];
    assert.match(checkSort('mysql', [{ column: 'doc', desc: false }], columns) ?? '', /cannot be sorted/);
  });
  test('a filter is one condition, whatever the engine reads as a comment or a string', () => {
    assert.equal(checkFilter("a = 'x;y'", 'mysql'), undefined);
    assert.match(checkFilter('a = 1; drop table t', 'mysql') ?? '', /cannot contain/);
    assert.equal(checkFilter('a = "x;y"', 'mysql'), undefined, 'a double-quoted text is a string in MySQL');
    assert.equal(checkFilter("a = q'[x;y]'", 'oracle'), undefined, 'an Oracle q-string');
    assert.match(checkFilter('a = 1; select 2', 'oracle') ?? '', /cannot contain/);
    assert.equal(checkFilter('a = 1 # a note; here', 'mysql'), undefined);
    // MySQL runs what is in these: a ")" in one would close the condition without being seen
    assert.match(checkFilter('1=1 /*! ) UNION SELECT 1 WHERE (1=1 */', 'mysql') ?? '', /executable comment/);
    assert.match(checkFilter('1=1 /*!50000 ) OR (1=1 */', 'mysql') ?? '', /executable comment/);
    assert.match(checkFilter('1=1 /*M! ) OR (1=1 */', 'mysql') ?? '', /executable comment/);
    assert.equal(checkFilter('a = 1 /* a note ) */', 'mysql'), undefined, 'a comment is a comment');
    assert.equal(checkFilter('a = 1 /*! a note */', 'pg'), undefined, 'only MySQL runs them');
    assert.equal(checkFilter('a = [x;y]', 'sqlite'), undefined);
  });
});

describe('filters from a cell', () => {
  const text = { name: 'name', type: 'varchar(20)', kind: 'text' as const, nullable: true };
  test('names and strings in the engine’s way', () => {
    assert.deepEqual(cellCondition('mysql', text, "it's", false), { sql: "`name` = 'it''s'" });
    assert.deepEqual(cellCondition('mysql', text, String.raw`a\b`, false), { sql: String.raw`` + '`name` = \'a\\\\b\'' });
    assert.deepEqual(cellCondition('oracle', { ...text, name: 'NAME' }, 'x', true), { sql: '("NAME" <> \'x\' OR "NAME" IS NULL)' });
    assert.deepEqual(cellCondition('sqlite', text, null, true), { sql: '"name" IS NOT NULL' });
  });
  test('booleans are 1 and 0 outside PostgreSQL', () => {
    const flag = { name: 'flag', type: 'tinyint(1)', kind: 'boolean' as const, nullable: false };
    assert.deepEqual(cellCondition('mysql', flag, 'true', false), { sql: '`flag` = 1' });
    assert.deepEqual(cellCondition('pg', flag, 'true', false), { sql: '"flag" = TRUE' });
  });
  test('a filter is added to another with parentheses', () => {
    assert.equal(andFilter('a = 1', 'b = 2'), '(a = 1) AND b = 2');
  });
});

describe('writing values', () => {
  const rules = (kind: ColumnRules['kind'], type: string): ColumnRules => ({ name: 'c', type, kind, nullable: true, insertable: true, updatable: true, hasDefault: false, isKey: false });
  test('binary is hexadecimal with 0x outside PostgreSQL', () => {
    for (const engine of ['mysql', 'sqlite', 'oracle'] as const) {
      assert.equal(validateValue(engine, rules('binary', 'blob'), { t: 'v', v: '0xCAFE' }), undefined);
      assert.match(validateValue(engine, rules('binary', 'blob'), { t: 'v', v: 'CAFE' }) ?? '', /hexadecimal/);
    }
  });
  test('a bounded text type is checked by its length, with the CHAR of Oracle', () => {
    assert.match(validateValue('oracle', rules('text', 'VARCHAR2(5 CHAR)'), { t: 'v', v: 'abcdef' }) ?? '', /at most 5/);
    assert.equal(validateValue('oracle', rules('text', 'VARCHAR2(5 CHAR)'), { t: 'v', v: 'abcde' }), undefined);
    assert.equal(validateValue('oracle', rules('text', 'VARCHAR2(5 BYTE)'), { t: 'v', v: 'abcdef' }), undefined, 'bytes are not characters: the server decides');
    assert.match(validateValue('mysql', rules('text', 'varchar(3)'), { t: 'v', v: 'abcd' }) ?? '', /at most 3/);
  });
  test('whole numbers in MySQL types', () => {
    assert.match(validateValue('mysql', rules('number', 'mediumint'), { t: 'v', v: '1.5' }) ?? '', /whole number/);
    assert.equal(validateValue('mysql', rules('number', 'decimal(10,2)'), { t: 'v', v: '1.5' }), undefined);
  });
});

describe('write statements', () => {
  const columns: ColumnInfo[] = [
    { name: 'id', type: 'int', nullable: false, isKey: true, kind: 'number' },
    { name: 'name', type: 'varchar(20)', nullable: true, isKey: false, kind: 'text' },
    { name: 'blob', type: 'blob', nullable: true, isKey: false, kind: 'binary' },
  ];
  const shape = (engine: EngineKind, extra: Partial<WriteShape> = {}): WriteShape => ({
    engine,
    rel: quoteIdent(engine, 't'),
    columns,
    write: columns.map(() => ({ insertable: true, updatable: true, hasDefault: false })),
    keyColumns: ['id'],
    cap: 4096,
    valueExpr: (c) => quoteIdent(engine, c.name),
    ...extra,
  });
  const update = [{ type: 'update' as const, key: ['7'], cells: [{ column: 'name', original: 'a', value: { t: 'v' as const, v: "it's" } }, { column: 'blob', original: null, value: { t: 'v' as const, v: '0xCAFE' } }] }];

  test('MySQL: ? markers in statement order, numbers written in, hex through UNHEX', () => {
    const [s] = buildStatements(shape('mysql', { inlineNumbers: true }), update);
    assert.equal(s.sql, 'UPDATE `t` SET `name` = ?, `blob` = UNHEX(SUBSTRING(?, 3)) WHERE `id` = 7 AND `name` = ? AND `blob` IS NULL');
    assert.deepEqual(s.params.map((p) => p.value), ["it's", '0xCAFE', 'a']);
    assert.equal(inlineParams('mysql', s), "UPDATE `t` SET `name` = 'it''s', `blob` = UNHEX(SUBSTRING('0xCAFE', 3)) WHERE `id` = 7 AND `name` = 'a' AND `blob` IS NULL");
  });
  test('SQLite and Oracle: their own markers and hex functions', () => {
    const [lite] = buildStatements(shape('sqlite'), update);
    assert.equal(lite.sql, 'UPDATE "t" SET "name" = ?, "blob" = unhex(substr(?, 3)) WHERE "id" = ? AND "name" = ? AND "blob" IS NULL');
    const [ora] = buildStatements(shape('oracle'), update);
    assert.equal(ora.sql, 'UPDATE "t" SET "name" = :p1, "blob" = HEXTORAW(SUBSTR(:p2, 3)) WHERE "id" = :p3 AND "name" = :p4 AND "blob" IS NULL');
    assert.equal(inlineParams('oracle', ora), 'UPDATE "t" SET "name" = \'it\'\'s\', "blob" = HEXTORAW(SUBSTR(\'0xCAFE\', 3)) WHERE "id" = 7 AND "name" = \'a\' AND "blob" IS NULL');
  });
  test('a ? inside a quoted name or a string is not a parameter', () => {
    const statement = { sql: 'SELECT `a?b` FROM t WHERE x = \'?\' AND y = ?', params: [{ type: 'text' as const, value: 'z', numeric: false }], op: 0, kind: 'update' as const, label: '' };
    assert.equal(inlineParams('mysql', statement), "SELECT `a?b` FROM t WHERE x = '?' AND y = 'z'");
  });
  test('MySQL strings have their backslashes doubled in the preview', () => {
    const [s] = buildStatements(shape('mysql'), [{ type: 'update', key: ['1'], cells: [{ column: 'name', original: null, value: { t: 'v', v: String.raw`a\b` } }] }]);
    assert.match(inlineParams('mysql', s), /`name` = 'a\\\\b'/);
  });
  test('the preview begins and ends the transaction the engine’s way', () => {
    const lines = (engine: EngineKind): string[] => previewSql(engine, buildStatements(shape(engine), [{ type: 'delete', key: ['1'] }])).trim().split('\n');
    assert.deepEqual([lines('mysql')[1], lines('mysql').at(-1)], ['START TRANSACTION;', 'COMMIT;']);
    assert.deepEqual([lines('sqlite')[1], lines('sqlite').at(-1)], ['BEGIN;', 'COMMIT;']);
    assert.equal(lines('oracle')[1].startsWith('-- Delete row'), true);
    assert.equal(lines('oracle').at(-1), 'COMMIT;');
    assert.deepEqual([lines('mssql')[1], lines('mssql').at(-1)], ['BEGIN TRANSACTION;', 'COMMIT TRANSACTION;']);
  });
  test('inserts with nothing to say are DEFAULT VALUES, and a DEFAULT is left out', () => {
    const [s] = buildStatements(shape('mysql'), [{ type: 'insert', cells: [{ column: 'id', value: { t: 'default' } }, { column: 'name', value: { t: 'v', v: 'x' } }] }]);
    assert.equal(s.sql, 'INSERT INTO `t` (`name`) VALUES (?)');
  });
});
