import { getBundle, tr } from '../shared/translate.ts';

const activeThreads = new Set<Worker>();

/** Hands a new language bundle to every open export worker thread. */
export function setExportLanguage(bundle: Record<string, unknown> | undefined): void {
  for (const worker of activeThreads) worker.postMessage({ type: '__language', l10n: bundle });
}
// Tables written side by side on more than one core. What decodes a row (a driver's own code, or the CSV writer) runs on one thread, so tables
// read on one thread take turns however many connections there are. A thread here is another copy of the data worker (the file that is
// running now): it is sent the connection and then one table at a time as an `exportJob` of its own, and tells how far it has got.
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ConnectionConfig, ExportJobResult, ExportJobSpec, WorkerEvent, WorkerResponse } from './protocol.ts';

/** What it takes to start threads: how to connect, and the file of the data worker (the bundle when packaged, the TypeScript in the tests). */
export interface ExportThreads {
  config: ConnectionConfig;
  file: string | URL;
}

/** The data worker's file: next to this bundle when packaged, the source file when the tests run the TypeScript directly. */
export function dataWorkerFile(): string | URL {
  if (typeof __dirname === 'string') return join(__dirname, 'dataWorker.js');
  return new URL('./dataWorker.ts', import.meta.url);
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/** One thread with the database open, taking one table at a time. */
export class ExportThread {
  private readonly worker: Worker;
  private nextId = 1;
  private nextJob = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<number, (rows: number, bytes: number) => void>();
  private connected: Promise<void> | undefined;
  private readonly config: ConnectionConfig;

  constructor(threads: ExportThreads) {
    this.config = threads.config;
    const l10n = getBundle();
    this.worker = new Worker(threads.file, { env: { ...process.env, NODE_NO_WARNINGS: '1' }, ...(l10n ? { workerData: { l10n } } : {}) });
    activeThreads.add(this.worker);
    this.worker.on('exit', () => activeThreads.delete(this.worker));
    this.worker.unref();
    this.worker.on('message', (m: WorkerResponse | WorkerEvent) => {
      if ('event' in m) {
        if (m.event === 'job') this.listeners.get(m.job)?.(m.rows, m.bytes);
        return;
      }
      const waiting = this.pending.get(m.id);
      if (!waiting) return;
      this.pending.delete(m.id);
      if (m.ok) waiting.resolve(m.result);
      else waiting.reject(new Error(m.error));
    });
    const lost = (err: Error): void => {
      for (const waiting of this.pending.values()) waiting.reject(err);
      this.pending.clear();
    };
    this.worker.on('error', lost);
    this.worker.on('exit', () => lost(new Error(tr('An export thread ended.'))));
  }

  private call(type: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, ...params });
    });
  }

  /** Writes the table `spec` names (one table, one file) and tells the rows and bytes written so far as it goes. */
  async run(spec: ExportJobSpec, onProgress: (rows: number, bytes: number) => void, signal: AbortSignal): Promise<ExportJobResult> {
    this.connected ??= this.call('connect', { conn: 'export', config: this.config }).then(() => undefined);
    await this.connected;
    const job = this.nextJob++;
    this.listeners.set(job, onProgress);
    const stop = (): void => void this.call('cancelExportJob', { job }).catch(() => undefined);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    try {
      return (await this.call('exportJob', { conn: 'export', job, spec })) as ExportJobResult;
    } finally {
      signal.removeEventListener('abort', stop);
      this.listeners.delete(job);
    }
  }

  async close(): Promise<void> {
    if (this.connected) await this.call('disconnect', { conn: 'export' }).catch(() => undefined);
    activeThreads.delete(this.worker);
    await this.worker.terminate();
  }
}
