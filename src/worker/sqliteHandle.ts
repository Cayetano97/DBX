import { getBundle, tr } from '../shared/translate.ts';
// One SQLite connection, kept in a thread of its own (sqliteWorker.ts). This is the side the data worker talks to: requests are
// queued and run one at a time, rows come back in batches, and Cancel is a flag the thread sees between rows. node:sqlite cannot be
// interrupted, so a statement that takes a long time to give its next row is stopped by abandoning its thread: the handle then opens
// a new one on the next request (what a session had set, its temporary tables and an open transaction, is gone with the old one).
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { Cell } from '../shared/codec.ts';
import type { Control, FromWorker, OpenParams, Param, RawValue, Request, StreamColumn, StreamEvent, StreamResult, WorkerError } from './sqliteProtocol.ts';

const activeWorkers = new Set<Worker>();

/** Hands a new language bundle to every open SQLite thread. */
export function setSqliteLanguage(bundle: Record<string, unknown> | undefined): void {
  for (const worker of activeWorkers) worker.postMessage({ type: 'language', l10n: bundle });
}

/** How long a thread that was asked to stop may take to do so before it is given up on. */
const GRACE_MS = 750;
/** How long a thread that is asked to close politely has. */
const CLOSE_MS = 1000;
/** Rows per message. */
const BATCH_ROWS = 2000;

/** The thread's file: next to this bundle when packaged, the source file when the tests run the TypeScript directly. */
function workerFile(): string | URL {
  if (typeof __dirname === 'string') return join(__dirname, 'sqliteWorker.js');
  return new URL('./sqliteWorker.ts', import.meta.url);
}

/** What SQLite said about a failure. */
export class SqliteError extends Error {
  code?: string;
  errcode?: number;
  errstr?: string;
}

/** A request that did not finish because its thread was given up on (Cancel, or closing the handle). */
export class Stopped extends Error {
  readonly stopped = true;
}

export const isStopped = (err: unknown): boolean => err instanceof Stopped;

const toError = (e: WorkerError): SqliteError => Object.assign(new SqliteError(e.message), { code: e.code, errcode: e.errcode, errstr: e.errstr });

type Without<T> = T extends unknown ? Omit<T, 'id'> : never;

export interface StreamHandlers {
  columns?(columns: StreamColumn[]): void;
  /** Takes a batch of rows; false says to stop (the rest is not wanted). A promise holds the thread back until it is kept: the next batch waits for the one that is slow to be taken. */
  rows(rows: Cell[][], classes?: (string | null)[]): boolean | void | Promise<boolean | void>;
}

interface Running {
  id: number;
  resolve(value: unknown): void;
  reject(err: unknown): void;
  onEvent?(event: StreamEvent): void;
}

export class SqliteHandle {
  /** How many times a thread was given up on and replaced. */
  resets = 0;
  private readonly params: OpenParams;
  private readonly flag = new Int32Array(new SharedArrayBuffer(4));
  private worker: Worker | undefined;
  private running: Running | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private nextId = 1;
  private closed = false;
  private grace: ReturnType<typeof setTimeout> | undefined;

  private constructor(params: OpenParams) {
    this.params = params;
  }

  /** Opens the database; rejects with what SQLite says when it cannot. */
  static async open(params: OpenParams): Promise<SqliteHandle & { version: string }> {
    const handle = new SqliteHandle(params);
    const version = await handle.enqueue(async () => (await handle.start()).version);
    return Object.assign(handle, { version });
  }

  /** Every row, as the cells the viewer shows. */
  async rows(sql: string, params: Param[] = []): Promise<(string | null)[][]> {
    return (await this.call<{ rows: Cell[][] }>({ op: 'rows', sql, params, raw: false })).rows;
  }

  /** Every row as the driver reads it (a key that was read is bound back as it was). */
  async rawRows(sql: string, params: Param[] = []): Promise<RawValue[][]> {
    return (await this.call<{ rows: RawValue[][] }>({ op: 'rows', sql, params, raw: true })).rows;
  }

  /** Runs a statement for what it does; says how many rows it changed. */
  async run(sql: string, params: Param[] = []): Promise<number> {
    return (await this.call<{ changes: number }>({ op: 'run', sql, params })).changes;
  }

  /** One statement, its rows handed over as they are read. A failure while reading rejects after the rows that came before it were handed over. */
  async stream(sql: string, params: Param[], handlers: StreamHandlers, batchRows = BATCH_ROWS): Promise<StreamResult> {
    let failure: unknown;
    const result = await this.call<StreamResult>({ op: 'stream', sql, params, batchRows }, (event) => {
      if (event.event === 'columns') return handlers.columns?.(event.columns);
      // the thread goes on a batch or two ahead; it waits when the batches are not taken
      const taken = (verdict: boolean | void): void => {
        if (verdict === false) this.cancel();
        else this.worker?.postMessage({ type: 'ack' } satisfies Control);
      };
      const failed = (err: unknown): void => {
        failure = err;
        this.cancel();
      };
      try {
        const verdict = handlers.rows(event.rows, event.classes);
        if (verdict instanceof Promise) verdict.then(taken, failed);
        else taken(verdict);
      } catch (err) {
        failed(err);
      }
    });
    if (failure) throw failure;
    return result;
  }

  /** Asks what is running to stop: at the next row if it is reading rows, otherwise by giving its thread up. Harmless when nothing runs. */
  cancel(): void {
    const running = this.running;
    if (!running || !this.worker) return;
    Atomics.store(this.flag, 0, 1);
    this.worker.postMessage({ type: 'cancel' } satisfies Control);
    clearTimeout(this.grace);
    this.grace = setTimeout(() => {
      if (this.running === running) this.abandon(tr('The statement was stopped.'));
    }, GRACE_MS);
  }

  /** Gives the thread up now, whatever it is doing (the next request starts a new one). */
  interrupt(): void {
    this.abandon(tr('The statement was stopped.'));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const worker = this.worker;
    if (!worker) return;
    if (this.running) return this.abandon(tr('The connection was closed.'));
    try {
      await Promise.race([this.send(worker, { op: 'close' }), new Promise((resolve) => setTimeout(resolve, CLOSE_MS))]);
    } catch {
      // the thread goes either way
    }
    this.worker = undefined;
    await worker.terminate();
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job);
    this.tail = result.catch(() => {});
    return result;
  }

  private call<T>(request: Without<Request>, onEvent?: (event: StreamEvent) => void): Promise<T> {
    return this.enqueue(async () => {
      if (this.closed) throw new Error(tr('The connection is closed.'));
      const worker = this.worker ?? (await this.start()).worker;
      Atomics.store(this.flag, 0, 0);
      return this.send(worker, request, onEvent) as Promise<T>;
    });
  }

  /** A thread with the database open (a new one after the last was given up on). */
  private async start(): Promise<{ worker: Worker; version: string }> {
    const l10n = getBundle();
    const worker = new Worker(workerFile(), { workerData: { flag: this.flag.buffer, ...(l10n ? { l10n } : {}) }, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    activeWorkers.add(worker);
    worker.on('exit', () => activeWorkers.delete(worker));
    worker.unref();
    this.worker = worker;
    worker.on('message', (message: FromWorker) => {
      const running = this.running;
      if (worker !== this.worker || !running || message.id !== running.id) return;
      if ('event' in message) return running.onEvent?.(message);
      this.finish(worker, running);
      if (message.ok) running.resolve(message.result);
      else running.reject(toError(message.error));
    });
    worker.on('error', (err) => {
      if (worker === this.worker) this.lose(worker, err);
    });
    worker.on('exit', () => {
      if (worker === this.worker) this.lose(worker, new Error(tr('The SQLite thread ended unexpectedly.')));
    });
    try {
      const { version } = (await this.send(worker, { op: 'open', ...this.params })) as { version: string };
      return { worker, version };
    } catch (err) {
      this.abandon('');
      throw err;
    }
  }

  private send(worker: Worker, request: Without<Request>, onEvent?: (event: StreamEvent) => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.running = { id, resolve, reject, onEvent };
      // a thread that is not waited for does not keep the process alive; one that is, does
      worker.ref();
      worker.postMessage({ ...request, id });
    });
  }

  private finish(worker: Worker, running: Running): void {
    if (this.running === running) this.running = undefined;
    clearTimeout(this.grace);
    worker.unref();
  }

  /** The thread went away by itself: what was waiting for it hears so, and the next request starts another. */
  private lose(worker: Worker, err: Error): void {
    const running = this.running;
    this.worker = undefined;
    this.running = undefined;
    clearTimeout(this.grace);
    void worker.terminate();
    running?.reject(err);
  }

  private abandon(reason: string): void {
    const worker = this.worker;
    if (!worker) return;
    const running = this.running;
    this.worker = undefined;
    this.running = undefined;
    clearTimeout(this.grace);
    // (a thread that is in the middle of a statement ends when the statement does: all that can be done is to stop listening to it)
    void worker.terminate();
    this.resets++;
    running?.reject(new Stopped(reason));
  }
}
