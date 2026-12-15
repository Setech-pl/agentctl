/** One serialized refresh operation shared by initial, periodic, watch and manual requests. */
export interface RefreshClock {
  set(callback: () => void, delay: number): unknown;
  clear(timer: unknown): void;
}
const clock: RefreshClock = {
  set: (callback, delay) => setTimeout(callback, delay),
  clear: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

/**
 * BOARDHANG0334: the board hung inside tmux for ~80 min (15.12; macOS sample: main thread idle in kevent, not CPU-bound). One refresh
 * whose await never settled (a child process, a statfs or a file read that does not return) kept `running`, every later request only set
 * `again`, and nothing was drawn again. A refresh that runs past `stallMs` is reported (what it waits for, how long) every `stallMs`; past
 * `abandonMs` the scheduler stops waiting for it and goes on with fresh refreshes. At most MAX_ABANDONED stuck refreshes are left behind;
 * beyond that it keeps waiting (and keeps saying so) instead of piling up work on a resource that does not answer.
 */
export interface StallWatch {
  stallMs: number;
  abandonMs: number;
  now: () => number;
  /** A refresh still runs after `elapsedMs`; `stage` is what it waits for. */
  onStall?(elapsedMs: number, stage: string): void;
  /** The scheduler stopped waiting for a refresh that ran `elapsedMs`. */
  onAbandon?(elapsedMs: number, stage: string): void;
  /** A refresh ended (also an abandoned one, late). */
  onSettled?(elapsedMs: number, stage: string, abandoned: boolean): void;
}
export const MAX_ABANDONED = 2;

export class RefreshScheduler {
  private stopped = false;
  /** What the running refresh waits for now; the refresh sets it before each await. */
  stage = 'refresh';
  /** Abandoned refreshes that have not settled yet. */
  abandoned = 0;
  private stall: StallWatch | undefined;
  private running = false;
  private again = false;
  private timer: unknown;
  private refresh: () => Promise<void>;
  private delay: () => number;
  private onError: (error: unknown) => void;
  private clock: RefreshClock;
  constructor(refresh: () => Promise<void>, delay: () => number,
    onError: (error: unknown) => void, timerClock: RefreshClock = clock, stall?: StallWatch) {
    this.refresh = refresh; this.delay = delay; this.onError = onError; this.clock = timerClock; this.stall = stall;
  }

  start(): void { this.request(); }
  /** Marks seen (tests and metrics). */
  dirtyMarks = 0;
  /**
   * BOARDSNAP0297: a file event (event.json, the watch snapshot) only marks the board dirty. The change is picked up by the next paced
   * tick, so a storm of events never adds a reload: at most one per pacing interval, idle floor included. A reload is armed only when
   * none is pending (the timer was never set, e.g. while stopped between ticks).
   */
  markDirty(): void {
    if (this.stopped) return;
    this.dirtyMarks++;
    if (!this.running && this.timer === undefined) this.arm();
  }
  request(): void {
    if (this.stopped) return;
    // Every source supersedes the old deadline, including watch/manual requests.
    if (this.timer !== undefined) this.clock.clear(this.timer);
    this.timer = undefined;
    void this.tick();
  }
  private arm(): void {
    if (!this.stopped) this.timer = this.clock.set(() => {
      this.timer = undefined;
      this.request();
    }, this.delay());
  }
  private async tick(): Promise<void> {
    if (this.running) { this.again = true; return; }
    this.running = true;
    try {
      do {
        this.again = false;
        try { await this.watched(); } catch (error) { this.onError(error); }
      } while (this.again && !this.stopped);
    } finally {
      this.running = false;
      this.arm();
    }
  }
  /** One refresh under the stall watch: resolves when it settles, or when the scheduler stops waiting for it. */
  private watched(): Promise<void> {
    const stall = this.stall;
    if (!stall) return this.refresh();
    if (this.abandoned >= MAX_ABANDONED) {
      // Too many refreshes are already stuck on something that does not answer: do not add another; say so again later.
      stall.onStall?.(0, `${this.abandoned} earlier refreshes (${this.stage})`);
      return Promise.resolve();
    }
    this.stage = 'refresh';
    const started = stall.now();
    let abandoned = false, timer: unknown, release: () => void = () => {};
    const run = this.refresh();
    const settled = run.then(() => undefined, () => undefined).then(() => {
      if (timer !== undefined) this.clock.clear(timer);
      if (abandoned) this.abandoned--;
      stall.onSettled?.(stall.now() - started, this.stage, abandoned);
    });
    const check = () => {
      timer = undefined;
      const elapsed = stall.now() - started;
      if (elapsed >= stall.abandonMs) {
        abandoned = true;
        this.abandoned++;
        stall.onAbandon?.(elapsed, this.stage);
        release();
        return;
      }
      stall.onStall?.(elapsed, this.stage);
      timer = this.clock.set(check, Math.min(stall.stallMs, stall.abandonMs - elapsed));
    };
    timer = this.clock.set(check, Math.min(stall.stallMs, stall.abandonMs));
    return new Promise<void>((resolve, reject) => {
      release = resolve;
      run.then(resolve, error => { void settled; reject(error); });
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) this.clock.clear(this.timer);
    this.timer = undefined;
  }
}
