import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AUTO_COUNT_LIMIT, GROW_STEP, PROBE_LIMIT, PROVISIONAL_ROWS, RowCounter } from '../src/webview/table/counter.ts';

const W = 256;

test('a big estimate is shown at once and trusted', () => {
  const counter = new RowCounter(10_000_000);
  assert.deepEqual(counter.state, { value: 10_000_000, exact: false });
  assert.equal(counter.initialRequest(), undefined);
});

test('a missing, zero or small estimate is checked with a bounded count', () => {
  for (const estimate of [null, 0, 500, 99_999]) {
    const counter = new RowCounter(estimate);
    assert.deepEqual(counter.initialRequest(), { limit: PROBE_LIMIT }, String(estimate));
  }
  assert.deepEqual(new RowCounter(null).state, { value: PROVISIONAL_ROWS, exact: false }, 'enough rows to ask for the first window');
  assert.deepEqual(new RowCounter(500).state, { value: 500, exact: false });
});

test('counts: an exact one settles it, a bounded one only raises the floor', () => {
  const counter = new RowCounter(null);
  assert.equal(counter.counted({ count: PROBE_LIMIT, exact: false }), true);
  assert.deepEqual(counter.state, { value: PROBE_LIMIT, exact: false });
  assert.equal(counter.counted({ count: 10, exact: false }), false, 'a bounded count never lowers it');
  assert.equal(counter.counted({ count: 123_456, exact: true }), true);
  assert.deepEqual(counter.state, { value: 123_456, exact: true });
  assert.equal(counter.counted({ count: PROBE_LIMIT, exact: false }), false, 'a late bounded probe does not undo an exact count');
  assert.equal(counter.counted({ count: 123_456, exact: true }), false, 'same number again changes nothing');
});

test('a short window says where the table ends', () => {
  const counter = new RowCounter(null);
  assert.deepEqual(counter.window(0, 40, W), { changed: true });
  assert.deepEqual(counter.state, { value: 40, exact: true });
  const empty = new RowCounter(null);
  assert.deepEqual(empty.window(0, 0, W), { changed: true });
  assert.deepEqual(empty.state, { value: 0, exact: true }, 'an empty table');
  const tail = new RowCounter(1_000_000);
  tail.window(399_872, 128, W);
  assert.deepEqual(tail.state, { value: 400_000, exact: true }, 'the estimate was too high');
});

test('windows in the middle leave a good estimate alone', () => {
  const counter = new RowCounter(10_000_000);
  assert.deepEqual(counter.window(0, W, W), { changed: false });
  assert.deepEqual(counter.window(5_000_000, W, W), { changed: false });
  assert.deepEqual(counter.state, { value: 10_000_000, exact: false });
});

test('a full window at the believed end means there is more, and asks for the real count', () => {
  const counter = new RowCounter(1000); // small estimate, probe pending
  const outcome = counter.window(768, W, W); // rows 768..1023: past the estimate
  assert.equal(outcome.changed, true);
  assert.deepEqual(outcome.request, { limit: AUTO_COUNT_LIMIT });
  assert.deepEqual(counter.state, { value: 768 + W + GROW_STEP, exact: false });
  const provisional = new RowCounter(null);
  provisional.window(0, W, W);
  assert.equal(provisional.state.value, W + GROW_STEP, 'a first full window of an unknown table also opens it up');
});

test('a window past the end caps the table and asks for the real count', () => {
  const counter = new RowCounter(1_000_000);
  const outcome = counter.window(900_096, 0, W);
  assert.deepEqual(counter.state, { value: 900_096, exact: false });
  assert.deepEqual(outcome, { changed: true, request: { limit: AUTO_COUNT_LIMIT } });
});

test('once exact, windows no longer change anything', () => {
  const counter = new RowCounter(null);
  counter.counted({ count: 5000, exact: true });
  assert.deepEqual(counter.window(4864, 136, W), { changed: false });
  assert.deepEqual(counter.window(4864, W, W), { changed: false });
  assert.deepEqual(counter.state, { value: 5000, exact: true });
});
