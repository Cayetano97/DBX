import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CANCELLED, untilCancelled, type Cancellation } from '../src/core/untilCancelled.ts';

function token(cancelled = false) {
  const listeners = new Set<() => void>();
  const source: Cancellation & { cancel(): void; listening(): number } = {
    isCancellationRequested: cancelled,
    onCancellationRequested(listener) {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    },
    cancel() {
      (source as { isCancellationRequested: boolean }).isCancellationRequested = true;
      for (const listener of [...listeners]) listener();
    },
    listening: () => listeners.size,
  };
  return source;
}

test('gives the task\'s value when it finishes first', async () => {
  const source = token();
  assert.equal(await untilCancelled(Promise.resolve('16.2'), source), '16.2');
  assert.equal(source.listening(), 0);
});

test('passes the task\'s failure on', async () => {
  await assert.rejects(untilCancelled(Promise.reject(new Error('refused')), token()), /refused/);
});

test('gives up at once when cancelled while the task is still waiting', async () => {
  const source = token();
  const waiting = untilCancelled(new Promise<string>(() => {}), source);
  source.cancel();
  assert.equal(await waiting, CANCELLED);
  assert.equal(source.listening(), 0);
});

test('a task that fails after the cancel does not surface', async () => {
  const source = token();
  let fail: (err: Error) => void = () => {};
  const waiting = untilCancelled(new Promise<string>((_, reject) => (fail = reject)), source);
  source.cancel();
  assert.equal(await waiting, CANCELLED);
  fail(new Error('timeout expired'));
  await new Promise((resolve) => setImmediate(resolve));
});

test('a token that is already cancelled does not wait', async () => {
  assert.equal(await untilCancelled(Promise.reject(new Error('late')), token(true)), CANCELLED);
});
