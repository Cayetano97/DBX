import { RowBlock } from '../../src/shared/codec.ts';

export const WINDOW_ROWS = 256;
const WINDOW_SHIFT = 8;
const MAX_BLOCKS = 48;

interface Reply {
  id: number;
  buffer: ArrayBuffer;
}

// Window cache fed by a (synthetic) data worker; mirrors how the real worker -> webview path will behave.
export class WindowStore {
  readonly rowCount: number;
  requests = 0;
  onLoad: (windowIndex: number) => void = () => {};
  private readonly blocks = new Map<number, RowBlock>();
  private readonly inflight = new Map<number, Promise<void>>();
  private readonly waiters = new Map<number, (buffer: ArrayBuffer) => void>();
  private readonly worker: Worker;
  private readonly latency: number;
  private nextId = 1;
  private wanted: [number, number] = [0, 0];

  constructor(rowCount: number, latency: number, worker: Worker) {
    this.rowCount = rowCount;
    this.latency = latency;
    this.worker = worker;
    worker.onmessage = (e: MessageEvent<Reply>) => {
      this.waiters.get(e.data.id)?.(e.data.buffer);
      this.waiters.delete(e.data.id);
    };
  }

  hasWindow(w: number): boolean {
    return this.blocks.has(w);
  }

  getCell(row: number, col: number): string | null | undefined {
    const block = this.blocks.get(row >>> WINDOW_SHIFT);
    if (!block) return undefined;
    const local = row & (WINDOW_ROWS - 1);
    return local < block.rows ? block.get(local, col) : undefined;
  }

  // Visible range hint: fetch the windows around it, drop stale replies that fall outside the latest hint.
  request(first: number, last: number): void {
    const lastWindow = (this.rowCount - 1) >>> WINDOW_SHIFT;
    this.wanted = [Math.max(0, (first >>> WINDOW_SHIFT) - 1), Math.min(lastWindow, (last >>> WINDOW_SHIFT) + 1)];
    for (let w = this.wanted[0]; w <= this.wanted[1]; w++) void this.load(w, true);
  }

  ensure(first: number, last: number): Promise<void> {
    const loads: Promise<void>[] = [];
    for (let w = first >>> WINDOW_SHIFT; w <= last >>> WINDOW_SHIFT; w++) loads.push(this.load(w, false));
    return Promise.all(loads).then(() => undefined);
  }

  private load(w: number, dropIfStale: boolean): Promise<void> {
    if (this.blocks.has(w)) return Promise.resolve();
    const pending = this.inflight.get(w);
    if (pending) return pending;
    const start = w << WINDOW_SHIFT;
    const count = Math.min(WINDOW_ROWS, this.rowCount - start);
    const id = this.nextId++;
    this.requests++;
    const promise = new Promise<void>((resolve) => {
      this.waiters.set(id, (buffer) => {
        this.inflight.delete(w);
        if (!dropIfStale || (w >= this.wanted[0] && w <= this.wanted[1])) {
          this.blocks.set(w, new RowBlock(buffer));
          while (this.blocks.size > MAX_BLOCKS) this.blocks.delete(this.blocks.keys().next().value as number);
          this.onLoad(w);
        }
        resolve();
      });
      this.worker.postMessage({ id, start, count, latency: this.latency });
    });
    this.inflight.set(w, promise);
    return promise;
  }
}
