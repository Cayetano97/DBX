import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ago, HistoryStore, MAX_STORED_SQL, MAX_STORED_TOTAL, type HistoryEntry, type KeyValueStorage } from '../src/sql/history.ts';

function storage(initial: Record<string, unknown> = {}): KeyValueStorage & { data: Record<string, unknown> } {
  const data = initial;
  return {
    data,
    get: <T>(key: string, fallback: T): T => (key in data ? (data[key] as T) : fallback),
    update: (key, value) => {
      data[key] = structuredClone(value);
      return Promise.resolve();
    },
  };
}

const entry = (sql: string, extra: Partial<Omit<HistoryEntry, 'id'>> = {}): Omit<HistoryEntry, 'id'> => ({
  at: 1000,
  conn: 'c1',
  connName: 'Local',
  engine: 'pg',
  sql,
  status: 'done',
  ms: 5,
  ...extra,
});

test('what was run comes back newest first and survives a restart', async () => {
  const kv = storage();
  const history = new HistoryStore(kv, () => 100);
  await history.add(entry('select 1'));
  await history.add(entry('select 2', { at: 2000 }));
  assert.deepEqual(history.all().map((e) => e.sql), ['select 2', 'select 1']);
  const again = new HistoryStore(kv, () => 100);
  assert.deepEqual(again.all().map((e) => e.sql), ['select 2', 'select 1']);
});

test('the same text on the same connection as the last run only updates it', async () => {
  const history = new HistoryStore(storage(), () => 100);
  await history.add(entry('select 1', { ms: 5 }));
  await history.add(entry('select 1', { ms: 9, at: 5000 }));
  assert.equal(history.all().length, 1);
  assert.equal(history.all()[0].ms, 9);
  assert.equal(history.all()[0].at, 5000);
  await history.add(entry('select 1', { conn: 'c2' }));
  assert.equal(history.all().length, 2, 'another connection is another entry');
  await history.add(entry('select 2'));
  await history.add(entry('select 1'));
  assert.equal(history.all().length, 4, 'only the last run is folded in');
});

test('the oldest entries go when there are more than the limit; zero keeps nothing', async () => {
  const history = new HistoryStore(storage(), () => 3);
  for (let i = 0; i < 5; i++) await history.add(entry(`select ${i}`));
  assert.deepEqual(history.all().map((e) => e.sql), ['select 4', 'select 3', 'select 2']);
  const off = new HistoryStore(storage(), () => 0);
  await off.add(entry('select 1'));
  assert.equal(off.all().length, 0);
});

test('lowering the limit trims what is kept', async () => {
  let limit = 10;
  const kv = storage();
  const history = new HistoryStore(kv, () => limit);
  for (let i = 0; i < 6; i++) await history.add(entry(`select ${i}`));
  limit = 2;
  await history.trim();
  assert.equal(history.all().length, 2);
  assert.equal((kv.data['dbx.sql.history'] as unknown[]).length, 2);
});

test('entries can be removed one by one or all at once', async () => {
  const history = new HistoryStore(storage(), () => 10);
  await history.add(entry('select 1'));
  await history.add(entry('select 2'));
  const [newest] = history.all();
  await history.remove(newest.id);
  assert.deepEqual(history.all().map((e) => e.sql), ['select 1']);
  await history.clear();
  assert.equal(history.all().length, 0);
});

test('ids keep growing, and a huge script is stored cut', async () => {
  const history = new HistoryStore(storage(), () => 10);
  await history.add(entry('select 1'));
  await history.add(entry('select 2'));
  const [b, a] = history.all();
  assert.ok(b.id > a.id);
  await history.add(entry('x'.repeat(MAX_STORED_SQL + 500)));
  assert.equal(history.all()[0].sql.length, MAX_STORED_SQL);
});

test('all the text kept stays under a total, oldest entries first, and the newest is always kept', async () => {
  const history = new HistoryStore(storage(), () => 500);
  const big = 'x'.repeat(MAX_STORED_SQL - 10);
  for (let i = 0; i < 80; i++) await history.add(entry(`${big}${i}`));
  const total = history.all().reduce((sum, e) => sum + e.sql.length, 0);
  assert.ok(total <= MAX_STORED_TOTAL + MAX_STORED_SQL, `kept ${total} characters`);
  assert.ok(history.all().length >= 40 && history.all().length < 80, `${history.all().length} entries`);
  assert.ok(history.all()[0].sql.endsWith('79'), 'the newest is first');
  const small = new HistoryStore(storage(), () => 500);
  for (let i = 0; i < 500; i++) await small.add(entry(`select ${i}`));
  assert.equal(small.all().length, 500, 'a long list of short queries is kept whole');
});

test('how long ago, in the fewest words', () => {
  const now = Date.UTC(2026, 9, 16, 12, 0, 0);
  const at = (secondsAgo: number) => ago(now - secondsAgo * 1000, now);
  assert.equal(at(5), 'just now');
  assert.equal(at(120), '2 min ago');
  assert.equal(at(3 * 3600), '3 h ago');
  assert.equal(at(30 * 3600), 'yesterday');
  assert.equal(at(3 * 86400), '3 days ago');
  assert.match(at(20 * 86400), /Sep/);
});
