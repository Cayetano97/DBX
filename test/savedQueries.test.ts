import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileNameFor, freeName, nameProblem, readHeader, titleOf, withHeader } from '../src/queries/header.ts';

test('a saved query names its connection on its first line, and the rest is plain SQL', () => {
  const text = withHeader('select 1;\nselect 2;', 'Local PostgreSQL');
  assert.equal(text, '-- @dbx connection: Local PostgreSQL\nselect 1;\nselect 2;');
  assert.deepEqual(readHeader(text), { connection: 'Local PostgreSQL', body: 'select 1;\nselect 2;' });
});

test('saving again replaces the line instead of piling them up, and no connection takes it off', () => {
  const once = withHeader('select 1', 'A');
  assert.equal(withHeader(once, 'B'), '-- @dbx connection: B\nselect 1');
  assert.equal(withHeader(once, undefined), 'select 1');
  assert.deepEqual(readHeader('select 1'), { body: 'select 1' });
  assert.deepEqual(readHeader('-- just a comment\nselect 1'), { body: '-- just a comment\nselect 1' });
});

test('the header is read with Windows line ends and a name with spaces, and a line break in a name cannot make a second line', () => {
  assert.equal(readHeader('-- @dbx connection: Shop (MySQL)  \r\nselect 1').connection, 'Shop (MySQL)');
  assert.equal(withHeader('x', 'a\nb'), '-- @dbx connection: a b\nx');
});

test('file names: what a file system would take for something else is taken out, and .sql is added once', () => {
  assert.equal(fileNameFor('Top customers'), 'Top customers.sql');
  assert.equal(fileNameFor('a/b\\c:d*e?f"g<h>i|j'), 'a b c d e f g h i j.sql');
  assert.equal(fileNameFor('report.SQL'), 'report.sql');
  assert.equal(fileNameFor('  ..  '), 'query.sql');
  assert.equal(fileNameFor('x'.repeat(300)).length, 104);
});

test('names that cannot be used are refused with a reason', () => {
  assert.equal(nameProblem('Top customers'), undefined);
  assert.match(nameProblem('')!, /required/);
  assert.match(nameProblem('a/b')!, /cannot have/);
  assert.match(nameProblem('..')!, /not a name/);
  assert.match(nameProblem('CON')!, /reserved/);
  assert.match(nameProblem('nul.txt')!, /reserved/);
});

test('a new query is named after its first statement, and a name in use gets a number', () => {
  assert.equal(titleOf('-- @dbx connection: X\n-- note\n\nselect  *   from t;'), 'select * from t');
  assert.equal(titleOf('select ' + 'a, '.repeat(40) + 'b from t').length, 58);
  assert.equal(titleOf('   \n'), '');
  assert.equal(freeName('q.sql', ['a.sql']), 'q.sql');
  assert.equal(freeName('q.sql', ['Q.SQL', 'q (2).sql']), 'q (3).sql');
});
