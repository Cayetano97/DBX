import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { encodeRows } from '../src/shared/codec.ts';
import { WINDOW_ROWS, WindowStore, type WindowReply } from '../src/webview/table/store.ts';

interface Request {
  start: number;
  count: number;
  resolve(rows?: number, extra?: Partial<WindowReply>): void;
  reject(error: Error): void;
}

// A fetcher the test drives by hand: every request waits until the test answers it.
function harness(overrides: Partial<ConstructorParameters<typeof WindowStore>[0]> = {}) {
  const requests: Request[] = [];
  const events = { changes: 0, windows: [] as [number, number][], errors: [] as string[] };
  let clock = 0;
  const store = new WindowStore({
    rowCount: 100_000,
    now: () => clock,
    fetch: (start, count) =>
      new Promise<WindowReply>((resolve, reject) => {
        requests.push({
          start,
          count,
          resolve: (rows = count, extra = {}) => {
            const data = Array.from({ length: rows }, (_, i) => [String(start + i), `x${start + i}`]);
            resolve({ buffer: encodeRows(data, 2), strategy: 'checkpoint', positioning: 'ready', queryMs: 1, ...extra });
          },
          reject,
        });
      }),
    onChange: () => events.changes++,
    onWindow: (start, rows) => events.windows.push([start, rows]),
    onError: (error) => events.errors.push(error.message),
    ...overrides,
  });
  const starts = () => requests.map((r) => r.start / WINDOW_ROWS);
  const answer = async (index: number, rows?: number, extra?: Partial<WindowReply>) => {
    requests[index].resolve(rows, extra);
    await Promise.resolve();
    await Promise.resolve();
  };
  return { store, requests, events, starts, answer, tick: (ms: number) => (clock += ms) };
}

test('loads what is on screen and the windows next to it, nearest first, two at a time', async () => {
  const h = harness();
  h.store.want(300, 340); // window 1, so 0..2 are wanted
  assert.deepEqual(h.starts(), [1, 0]);
  await h.answer(0);
  assert.deepEqual(h.starts(), [1, 0, 2], 'a free slot goes to the next window');
});

test('a row is undefined until its window arrives', async () => {
  const h = harness();
  h.store.want(0, 10);
  assert.equal(h.store.getCell(5, 0), undefined);
  await h.answer(0);
  assert.equal(h.store.getCell(5, 0), '5');
  assert.equal(h.store.getCell(5, 1), 'x5');
  assert.equal(h.events.changes, 1);
  assert.equal(h.store.has(5), true);
  assert.equal(h.store.has(5000), false);
});

test('asking again for what is loading or loaded sends nothing new', async () => {
  const h = harness();
  h.store.want(0, 10);
  h.store.want(0, 10);
  h.store.want(1, 11);
  assert.equal(h.requests.length, 2);
  await h.answer(0);
  await h.answer(1);
  h.store.want(0, 10);
  assert.equal(h.requests.length, 2);
});

test('after a jump only the new area is requested', async () => {
  const h = harness();
  h.store.want(0, 40);
  h.store.want(50_000, 50_040);
  assert.equal(h.requests.length, 2, 'the two in flight stay the only ones');
  await h.answer(0);
  await h.answer(1);
  assert.deepEqual(h.starts().slice(2), [195, 194], 'window 195 holds row 50 000; then its neighbour');
});

test('a scroll bar dragged across the table asks for where it stops, not for every place it passes', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const h = harness();
    h.store.want(0, 40);
    await h.answer(0);
    await h.answer(1);
    const before = h.requests.length;
    // one jump is served at once
    h.store.want(20_000, 20_040);
    assert.equal(h.requests.length, before + 2, 'the first jump is not held back');
    // the ones that follow within moments of each other are the same movement
    for (const row of [30_000, 40_000, 50_000, 60_000]) {
      h.tick(16);
      mock.timers.tick(16);
      h.store.want(row, row + 40);
    }
    assert.equal(h.requests.length, before + 2, 'nothing is asked for on the way');
    await h.answer(before); // an answer arriving meanwhile does not start one either
    await h.answer(before + 1);
    assert.equal(h.requests.length, before + 2);
    h.tick(50);
    mock.timers.tick(50);
    assert.deepEqual(h.starts().slice(before + 2), [234, 233], 'window 234 holds row 60 000; then its neighbour');
    // scrolling on from there is not a jump: served as before
    await h.answer(before + 2);
    await h.answer(before + 3);
    const settled = h.requests.length;
    h.tick(16);
    h.store.want(60_300, 60_340);
    assert.ok(h.requests.length > settled || h.store.has(60_300 + 256), 'the next window is asked for at once');
  } finally {
    mock.timers.reset();
  }
});

test('while windows are a sort of the whole table each, only what is on screen is read, not the windows next to it', async () => {
  const h = harness();
  h.store.want(300, 340); // window 1: 0, 1 and 2 are wanted
  assert.deepEqual(h.starts(), [1, 0]);
  await h.answer(0, undefined, { strategy: 'offset', queryMs: 9000 });
  assert.deepEqual(h.starts(), [1, 0], 'the slow answer: window 2 is not asked for');
  await h.answer(1, undefined, { strategy: 'offset', queryMs: 9000 });
  assert.deepEqual(h.starts(), [1, 0]);
  // a jump asks for the place it lands on and nothing around it
  h.store.want(20_000, 20_040);
  assert.deepEqual(h.starts().slice(2), [78], 'window 78 holds row 20 000: only that one');
  // fast answers (the order is written down: windows by position) bring the neighbours back
  await h.answer(2, undefined, { strategy: 'view', queryMs: 20 });
  assert.deepEqual(h.starts().slice(2), [78, 77, 79]);
});

test('after another sort or filter only what is on screen is read until an answer says windows are cheap', async () => {
  const h = harness();
  h.store.reset(100_000);
  h.store.want(300, 340);
  assert.deepEqual(h.starts(), [1], 'the window on screen, not its neighbours');
  await h.answer(0, undefined, { strategy: 'head', queryMs: 3 });
  assert.deepEqual(h.starts(), [1, 0, 2], 'a cheap answer: the neighbours are read ahead');
});

test('a window shorter than asked is reported so the grid can learn where the table ends', async () => {
  const h = harness();
  h.store.want(0, 10);
  await h.answer(0, 100);
  assert.deepEqual(h.events.windows, [[0, 100]]);
  assert.equal(h.store.getCell(99, 0), '99');
  assert.equal(h.store.getCell(100, 0), undefined, 'past the end of a short window');
});

test('a failed window is left alone until the retry delay has passed', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const h = harness({ retryAfterMs: 4000 });
    h.store.want(0, 10);
    h.requests[0].reject(new Error('permission denied'));
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(h.events.errors, ['permission denied']);
    const before = h.requests.length;
    h.store.want(0, 10);
    assert.equal(h.requests.length, before, 'not retried straight away');
    h.tick(4000);
    mock.timers.tick(4000);
    await Promise.resolve();
    assert.ok(h.requests.length > before, 'retried once the delay is over');
    assert.equal(h.requests.at(-1)!.start, 0);
  } finally {
    mock.timers.reset();
  }
});

test('invalidate drops the data and ignores answers that were already on their way', async () => {
  const h = harness();
  h.store.want(0, 10);
  await h.answer(0);
  assert.equal(h.store.getCell(0, 0), '0');
  h.store.invalidate();
  assert.equal(h.store.getCell(0, 0), undefined);
  h.store.want(0, 10);
  const fresh = h.requests.length;
  h.requests[1].resolve(); // from before the invalidation
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.store.getCell(256, 0), undefined, 'the stale answer is discarded');
  assert.ok(fresh >= 3);
});

test('windows far from the viewport are evicted first', async () => {
  const h = harness({ maxBlocks: 3, maxInflight: 1 });
  for (const w of [0, 1, 2, 3, 4, 5]) {
    h.store.want(w * WINDOW_ROWS, w * WINDOW_ROWS + 10);
    while (!h.store.has(w * WINDOW_ROWS)) {
      const index = h.requests.findIndex((r) => r.start === w * WINDOW_ROWS && !h.store.has(r.start));
      await h.answer(index >= 0 ? index : h.requests.length - 1);
    }
  }
  const kept = [0, 1, 2, 3, 4, 5].filter((w) => h.store.has(w * WINDOW_ROWS));
  assert.ok(kept.length <= 4, `kept ${kept.join(',')}`);
  assert.ok(kept.includes(5) && !kept.includes(0), `kept ${kept.join(',')}`);
});

test('ensure loads every window in a range and resolves when they are all there', async () => {
  const h = harness();
  const done = h.store.ensure(0, 3 * WINDOW_ROWS - 1);
  assert.equal(h.requests.length, 2, 'two at a time');
  await h.answer(0);
  await h.answer(1);
  await Promise.resolve();
  assert.equal(h.requests.length, 3);
  await h.answer(2);
  await done;
  assert.ok([0, 300, 700].every((row) => h.store.has(row)));
});

test('ensure keeps every window of a range longer than the cache until it is released', async () => {
  const windows = 200; // the cache keeps 64
  const store = new WindowStore({
    rowCount: 100_000,
    fetch: async (start, count) => ({ buffer: encodeRows(Array.from({ length: count }, (_, i) => [String(start + i)]), 1), strategy: '', positioning: '', queryMs: 0 }),
  });
  store.want(0, 40); // the viewport stays at the top while the rows are read
  const last = windows * WINDOW_ROWS - 1;
  const release = await store.ensure(0, last);
  let missing = 0;
  for (let r = 0; r <= last; r++) if (store.getCell(r, 0) !== String(r)) missing++;
  assert.equal(missing, 0, 'no row was dropped while the rest were loading');
  release();
  let kept = 0;
  for (let w = 0; w < windows; w++) if (store.has(w * WINDOW_ROWS)) kept++;
  assert.ok(kept <= 64, `the cache is back to its size once released (kept ${kept})`);
  assert.equal(store.getCell(10, 0), '10', 'what is on screen stays');
});

test('ensure fails, instead of handing back rows that are gone, when the data is thrown away meanwhile', async () => {
  const h = harness();
  const done = h.store.ensure(0, 10);
  h.store.invalidate();
  h.requests[0].resolve();
  await assert.rejects(done, /changed while/);
});

test('ensure rejects when a window cannot be read', async () => {
  const h = harness();
  const done = h.store.ensure(0, 10);
  h.requests[0].reject(new Error('boom'));
  await assert.rejects(done, /boom/);
});

test('windows that were loaded short are read again while a result keeps growing; their rows stay until the new copy arrives', async () => {
  const h = harness({ rowCount: 300 });
  h.store.want(0, 299); // windows 0 and 1
  await h.answer(0); // window 0: full
  await h.answer(1, 44); // window 1: short, the result has 300 rows so far... and more are coming
  assert.equal(h.store.getCell(256 + 43, 0), String(256 + 43));
  const before = h.requests.length;
  h.store.rowCount = 400;
  h.store.refreshPartial();
  assert.equal(h.requests.length, before + 1, 'only the short window is asked for again');
  assert.equal(h.requests[before].start, WINDOW_ROWS);
  assert.equal(h.store.getCell(256 + 43, 0), String(256 + 43), 'what was there is still drawn');
  assert.equal(h.store.getCell(256 + 60, 0), undefined, 'rows that are not there yet are not');
  await h.answer(before, 256); // the result grew past the end of that window
  assert.equal(h.store.getCell(256 + 60, 0), String(256 + 60));
  h.store.refreshPartial();
  assert.equal(h.requests.length, before + 1, 'a window that is full is left alone');
});
