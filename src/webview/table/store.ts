import { RowBlock } from '../../shared/codec.ts';

export const WINDOW_ROWS = 256;
const SHIFT = 8;
/** Jumps closer together than this are one movement (a dragged scroll bar moves every frame, 16 ms). */
const SETTLE_MS = 50;
/**
 * A window of this many milliseconds or more, read by OFFSET, is a sort of the whole table (an order nothing indexes, while the
 * server is still writing it down): the windows next to the screen are not read ahead then, because each of them costs as much and
 * they would queue up in front of whatever the next jump asks for.
 */
const SLOW_WINDOW_MS = 1500;

export interface WindowReply {
  buffer: ArrayBuffer;
  strategy: string;
  positioning: string;
  queryMs: number;
}

export type Fetcher = (start: number, count: number) => Promise<WindowReply>;

export interface StoreOptions {
  fetch: Fetcher;
  rowCount: number;
  /** Windows kept in memory, and the bytes they may take together; the ones farthest from the viewport go first. */
  maxBlocks?: number;
  maxBytes?: number;
  /** Requests on the wire at once. More would only queue up behind the data connection. */
  maxInflight?: number;
  /** A window that failed is left alone for this long, so a broken query is not hammered. */
  retryAfterMs?: number;
  now?: () => number;
  /** New data is available to draw. */
  onChange?: () => void;
  /** A window arrived: `rows` below WINDOW_ROWS means the table ends at `start + rows`. */
  onWindow?: (start: number, rows: number, reply: WindowReply) => void;
  onError?: (error: Error) => void;
}

interface Stored {
  block: RowBlock;
}

/**
 * Windows of rows fetched on demand. The grid says what is on screen (`want`); the store loads that and its
 * neighbours, never more than a couple of requests at a time, and drops whatever is far away.
 */
export class WindowStore {
  rowCount: number;
  private readonly fetcher: Fetcher;
  private readonly maxBlocks: number;
  private readonly maxBytes: number;
  private readonly maxInflight: number;
  private readonly retryAfterMs: number;
  private readonly now: () => number;
  private readonly options: StoreOptions;
  private readonly blocks = new Map<number, Stored>();
  private readonly inflight = new Map<number, Promise<void>>();
  private readonly failed = new Map<number, number>();
  /** Ranges of windows something is reading as a whole (`ensure`): not dropped, however far from the viewport. */
  private readonly holds = new Set<{ from: number; to: number }>();
  private bytes = 0;
  private generation = 0;
  private wanted: { from: number; to: number; center: number; coreFrom: number; coreTo: number } = { from: 0, to: -1, center: 0, coreFrom: 0, coreTo: -1 };
  /** The last windows were slow (see SLOW_WINDOW_MS): only what is on screen is read. */
  private frugal = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the viewport last jumped, and the wait for it to stop jumping (see `want`). */
  private jumpedAt = -Infinity;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: StoreOptions) {
    this.options = options;
    this.fetcher = options.fetch;
    this.rowCount = options.rowCount;
    this.maxBlocks = options.maxBlocks ?? 64;
    this.maxBytes = options.maxBytes ?? 48 * 1024 * 1024;
    this.maxInflight = options.maxInflight ?? 2;
    this.retryAfterMs = options.retryAfterMs ?? 4000;
    this.now = options.now ?? Date.now;
  }

  getCell(row: number, col: number): string | null | undefined {
    const stored = this.blocks.get(row >>> SHIFT);
    if (!stored) return undefined;
    const local = row & (WINDOW_ROWS - 1);
    return local < stored.block.rows ? stored.block.get(local, col) : undefined;
  }

  /** The window holding a row, once it is loaded. */
  has(row: number): boolean {
    return this.blocks.has(row >>> SHIFT);
  }

  /** Rows `first..last` are on screen: load them and the windows either side. */
  want(first: number, last: number): void {
    const lastWindow = Math.max(0, (Math.max(this.rowCount, last + 1) - 1) >>> SHIFT);
    const before = this.wanted;
    this.wanted = {
      from: Math.max(0, (first >>> SHIFT) - 1),
      to: Math.min(lastWindow, (last >>> SHIFT) + 1),
      center: (first + last) / 2 / WINDOW_ROWS,
      coreFrom: first >>> SHIFT,
      coreTo: Math.min(lastWindow, last >>> SHIFT),
    };
    // A jump lands somewhere else altogether. One is served at once (go to a row, Ctrl+End); one right after another is the
    // scroll bar being dragged across the table, and every place it passes would be a query whose rows nobody waits to see,
    // run ahead of the one for where it stops. Those wait until it has stopped.
    if (before.to >= before.from && (this.wanted.from > before.to || this.wanted.to < before.from)) {
      const now = this.now();
      const moving = now - this.jumpedAt < SETTLE_MS;
      this.jumpedAt = now;
      if (moving || this.settleTimer !== undefined) {
        clearTimeout(this.settleTimer);
        this.settleTimer = setTimeout(() => {
          this.settleTimer = undefined;
          this.pump();
        }, SETTLE_MS);
        return;
      }
    }
    this.pump();
  }

  /** Throws the data away (the table changed) but keeps the row count; windows reload as they are wanted. */
  invalidate(): void {
    this.generation++;
    this.blocks.clear();
    this.inflight.clear();
    this.failed.clear();
    this.bytes = 0;
    clearTimeout(this.retryTimer);
    this.pump();
  }

  /**
   * The rows are other rows now (another sort or filter): throws away what is loaded and what was wanted. Nothing is read until
   * the grid says what is on screen (`want`), so a place that is no longer there is not asked for.
   */
  reset(rowCount: number): void {
    this.rowCount = rowCount;
    this.generation++;
    this.blocks.clear();
    this.inflight.clear();
    this.failed.clear();
    this.bytes = 0;
    clearTimeout(this.retryTimer);
    clearTimeout(this.settleTimer);
    this.settleTimer = undefined;
    this.wanted = { from: 0, to: -1, center: 0, coreFrom: 0, coreTo: -1 };
    // Another sort or filter: what a window costs now is not known. Only what is on screen is read until one answer says it is
    // cheap (the next ones are then read ahead at once); an unindexed sort would otherwise start with three queries of the whole table.
    this.frugal = true;
  }

  /**
   * Reads again the windows that were loaded short, because the rows kept coming (a result still streaming): what is in
   * them stays on screen until the new copy arrives.
   */
  refreshPartial(): void {
    for (const [w, stored] of this.blocks) if (stored.block.rows < WINDOW_ROWS && !this.inflight.has(w)) void this.load(w, false);
  }

  /**
   * Loads every window that covers `first..last`, whether or not they are on screen (copy, delete, a cell's whole value), and
   * keeps them until the function it returns is called: they are far from the viewport, so without that the ones that came
   * first were dropped as the rest arrived and a long copy had empty rows in it. Read the rows, then call it.
   */
  async ensure(first: number, last: number): Promise<() => void> {
    const hold = { from: first >>> SHIFT, to: last >>> SHIFT };
    this.holds.add(hold);
    const release = (): void => {
      if (this.holds.delete(hold)) this.evict();
    };
    try {
      const generation = this.generation;
      const missing: number[] = [];
      for (let w = hold.from; w <= hold.to; w++) if (!this.blocks.has(w)) missing.push(w);
      for (let i = 0; i < missing.length; i += this.maxInflight) await Promise.all(missing.slice(i, i + this.maxInflight).map((w) => this.load(w, true)));
      // The data was thrown away meanwhile (a refresh, a save, another sort): what arrived after that was not kept.
      if (generation !== this.generation) throw new Error('The rows changed while they were being read. Try again.');
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  dispose(): void {
    this.generation++;
    clearTimeout(this.retryTimer);
    clearTimeout(this.settleTimer);
    this.settleTimer = undefined;
    this.blocks.clear();
    this.inflight.clear();
  }

  private pump(): void {
    if (this.settleTimer !== undefined) return; // still being dragged: what is asked for is where it stops
    const { center } = this.wanted;
    const from = this.frugal ? this.wanted.coreFrom : this.wanted.from;
    const to = this.frugal ? this.wanted.coreTo : this.wanted.to;
    const pending: number[] = [];
    for (let w = from; w <= to; w++) {
      if (this.blocks.has(w) || this.inflight.has(w)) continue;
      const failedAt = this.failed.get(w);
      if (failedAt !== undefined && this.now() - failedAt < this.retryAfterMs) continue;
      pending.push(w);
    }
    pending.sort((a, b) => Math.abs(a + 0.5 - center) - Math.abs(b + 0.5 - center));
    for (const w of pending) {
      if (this.inflight.size >= this.maxInflight) break;
      void this.load(w, false);
    }
  }

  private load(w: number, throwOnError: boolean): Promise<void> {
    const pending = this.inflight.get(w);
    if (pending) return pending;
    const generation = this.generation;
    const promise = this.fetcher(w << SHIFT, WINDOW_ROWS).then(
      (reply) => {
        if (generation !== this.generation) return;
        this.inflight.delete(w);
        this.failed.delete(w);
        this.frugal = reply.strategy === 'offset' && reply.queryMs >= SLOW_WINDOW_MS ? true : reply.queryMs < SLOW_WINDOW_MS / 2 || reply.strategy !== 'offset' ? false : this.frugal;
        const block = new RowBlock(reply.buffer);
        const replaced = this.blocks.get(w);
        if (replaced) this.bytes -= replaced.block.byteLength;
        this.blocks.set(w, { block });
        this.bytes += block.byteLength;
        this.evict();
        this.options.onWindow?.(w << SHIFT, block.rows, reply);
        this.options.onChange?.();
        this.pump();
      },
      (error: unknown) => {
        if (generation !== this.generation) return;
        this.inflight.delete(w);
        this.failed.set(w, this.now());
        this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.pump(), this.retryAfterMs);
        this.pump();
        if (throwOnError) throw error;
      },
    );
    this.inflight.set(w, promise);
    return promise;
  }

  private held(w: number): boolean {
    for (const hold of this.holds) if (w >= hold.from && w <= hold.to) return true;
    return false;
  }

  private evict(): void {
    if (this.blocks.size <= this.maxBlocks && this.bytes <= this.maxBytes) return;
    const { from, to, center } = this.wanted;
    const farthest = [...this.blocks.keys()].filter((w) => (w < from || w > to) && !this.held(w)).sort((a, b) => Math.abs(b + 0.5 - center) - Math.abs(a + 0.5 - center));
    while ((this.blocks.size > this.maxBlocks || this.bytes > this.maxBytes) && farthest.length > 0) {
      const w = farthest.shift()!;
      this.bytes -= this.blocks.get(w)!.block.byteLength;
      this.blocks.delete(w);
    }
  }
}
