import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setOf, withRun, type QueryDb } from '../src/sql/queryRun.ts';
import type { ColumnInfo, QueryEvent, QueryWorkerEvent, RunLimits, RunSummary } from '../src/worker/protocol.ts';

const limits: RunLimits = { maxRows: 10, maxBytes: 1000, maxCellChars: 100 };

/** A connection manager that records what it was asked and lets the test play the worker's events. */
function fakeDb(behaviour: { summary?: RunSummary; onRun?: (emit: (event: QueryWorkerEvent) => void, query: number, run: number) => void; rows?: (string | null)[][] } = {}) {
  const recorded = { opened: [] as string[], runs: [] as { query: number; run: number; units: string[]; limits: RunLimits }[], cancelled: [] as number[], closed: [] as number[], rows: [] as { query: number; set: number; start: number; count: number }[] };
  const listeners = new Set<(event: QueryWorkerEvent) => void>();
  const emit = (event: QueryWorkerEvent): void => listeners.forEach((listener) => listener(event));
  let next = 100;
  const db: QueryDb = {
    async openQuery(conn) {
      recorded.opened.push(conn);
      return next++;
    },
    async runQuery(query, run, units, lim) {
      recorded.runs.push({ query, run, units, limits: lim });
      behaviour.onRun?.(emit, query, run);
      return behaviour.summary ?? { status: 'done', ms: 5 };
    },
    async cancelQuery(query) {
      recorded.cancelled.push(query);
    },
    async queryRows(query, set, start, count) {
      recorded.rows.push({ query, set, start, count });
      return behaviour.rows ?? [];
    },
    async closeQuery(query) {
      recorded.closed.push(query);
    },
    onQueryEvent(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
  return { db, recorded, emit };
}

const columns = (set: number, statement: number, ...names: string[]): QueryEvent =>
  ({ kind: 'columns', statement, set, columns: names.map((name): ColumnInfo => ({ name, type: 'text', nullable: true, isKey: false, kind: 'text' })) });

test('the sets of the run are collected, and the rows of one are read through the same connection', async () => {
  const { db, recorded } = fakeDb({
    onRun: (emit, query, run) => {
      emit({ event: 'query', query, run, data: columns(0, 0, 'id', 'name') });
      emit({ event: 'query', query, run, data: { kind: 'set-done', set: 0, rows: 3, truncated: 'rows' } });
      emit({ event: 'query', query, run, data: columns(1, 1, 'total') });
      emit({ event: 'query', query, run, data: { kind: 'set-done', set: 1, rows: 0 } });
    },
    rows: [['1', 'a']],
  });
  const seen = await withRun(db, 'conn', ['select 1', 'select 2'], limits, undefined, async (run) => {
    assert.deepEqual(run.summary, { status: 'done', ms: 5 });
    assert.equal(run.timedOut, false);
    assert.deepEqual(run.sets, [
      { id: 0, statement: 0, columns: ['id', 'name'], rows: 3, truncated: 'rows' },
      { id: 1, statement: 1, columns: ['total'], rows: 0, truncated: undefined },
    ]);
    assert.deepEqual(await run.rows(run.sets[0]), [['1', 'a']]);
    return 'done';
  });
  assert.equal(seen, 'done');
  assert.deepEqual(recorded.opened, ['conn']);
  assert.deepEqual(recorded.runs[0].units, ['select 1', 'select 2']);
  assert.deepEqual(recorded.runs[0].limits, limits);
  assert.deepEqual(recorded.rows, [{ query: 100, set: 0, start: 0, count: 3 }]);
  assert.deepEqual(recorded.cancelled, []);
  assert.deepEqual(recorded.closed, [100]);
});

test('events of another query or another run are ignored', async () => {
  const { db } = fakeDb({
    onRun: (emit, query, run) => {
      emit({ event: 'query', query: query + 1, run, data: columns(0, 0, 'other query') });
      emit({ event: 'query', query, run: run + 1, data: columns(0, 0, 'other run') });
      emit({ event: 'query', query, run, data: { kind: 'message', statement: 0, text: 'notice', severity: 'info' } });
    },
  });
  await withRun(db, 'conn', ['select 1'], limits, undefined, async (run) => assert.deepEqual(run.sets, []));
});

test('the connection is closed even when the callback throws', async () => {
  const { db, recorded } = fakeDb();
  await assert.rejects(withRun(db, 'conn', ['select 1'], limits, undefined, async () => {
    throw new Error('the plan could not be read');
  }), /the plan could not be read/);
  assert.deepEqual(recorded.closed, [100]);
});

test('the time limit cancels the run, and the result says it did', async () => {
  const { db, recorded } = fakeDb();
  let release: (() => void) | undefined;
  db.runQuery = (query, run, units, lim) => {
    recorded.runs.push({ query, run, units, limits: lim });
    return new Promise<RunSummary>((resolve) => (release = () => resolve({ status: 'cancelled', ms: 9 })));
  };
  db.cancelQuery = async (query) => {
    recorded.cancelled.push(query);
    release?.();
  };
  const timedOut = await withRun(db, 'conn', ['select pg_sleep(10)'], limits, 5, async (run) => run.timedOut);
  assert.equal(timedOut, true);
  assert.deepEqual(recorded.cancelled, [100]);
  assert.deepEqual(recorded.closed, [100]);
});

test('the set of a statement is the last one it made, and none when it made none', () => {
  const sets = [
    { id: 0, statement: 0, columns: [], rows: 0 },
    { id: 1, statement: 1, columns: [], rows: 0 },
    { id: 2, statement: 1, columns: [], rows: 0 },
  ];
  assert.equal(setOf(sets, 1)?.id, 2);
  assert.equal(setOf(sets, 0)?.id, 0);
  assert.equal(setOf(sets, 2), undefined);
});
