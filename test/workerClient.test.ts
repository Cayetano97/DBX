import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkerClient, WorkerError } from '../src/core/workerClient.ts';
import type { CallName } from '../src/worker/protocol.ts';

// A worker that plays the other side of the calls the tests make: it answers, fails, reports and exits on demand.
const script = `
const { parentPort, threadId, workerData } = require('node:worker_threads');
let bundle = workerData && workerData.l10n;
parentPort.on('message', (message) => {
  switch (message.type) {
    case 'echo':
      parentPort.postMessage({ id: message.id, ok: true, result: { value: message.value, thread: threadId } });
      break;
    case 'boom':
      parentPort.postMessage({ id: message.id, ok: false, error: 'the server said no', kind: 'query', code: '42P01' });
      break;
    case 'event':
      parentPort.postMessage({ event: 'query', query: 1, run: 2, data: { kind: 'message', statement: 0, text: 'hello', severity: 'info' } });
      parentPort.postMessage({ id: message.id, ok: true, result: null });
      break;
    case 'late':
      setTimeout(() => parentPort.postMessage({ id: message.id, ok: true, result: 'late' }), 25);
      break;
    case 'crash':
      process.exit(7);
      break;
    case '__language':
      bundle = message.l10n;
      break;
    case 'lang':
      parentPort.postMessage({ id: message.id, ok: true, result: bundle ? bundle['Hello {0}'] : null });
      break;
    // anything else is left unanswered, as a query that is still running
  }
});
`;

async function withClient<T>(use: (client: WorkerClient, exits: string[]) => Promise<T>, bundle?: Record<string, unknown>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'dbx-worker-'));
  const workerPath = join(dir, 'worker.cjs');
  await writeFile(workerPath, script);
  const exits: string[] = [];
  const client = new WorkerClient(workerPath, (reason) => exits.push(reason), undefined, bundle);
  try {
    return await use(client, exits);
  } finally {
    await client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

const call = <T>(client: WorkerClient, type: string, params: Record<string, unknown> = {}): Promise<T> => client.call(type as CallName, params as never) as Promise<T>;

test('calls are answered by one worker, which is started on first use and then reused', async () => {
  await withClient(async (client) => {
    const first = await call<{ value: number; thread: number }>(client, 'echo', { value: 1 });
    const second = await call<{ value: number; thread: number }>(client, 'echo', { value: 2 });
    assert.deepEqual(first.value, 1);
    assert.deepEqual(second.value, 2);
    assert.equal(first.thread, second.thread);
  });
});

test('answers are matched to their call, even when a later one comes first', async () => {
  await withClient(async (client) => {
    const order: string[] = [];
    const late = call<string>(client, 'late').then((value) => (order.push('late'), value));
    const fast = call<{ value: string }>(client, 'echo', { value: 'fast' }).then((answer) => (order.push('fast'), answer.value));
    assert.equal(await fast, 'fast');
    assert.equal(await late, 'late');
    assert.deepEqual(order, ['fast', 'late']);
  });
});

test('a failed answer rejects with what the worker said it was', async () => {
  await withClient(async (client) => {
    await assert.rejects(call(client, 'boom'), (err: unknown) => {
      assert.ok(err instanceof WorkerError);
      assert.equal(err.message, 'the server said no');
      assert.equal(err.kind, 'query');
      assert.equal(err.code, '42P01');
      return true;
    });
  });
});

test('what the worker reports reaches the listeners, and stops when they let go', async () => {
  await withClient(async (client) => {
    const events: string[] = [];
    const stop = client.onEvent((event) => events.push(event.event));
    await call(client, 'event');
    assert.deepEqual(events, ['query']);
    stop();
    await call(client, 'event');
    assert.deepEqual(events, ['query']);
  });
});

test('parameters called id or type are refused before anything is sent', async () => {
  await withClient(async (client, exits) => {
    await assert.rejects(call(client, 'echo', { id: 5 }), /cannot be called id or type/);
    await assert.rejects(call(client, 'echo', { type: 'echo' }), /cannot be called id or type/);
    assert.deepEqual(exits, []);
  });
});

test('a crash rejects what was waiting, says why, and the next call starts a new worker', async () => {
  await withClient(async (client, exits) => {
    const before = await call<{ thread: number }>(client, 'echo', { value: 'before' });
    const crashed = call(client, 'crash');
    await assert.rejects(crashed, /exited with code 7/);
    assert.deepEqual(exits, ['Data worker exited with code 7']);
    const after = await call<{ thread: number }>(client, 'echo', { value: 'after' });
    assert.notEqual(after.thread, before.thread);
  });
});

test('dispose rejects what is pending and stops the worker', async () => {
  await withClient(async (client) => {
    const pending = call(client, 'never-answered');
    const rejected = assert.rejects(pending, /Data worker was disposed/);
    await client.dispose();
    await rejected;
  });
});

test('the language bundle reaches the worker and setLanguage updates a running one', async () => {
  await withClient(async (client) => {
    assert.equal(await call<string | null>(client, 'lang'), 'Hola {0}');
    client.setLanguage({ 'Hello {0}': 'Hallo {0}' });
    assert.equal(await call<string | null>(client, 'lang'), 'Hallo {0}');
    client.setLanguage(undefined);
    assert.equal(await call<string | null>(client, 'lang'), null);
  }, { 'Hello {0}': 'Hola {0}' });
});
