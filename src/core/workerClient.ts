import { Worker } from 'node:worker_threads';
import type { CallName, Calls, ErrorKind, WorkerEvent, WorkerMessage, WorkerRequest } from '../worker/protocol.ts';

export class WorkerError extends Error {
  readonly kind: ErrorKind;
  readonly code?: string;

  constructor(message: string, kind: ErrorKind, code?: string) {
    super(message);
    this.name = 'WorkerError';
    this.kind = kind;
    this.code = code;
  }
}

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

// Typed RPC to the data worker. The worker starts on first use (a thread and its 2 MB bundle: 25 to 50 ms warm, more from a cold disk) and restarts after a crash.
export class WorkerClient {
  private readonly workerPath: string;
  private readonly onExit: (reason: string) => void;
  private readonly compileCacheDir: string | undefined;
  private bundle: Record<string, unknown> | undefined;
  private worker: Worker | undefined;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(event: WorkerEvent) => void>();
  private nextId = 1;

  /** `compileCacheDir`: where the worker keeps what V8 compiled of its 2 MB bundle, so that the next start does not compile it again. */
  constructor(workerPath: string, onExit: (reason: string) => void = () => {}, compileCacheDir?: string, bundle?: Record<string, unknown>) {
    this.workerPath = workerPath;
    this.onExit = onExit;
    this.compileCacheDir = compileCacheDir;
    this.bundle = bundle;
  }

  /** Changes the language bundle the worker translates with; a running worker is told at once. */
  setLanguage(bundle: Record<string, unknown> | undefined): void {
    this.bundle = bundle;
    this.worker?.postMessage({ type: '__language', l10n: bundle });
  }

  call<K extends CallName>(type: K, params: Calls[K]['params']): Promise<Calls[K]['result']> {
    // The parameters are spread into the request next to its own `id` and `type`: one called like that would replace them, and
    // the answer would never be matched to the call.
    if ('id' in params || 'type' in params) return Promise.reject(new Error(`The parameters of ${type} cannot be called id or type`));
    const worker = this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (result: unknown) => void, reject });
      worker.postMessage({ id, type, ...params } as WorkerRequest);
    });
  }

  /** What the worker reports on its own (query progress), in the order it happened. Returns the way to stop listening. */
  onEvent(listener: (event: WorkerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  async dispose(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    this.fail(new Error('Data worker was disposed'));
    await worker?.terminate();
  }

  private start(): Worker {
    if (this.worker) return this.worker;
    const data = { ...(this.compileCacheDir ? { compileCacheDir: this.compileCacheDir } : {}), ...(this.bundle ? { l10n: this.bundle } : {}) };
    const worker = new Worker(this.workerPath, Object.keys(data).length > 0 ? { workerData: data } : undefined);
    this.worker = worker;
    worker.on('message', (message: WorkerMessage) => {
      if ('event' in message) {
        for (const listener of this.listeners) listener(message);
        return;
      }
      const response = message;
      const entry = this.pending.get(response.id);
      if (!entry) return;
      this.pending.delete(response.id);
      if (response.ok) entry.resolve(response.result);
      else entry.reject(new WorkerError(response.error, response.kind, response.code));
    });
    const exited = (reason: string) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      this.fail(new Error(reason));
      this.onExit(reason);
    };
    worker.on('error', (err) => exited(`Data worker crashed: ${err.message}`));
    worker.on('exit', (code) => exited(`Data worker exited with code ${code}`));
    return worker;
  }

  private fail(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }
}
