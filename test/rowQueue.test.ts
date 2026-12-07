import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdaptiveBatch, RowQueue, rowChars } from '../src/worker/rowQueue.ts';

const collect = async <T>(queue: RowQueue<T>): Promise<T[][]> => {
  const batches: T[][] = [];
  for await (const batch of queue) batches.push(batch);
  return batches;
};

test('rows come out in batches, in order, and the last batch is whatever is left', async () => {
  const queue = new RowQueue<number>(3, 100, 10, { pause() {}, resume() {} });
  const reading = collect(queue);
  for (let i = 1; i <= 8; i++) queue.push(i);
  queue.end();
  assert.deepEqual(await reading, [[1, 2, 3], [4, 5, 6], [7, 8]]);
});

test('a reader that is waiting is woken by the rows', async () => {
  const queue = new RowQueue<number>(2, 100, 10, { pause() {}, resume() {} });
  const reading = collect(queue);
  await new Promise((resolve) => setTimeout(resolve, 5));
  queue.push(1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  queue.push(2);
  queue.end();
  assert.deepEqual(await reading, [[1, 2]]);
});

test('the producer is told to stop when too many are waiting, and to go on when they are taken', async () => {
  const events: string[] = [];
  const queue = new RowQueue<number>(10, 30, 10, { pause: () => events.push('pause'), resume: () => events.push('resume') });
  for (let i = 0; i < 29; i++) queue.push(i);
  assert.deepEqual(events, []);
  queue.push(29);
  assert.deepEqual(events, ['pause']);
  for (let i = 30; i < 35; i++) queue.push(i);
  assert.deepEqual(events, ['pause'], 'it is told once');
  const reader = queue[Symbol.asyncIterator]();
  assert.equal((await reader.next()).value?.length, 10); // 25 left
  assert.deepEqual(events, ['pause']);
  assert.equal((await reader.next()).value?.length, 10); // 15 left
  assert.deepEqual(events, ['pause']);
  assert.equal((await reader.next()).value?.length, 10); // 5 left: below the low mark
  assert.deepEqual(events, ['pause', 'resume']);
  queue.end();
  assert.equal((await reader.next()).value?.length, 5);
  assert.equal((await reader.next()).done, true);
});

test('an error is thrown once the rows that came before it have been read', async () => {
  const queue = new RowQueue<number>(2, 100, 10, { pause() {}, resume() {} });
  queue.push(1);
  queue.push(2);
  queue.push(3);
  queue.end(new Error('the server went away'));
  const seen: number[][] = [];
  await assert.rejects(async () => {
    for await (const batch of queue) seen.push(batch);
  }, /the server went away/);
  assert.deepEqual(seen, [[1, 2], [3]]);
});

test('nothing at all', async () => {
  const queue = new RowQueue<number>(5, 10, 2, { pause() {}, resume() {} });
  queue.end();
  assert.deepEqual(await collect(queue), []);
  const failing = new RowQueue<number>(5, 10, 2, { pause() {}, resume() {} });
  failing.end(new Error('no'));
  await assert.rejects(() => collect(failing), /no/);
});

test('heavy rows make the producer wait and make smaller batches, whatever their number', async () => {
  const events: string[] = [];
  const queue = new RowQueue<string>(1000, 100_000, 10, { pause: () => events.push('pause'), resume: () => events.push('resume') }, { pause: 1000, batch: 250 });
  for (let i = 0; i < 3; i++) queue.push('x'.repeat(100), 100);
  assert.deepEqual(events, []);
  for (let i = 0; i < 7; i++) queue.push('x'.repeat(100), 100);
  assert.deepEqual(events, ['pause'], '1,000 characters are waiting: ten rows of a hundred, far under the limit in rows');
  const reader = queue[Symbol.asyncIterator]();
  assert.equal((await reader.next()).value?.length, 3, 'a batch is taken at 250 characters: three rows');
  assert.deepEqual(events, ['pause'], 'seven rows (700 characters) are still waiting');
  assert.equal((await reader.next()).value?.length, 3);
  assert.equal((await reader.next()).value?.length, 3);
  assert.deepEqual(events, ['pause', 'resume'], 'it goes on when what waits is a quarter of the limit or less');
  queue.end();
  assert.equal((await reader.next()).value?.length, 1);
});

test('a row heavier than a batch is a batch of its own, never none', async () => {
  const queue = new RowQueue<string>(1000, 100_000, 10, { pause() {}, resume() {} }, { pause: 1000, batch: 250 });
  queue.push('big', 5000);
  queue.push('small', 1);
  queue.end();
  assert.deepEqual(await collect(queue), [['big'], ['small']]);
});

test('without limits in characters the queue works as it did, whatever weight rows are pushed with', async () => {
  const queue = new RowQueue<number>(3, 100, 10, { pause() {}, resume() {} });
  const reading = collect(queue);
  for (let i = 1; i <= 7; i++) queue.push(i, 1e9);
  queue.end();
  assert.deepEqual(await reading, [[1, 2, 3], [4, 5, 6], [7]]);
});

test('rowChars counts the text of a row, and nothing else', () => {
  assert.equal(rowChars(['abc', null, 12, 'de', undefined]), 5);
});

test('a cursor is asked for as many rows as make about the target of text, between 16 and the most', () => {
  const batch = new AdaptiveBatch(5000, 4_000_000, 1000);
  assert.equal(batch.rows, 1000, 'the first batch before anything is known');
  batch.saw([['a', 'b'], ['c', 'd']]);
  assert.equal(batch.rows, 5000, 'small rows: the most');
  batch.saw([['x'.repeat(1_000_000)], ['y'.repeat(1_000_000)]]);
  assert.equal(batch.rows, 16, 'rows of a megabyte: the fewest');
  batch.saw([['x'.repeat(40_000)]]);
  assert.equal(batch.rows, 100, '4,000,000 / 40,000');
  batch.saw([]);
  assert.equal(batch.rows, 100, 'an empty batch tells nothing');
});
