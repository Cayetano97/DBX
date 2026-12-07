/** Rows the opening probe counts up to when the table's statistics say nothing useful. */
export const PROBE_LIMIT = 100_000;
/** Estimates below this are not trusted: stale statistics on a small table can be off by orders of magnitude. */
export const TRUST_ESTIMATE_FROM = 100_000;
/** When the table turns out bigger than believed, the grid gets this many more rows to scroll through. */
export const GROW_STEP = 100_000;
/** The exact count the viewer asks for by itself stops here, so a huge view cannot keep a connection busy for minutes. */
export const AUTO_COUNT_LIMIT = 50_000_000;
/** Rows assumed before anything is known: enough for the first window to be requested. */
export const PROVISIONAL_ROWS = 256;

export interface RowCount {
  value: number;
  exact: boolean;
}

/** A count to ask the server for; no limit means count everything. */
export interface CountRequest {
  limit?: number;
}

export interface Outcome {
  changed: boolean;
  request?: CountRequest;
}

/**
 * What the viewer believes about the table's size. It starts from the engine's estimate (instant, but possibly stale),
 * and every window that comes back either confirms it, proves the table ends sooner, or proves it goes on.
 */
export class RowCounter {
  private current: RowCount;
  private readonly trusted: boolean;

  constructor(estimate: number | null) {
    const known = estimate !== null && estimate > 0;
    this.trusted = known && estimate >= TRUST_ESTIMATE_FROM;
    this.current = { value: known ? estimate : PROVISIONAL_ROWS, exact: false };
  }

  get state(): Readonly<RowCount> {
    return this.current;
  }

  /** What to ask for as soon as the table opens: a bounded count when the estimate is missing or too small to trust. */
  initialRequest(): CountRequest | undefined {
    return this.trusted ? undefined : { limit: PROBE_LIMIT };
  }

  /** A count came back; returns whether the numbers changed. */
  counted(result: { count: number; exact: boolean }): boolean {
    if (this.current.exact && !result.exact) return false; // a bounded probe that lost the race against the real end
    return this.set(result.exact ? { value: result.count, exact: true } : { value: Math.max(this.current.value, result.count), exact: false });
  }

  /** A window of `rows` rows (out of `requested`) starting at `start` came back. */
  window(start: number, rows: number, requested: number): Outcome {
    if (this.current.exact) return { changed: false };
    const end = start + rows;
    if (rows < requested) {
      if (rows === 0 && start > 0) {
        // Asked past the end: the table is smaller than `start`, by how much only a count can say.
        return { changed: this.set({ value: Math.min(this.current.value, start), exact: false }), request: { limit: AUTO_COUNT_LIMIT } };
      }
      return { changed: this.set({ value: end, exact: true }) };
    }
    if (end >= this.current.value) {
      // A full window at the believed end: there is more. Let the user keep scrolling while the real number is found.
      this.set({ value: end + GROW_STEP, exact: false });
      return { changed: true, request: { limit: AUTO_COUNT_LIMIT } };
    }
    return { changed: false };
  }

  private set(next: RowCount): boolean {
    const changed = next.value !== this.current.value || next.exact !== this.current.exact;
    this.current = next;
    return changed;
  }
}
