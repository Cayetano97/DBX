import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ColumnInfo, QueryEvent } from '../src/worker/protocol.ts';
import { applyEvent, describeRun, finishRun, firstTab, formatDuration, startRun } from '../src/sql/model.ts';

const columns: ColumnInfo[] = [{ name: 'a', type: 'integer', nullable: true, isKey: false, kind: 'number' }];

function replay(events: QueryEvent[]) {
  const run = startRun(1, 1000);
  for (const event of events) applyEvent(run, event);
  return run;
}

test('a select builds up its statement, set and row count', () => {
  const run = replay([
    { kind: 'statement', statement: 0, text: '-- all of them\nselect * from t' },
    { kind: 'columns', statement: 0, set: 0, columns },
    { kind: 'rows', set: 0, rows: 1 },
    { kind: 'rows', set: 0, rows: 300 },
    { kind: 'set-done', set: 0, rows: 300 },
    { kind: 'statement-done', statement: 0, ms: 12, command: 'SELECT' },
  ]);
  assert.deepEqual(run.statements, [{ index: 0, text: 'select * from t', status: 'done', ms: 12, command: 'SELECT', affected: undefined }]);
  assert.deepEqual(run.sets, [{ id: 0, statement: 0, columns, rows: 300, done: true, truncated: undefined }]);
  assert.equal(run.status, 'running', 'only finishing the run changes its status');
});

test('sets of different statements keep their own ids; types arrive later', () => {
  const run = replay([
    { kind: 'statement', statement: 0, text: 'select 1' },
    { kind: 'columns', statement: 0, set: 0, columns },
    { kind: 'statement', statement: 1, text: 'select 2' },
    { kind: 'columns', statement: 1, set: 1, columns },
    { kind: 'types', set: 1, columns: columns.map((c) => ({ ...c, type: 'int4' })) },
    { kind: 'rows', set: 1, rows: 5 },
  ]);
  assert.equal(run.sets.length, 2);
  assert.equal(run.sets[1].columns[0].type, 'int4');
  assert.equal(run.sets[1].rows, 5);
  assert.equal(run.sets[0].columns[0].type, 'integer');
});

test('a set that was stopped by a limit says so', () => {
  const run = replay([
    { kind: 'columns', statement: 0, set: 0, columns },
    { kind: 'set-done', set: 0, rows: 1000, truncated: 'rows' },
  ]);
  assert.equal(run.sets[0].truncated, 'rows');
});

test('messages are kept in order with the statement they came from', () => {
  const run = replay([
    { kind: 'message', statement: 0, text: 'NOTICE: a', severity: 'info' },
    { kind: 'message', statement: 1, text: 'boom', severity: 'error' },
  ]);
  assert.deepEqual(run.messages, [{ statement: 0, text: 'NOTICE: a', severity: 'info' }, { statement: 1, text: 'boom', severity: 'error' }]);
});

test('events for things that are not there are ignored, not fatal', () => {
  const run = replay([
    { kind: 'rows', set: 7, rows: 5 },
    { kind: 'set-done', set: 7, rows: 5 },
    { kind: 'types', set: 7, columns },
    { kind: 'statement-done', statement: 3, ms: 1 },
  ]);
  assert.equal(run.sets.length, 0);
  assert.equal(run.statements.length, 0);
});

test('finishing: done, failed (the statement that failed is marked) and cancelled (the one that was running)', () => {
  const done = replay([{ kind: 'statement', statement: 0, text: 'select 1' }, { kind: 'columns', statement: 0, set: 0, columns }]);
  finishRun(done, { status: 'done', ms: 5 });
  assert.equal(done.status, 'done');
  assert.equal(done.ms, 5);
  assert.equal(done.sets[0].done, true, 'sets still open are closed');
  assert.equal(done.statements[0].status, 'done');

  const failed = replay([{ kind: 'statement', statement: 0, text: 'select 1' }, { kind: 'statement-done', statement: 0, ms: 1 }, { kind: 'statement', statement: 1, text: 'selec 2' }, { kind: 'statement-done', statement: 1, ms: 1 }]);
  finishRun(failed, { status: 'failed', ms: 7, error: { message: 'syntax error', statement: 1, position: 1 } });
  assert.deepEqual(failed.statements.map((s) => s.status), ['done', 'failed']);
  assert.equal(failed.error?.message, 'syntax error');

  const cancelled = replay([{ kind: 'statement', statement: 0, text: 'select pg_sleep(60)' }]);
  finishRun(cancelled, { status: 'cancelled', ms: 600 });
  assert.equal(cancelled.statements[0].status, 'cancelled');
});

test('the first tab is the first result set, or the messages when there is none', () => {
  assert.equal(firstTab(replay([])), 'messages');
  assert.equal(firstTab(replay([{ kind: 'columns', statement: 0, set: 0, columns }])), 0);
});

test('a run is described in a line', () => {
  const run = replay([{ kind: 'columns', statement: 0, set: 0, columns }, { kind: 'set-done', set: 0, rows: 1234 }]);
  assert.equal(describeRun(run, 2500), 'Running… 2.50 s');
  finishRun(run, { status: 'done', ms: 83 });
  assert.equal(describeRun(run, 0), '1,234 rows in 83 ms');
  const one = replay([{ kind: 'columns', statement: 0, set: 0, columns }, { kind: 'set-done', set: 0, rows: 1 }]);
  finishRun(one, { status: 'done', ms: 1500 });
  assert.equal(describeRun(one, 0), '1 row in 1.50 s');
  const many = replay([{ kind: 'columns', statement: 0, set: 0, columns }, { kind: 'set-done', set: 0, rows: 2 }, { kind: 'columns', statement: 1, set: 1, columns }, { kind: 'set-done', set: 1, rows: 3 }]);
  finishRun(many, { status: 'done', ms: 20 });
  assert.equal(describeRun(many, 0), '2 result sets, 5 rows in 20 ms');
  const none = replay([]);
  finishRun(none, { status: 'done', ms: 4 });
  assert.equal(describeRun(none, 0), 'Completed in 4 ms');
  finishRun(none, { status: 'failed', ms: 4, error: { message: 'x', statement: 0 } });
  assert.equal(describeRun(none, 0), 'Failed after 4 ms');
  finishRun(none, { status: 'cancelled', ms: 9000 });
  assert.equal(describeRun(none, 0), 'Cancelled after 9.00 s');
});

test('durations are short and readable', () => {
  assert.deepEqual([0.4, 12.4, 999, 1000, 9999, 10_000, 65_000, 3_599_000].map(formatDuration), ['<1 ms', '12 ms', '999 ms', '1.00 s', '10.00 s', '10.0 s', '1 min 5 s', '59 min 59 s']);
});
