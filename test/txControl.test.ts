import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BEGIN, COMMIT, PROBE, ROLLBACK, commitsByItself, followWords, isYes, mentionsTransactions, transactionWord } from '../src/sql/txControl.ts';

test('every engine has words to commit and roll back, and all but Oracle have one to begin', () => {
  for (const engine of ['pg', 'mssql', 'mysql', 'sqlite', 'oracle'] as const) {
    assert.match(COMMIT[engine], /^COMMIT/);
    assert.match(ROLLBACK[engine], /^ROLLBACK/);
  }
  assert.equal(BEGIN.oracle, undefined);
  assert.equal(BEGIN.mysql, 'START TRANSACTION');
  assert.deepEqual(Object.keys(PROBE).sort(), ['mssql', 'oracle']);
});

test('statements that begin or end a transaction are known by their words', () => {
  assert.equal(transactionWord('pg', 'BEGIN;'), 'begin');
  assert.equal(transactionWord('pg', '  -- go\n begin transaction isolation level serializable'), 'begin');
  assert.equal(transactionWord('mysql', 'start transaction'), 'begin');
  assert.equal(transactionWord('mssql', 'BEGIN TRAN'), 'begin');
  assert.equal(transactionWord('sqlite', 'BEGIN IMMEDIATE'), 'begin');
  for (const sql of ['commit', 'COMMIT;', 'commit work', 'end', 'rollback', 'ROLLBACK TRANSACTION', 'abort']) assert.equal(transactionWord('pg', sql), 'end', sql);
});

test('a block that starts with BEGIN is not a transaction, and a rollback to a savepoint does not end it', () => {
  assert.equal(transactionWord('oracle', 'BEGIN'), undefined, 'PL/SQL');
  assert.equal(transactionWord('oracle', 'begin\n  null;\nend;'), undefined);
  assert.equal(transactionWord('mssql', 'BEGIN\n  select 1\nEND'), undefined);
  assert.equal(transactionWord('pg', 'rollback to savepoint a'), undefined);
  assert.equal(transactionWord('pg', 'select 1'), undefined);
  assert.equal(transactionWord('pg', "select 'commit'"), undefined);
});

test('DDL commits by itself in MySQL and Oracle only', () => {
  assert.equal(commitsByItself('mysql', 'create table t (a int)'), true);
  assert.equal(commitsByItself('oracle', '/* x */ ALTER TABLE t ADD b int'), true);
  assert.equal(commitsByItself('pg', 'create table t (a int)'), false);
  assert.equal(commitsByItself('mysql', 'insert into t values (1)'), false);
});

test('an engine that cannot be asked is followed by what ran', () => {
  assert.equal(followWords('mysql', 'none', ['select 1', 'start transaction', 'insert into t values (1)']), 'open');
  assert.equal(followWords('mysql', 'open', ['insert into t values (1)', 'commit']), 'none');
  assert.equal(followWords('mysql', 'open', ['alter table t add b int']), 'none', 'DDL ended it');
  assert.equal(followWords('sqlite', 'open', ['select 1']), 'open');
  assert.equal(mentionsTransactions('pg', ['select 1', 'begin']), true);
  assert.equal(mentionsTransactions('pg', ['select 1']), false);
});

test('the probe answers of every engine are read as yes or no', () => {
  for (const yes of ['1', 't', 'true', 'TRUE', ' 1 ']) assert.equal(isYes(yes), true, yes);
  for (const no of ['0', 'f', 'false', '', null]) assert.equal(isYes(no), false, String(no));
});
