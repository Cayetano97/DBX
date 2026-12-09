import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileNameFor, freeName, nameProblem, readHeader, renameConnection, titleOf, withHeader } from '../src/queries/header.ts';
import { retargetSavedQueries } from '../src/queries/retarget.ts';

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

test('renaming a connection retargets only the saved queries that name it', () => {
  const text = withHeader('-- note\nselect * from t;\n', 'Shop');
  assert.equal(renameConnection(text, 'Shop', 'Shop (new)'), withHeader('-- note\nselect * from t;\n', 'Shop (new)'));
  assert.equal(renameConnection(text, 'Billing', 'Shop (new)'), undefined, 'another connection is left alone');
  assert.equal(renameConnection('select 1', 'Shop', 'Shop (new)'), undefined, 'a query with no connection is left alone');
  assert.equal(renameConnection(withHeader('select 1', 'a1b2c3'), 'Shop', 'Shop (new)'), undefined, 'an id is not a name');
  assert.equal(renameConnection('-- @dbx connection: Shop\r\nselect 1', 'Shop', 'Shop (new)'), '-- @dbx connection: Shop (new)\nselect 1');
  assert.equal(renameConnection(text, 'Shop', 'a\nb'), withHeader('-- note\nselect * from t;\n', 'a b'));
});

test('a folder of saved queries follows a rename on disk, except the files that are open and what is not SQL', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dbx-queries-'));
  try {
    const direct = path.join(root, 'direct.sql');
    const other = path.join(root, 'other.sql');
    const nested = path.join(root, 'sub', 'nested.sql');
    const open = path.join(root, 'sub', 'open.sql');
    const note = path.join(root, 'note.txt');
    await mkdir(path.join(root, 'sub'));
    await writeFile(direct, withHeader('select 1;', 'Old'), 'utf8');
    await writeFile(other, withHeader('select 2;', 'Elsewhere'), 'utf8');
    await writeFile(nested, withHeader('select 3;', 'Old'), 'utf8');
    await writeFile(open, withHeader('select 4;', 'Old'), 'utf8');
    await writeFile(note, '-- @dbx connection: Old\nnot SQL\n', 'utf8');

    const changed = await retargetSavedQueries(root, 'Old', 'New', new Set([open]));

    assert.deepEqual(changed.sort(), [direct, nested].sort());
    assert.equal(readHeader(await readFile(direct, 'utf8')).connection, 'New');
    assert.equal(readHeader(await readFile(nested, 'utf8')).connection, 'New');
    assert.equal(readHeader(await readFile(other, 'utf8')).connection, 'Elsewhere');
    assert.equal(readHeader(await readFile(open, 'utf8')).connection, 'Old', 'an open file is the caller\'s to edit');
    assert.equal(await readFile(note, 'utf8'), '-- @dbx connection: Old\nnot SQL\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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
