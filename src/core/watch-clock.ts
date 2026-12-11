/**
 * WATCHHEALTH0305: intervals and stall detection run on a monotonic clock; the wall clock is only compared with it to notice a
 * sleep. A Mac that slept (Thermal Emergency Sleep included) moved the wall clock by the whole sleep while the monotonic clock
 * stood still, which `Date.now()` stall checks read as a 10-minute event-loop hang (exit 75, watchdog restart).
 */
export interface WatchClock {
  /** Wall clock, ms since the epoch (jumps with sleep and clock changes). */
  wall(): number;
  /** Monotonic clock, ms (does not count the time the machine slept). */
  mono(): number;
}

export const systemClock: WatchClock = { wall: () => Date.now(), mono: () => performance.now() };

/** A wall-clock jump beyond the monotonic delta by at least this much is a sleep, not timer jitter. */
export const SLEEP_GAP_MS = 15_000;

export const resumedText = (gapMs: number): string => `resumed after sleep ${Math.round(gapMs / 1000)} s`;

/** Compares wall and monotonic deltas between polls. The gap of one sleep is reported once. */
export class SleepMonitor {
  private wall0: number;
  private mono0: number;
  private pending = 0;
  /** Total time slept since this monitor started. */
  sleptMs = 0;
  /** Wall time of the last detected resume. */
  resumedAt: number | undefined;
  /** Length of the last detected sleep. */
  lastGapMs = 0;
  private readonly clock: WatchClock;
  constructor(clock: WatchClock = systemClock) {
    this.clock = clock;
    this.wall0 = clock.wall();
    this.mono0 = clock.mono();
  }

  /** The sleep since the previous poll in ms (0 when there was none). */
  poll(): number {
    const wall = this.clock.wall(), mono = this.clock.mono();
    const gap = (wall - this.wall0) - (mono - this.mono0);
    this.wall0 = wall;
    this.mono0 = mono;
    if (gap < SLEEP_GAP_MS) return 0;
    this.sleptMs += gap;
    this.pending += gap;
    this.resumedAt = wall;
    this.lastGapMs = gap;
    return gap;
  }

  /** The detected sleep that was not reported yet; asking again gives 0, so one sleep is one event. */
  takeResume(): number {
    const gap = this.pending;
    this.pending = 0;
    return gap;
  }
}

/**
 * The supervisor's view of a worker: dead (the process exited) or stalled (no heartbeat on the monotonic clock for `limitMs`).
 * A worker that is slow but whose heartbeat advances is never stalled, and the time of a sleep is not a stall.
 */
export class HeartbeatWatchdog {
  private last: number;
  private readonly monitor: SleepMonitor;
  private readonly limitMs: number;
  private readonly clock: WatchClock;
  private readonly onResume: ((gapMs: number) => void) | undefined;
  constructor(limitMs: number, clock: WatchClock = systemClock, onResume?: (gapMs: number) => void) {
    this.limitMs = limitMs;
    this.clock = clock;
    this.onResume = onResume;
    this.monitor = new SleepMonitor(clock);
    this.last = clock.mono();
  }

  beat(): void { this.last = this.clock.mono(); }

  /** True when the worker should be restarted. */
  stalled(): boolean {
    const gap = this.monitor.poll();
    if (gap > 0) {
      // The worker's timers were frozen with the machine: it gets a whole window after the wake-up.
      this.last = this.clock.mono();
      this.monitor.takeResume();
      this.onResume?.(gap);
      return false;
    }
    return this.clock.mono() - this.last >= this.limitMs;
  }
}
