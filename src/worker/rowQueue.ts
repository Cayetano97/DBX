// Rows that something pushes as they arrive (the events of a driver), read in batches by something that goes at its own pace
// (a file being written). The producer is asked to pause when too many are waiting and to go on when they have been taken.
export interface Pacing {
  /** Too many rows are waiting: stop sending. */
  pause(): void;
  /** They have been taken: send again. */
  resume(): void;
}

/** What a row weighs in the queue: the characters of its text values (a cell of a megabyte is one, and a batch of rows is as big as that). */
export function rowChars(row: readonly unknown[]): number {
  let chars = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    if (typeof v === 'string') chars += v.length;
  }
  return chars;
}

/** Limits in characters, next to the limits in rows: whichever is reached first. */
export interface WeightLimits {
  /** The producer is told to stop when this many are waiting. */
  pause: number;
  /** A batch is taken when it has this many (and is never cut into less than one row). */
  batch: number;
}

/**
 * How many rows to ask a cursor for next. Rows of a few bytes are read in the largest batches (fewest trips to the server); a table of
 * big values is read in smaller ones, so that a batch does not hold gigabytes before anything can be written or limited.
 */
export class AdaptiveBatch {
  private readonly max: number;
  private readonly target: number;
  private size: number;

  constructor(max: number, targetChars = 4_000_000, start = 1000) {
    this.max = max;
    this.target = targetChars;
    this.size = Math.min(start, max);
  }

  /** The rows to ask for. */
  get rows(): number {
    return this.size;
  }

  /** What the batch that was read held: the next is sized to be about `targetChars`. */
  saw(rows: readonly (readonly unknown[])[]): void {
    if (rows.length === 0) return;
    let chars = 0;
    for (const row of rows) chars += rowChars(row);
    this.size = Math.max(16, Math.min(this.max, Math.floor(this.target / Math.max(1, chars / rows.length))));
  }
}

export class RowQueue<T> implements AsyncIterable<T[]> {
  private readonly batch: number;
  private readonly high: number;
  private readonly low: number;
  private readonly pacing: Pacing;
  private readonly limits: WeightLimits | undefined;
  private rows: T[] = [];
  private weights: number[] = [];
  private weight = 0;
  private ended = false;
  private failure: Error | undefined;
  private wake: (() => void) | undefined;
  private paused = false;

  constructor(batch: number, high: number, low: number, pacing: Pacing, limits?: WeightLimits) {
    this.batch = batch;
    this.high = high;
    this.low = low;
    this.pacing = pacing;
    this.limits = limits;
  }

  /** Rows waiting to be taken. */
  get waiting(): number {
    return this.rows.length;
  }

  /** `weight` is what the row takes (see `rowChars`); without it only the number of rows counts. */
  push(row: T, weight = 0): void {
    this.rows.push(row);
    if (this.limits) {
      this.weights.push(weight);
      this.weight += weight;
    }
    if (!this.paused && (this.rows.length >= this.high || (this.limits !== undefined && this.weight >= this.limits.pause))) {
      this.paused = true;
      this.pacing.pause();
    }
    this.signal();
  }

  /** There are no more rows (or there will be none because of `error`, which is thrown to the reader once it has the rows that came before it). */
  end(error?: Error): void {
    this.ended = true;
    this.failure = error;
    this.signal();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T[]> {
    for (;;) {
      if (this.rows.length >= this.batch || (this.limits !== undefined && this.weight >= this.limits.batch) || (this.ended && this.rows.length > 0)) {
        const batch = this.rows.splice(0, this.take());
        // (the producer goes on while the reader is busy with this batch)
        if (this.paused && this.rows.length <= this.low && (this.limits === undefined || this.weight <= this.limits.pause / 4)) {
          this.paused = false;
          this.pacing.resume();
        }
        yield batch;
        continue;
      }
      if (this.ended) {
        if (this.failure) throw this.failure;
        return;
      }
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  /** How many of the waiting rows make the next batch: `batch` of them, or fewer when they are heavy (never none). */
  private take(): number {
    const limits = this.limits;
    if (!limits) return this.batch;
    let n = 0;
    let weight = 0;
    while (n < this.rows.length && n < this.batch && (n === 0 || weight < limits.batch)) weight += this.weights[n++];
    this.weights.splice(0, n);
    this.weight -= weight;
    return n;
  }

  private signal(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
}
