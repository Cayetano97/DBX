// What a run needs besides the server: a time limit (a query that goes on for ever is stopped), and a word for the person who
// went to do something else while a long one ran. Pure, so that what they decide can be tested without VS Code.

/** Whether a run that ended deserves a notice: it took a while, and nobody was looking at the window when it ended. */
export function shouldAnnounce(elapsedMs: number, afterMs: number, windowFocused: boolean): boolean {
  return afterMs > 0 && elapsedMs >= afterMs && !windowFocused;
}

/** A timer that calls `onTimeout` once, `ms` after it is started, unless it is stopped first; a limit of 0 never fires. */
export class Deadline {
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** True once the limit was reached. */
  expired = false;

  private readonly ms: number;
  private readonly onTimeout: () => void;

  constructor(ms: number, onTimeout: () => void) {
    this.ms = ms;
    this.onTimeout = onTimeout;
  }

  start(): void {
    if (this.ms <= 0 || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.expired = true;
      this.timer = undefined;
      this.onTimeout();
    }, this.ms);
  }

  stop(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
