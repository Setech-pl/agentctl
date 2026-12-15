import { describeStages } from './watch-steps.ts';
import { systemClock, type WatchClock } from './watch-clock.ts';

/**
 * WATCHBLOCK0334 (dev 15.12 13:46 and 17:27: "Watch: pętla zdarzeń nie odpowiadała przez 10 minut", with nothing saying what blocked it).
 * A probe every LOOP_PROBE_MS measures how late it ran on the monotonic clock (a sleep of the machine does not count). A block of at
 * least LOOP_BLOCK_LOG_MS is logged with the stages that ran across it, so a synchronous call that holds the event loop is named by the
 * next occurrence; a block the parent ends after 10 minutes is named by the stages the worker last reported over IPC.
 */
export const LOOP_PROBE_MS = 500;
export const LOOP_BLOCK_LOG_MS = 2_000;

export class LoopBlockMonitor {
  private last: number;
  private before: [string, number][];
  private readonly clock: WatchClock;
  private readonly log: (line: string) => void;
  private readonly stages: () => [string, number][];
  constructor(log: (line: string) => void, stages: () => [string, number][], clock: WatchClock = systemClock) {
    this.log = log;
    this.stages = stages;
    this.clock = clock;
    this.last = clock.mono();
    this.before = stages();
  }

  /** One probe; returns the block (ms) when it was logged. */
  check(): number | undefined {
    const mono = this.clock.mono();
    const late = mono - this.last - LOOP_PROBE_MS;
    const before = this.before, after = this.stages();
    this.last = mono;
    this.before = after;
    if (late < LOOP_BLOCK_LOG_MS) return undefined;
    // Nothing else ran during the block: it belongs to a stage running before it, after it, or both.
    const involved = [...new Map([...before, ...after]).entries()].sort((a, b) => a[1] - b[1]);
    const ended = involved.filter(([name]) => !after.some(([other]) => other === name)).map(([name]) => name);
    const now = this.clock.wall();
    this.log(`${new Date(now).toISOString()}  watch event loop blocked ${(late / 1000).toFixed(1)} s; stages: ${describeStages(involved, now)}` +
      (ended.length ? `; finished during the block: ${ended.join(', ')}` : ''));
    return late;
  }

  start(): () => void {
    const timer = setInterval(() => this.check(), LOOP_PROBE_MS);
    timer.unref();
    return () => clearInterval(timer);
  }
}
