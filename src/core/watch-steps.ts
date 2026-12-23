import fs from 'node:fs';
import path from 'node:path';
import type { Context } from './context.ts';
import type { BudgetClock } from './response-budget.ts';
import { errorMessage } from './util.ts';
import { watchHeartbeatPath } from './watch-snapshot.ts';
import { recordJournal } from './journal.ts';
import { appendStartLog, startLogPath } from './boardstart.ts';
import { atomicWriteFileAsync } from './atomic-file.ts';
import { SleepMonitor, resumedText } from './watch-clock.ts';

export const WATCH_STEP_TIMEOUT_MS = 20_000;
export const WATCH_STALL_MS = 600_000;
export const WATCH_IO_THREADS = '32';
/** WATCHBLOCK0334: a stage that took this long is logged with its time, also when it finished within its budget. */
export const WATCH_SLOW_STAGE_MS = 5_000;
/**
 * DISPATCH0339 (prod 18.12 08:14 on 0.27.20: "WATCH ZDEGRADOWANY … pominięte etapy: queue, task delivery and reports, snapshot
 * preparation"): queue dispatch, prompt delivery and report processing run in every tick. A budget that runs out cuts such a stage (its
 * signal aborts, it stops at the next item and resumes there in the next tick); a run still going from the previous tick gets one
 * follow-up run that starts when it ends, and the tick goes on without waiting for it (DISPATCH0341). Neither is a skip: these stages are
 * never in the heartbeat's skip list and never shed (watch-load.ts sheds only SHEDDABLE_STAGES).
 */
export const DISPATCH_STAGES: ReadonlySet<string> = new Set(['queue', 'task delivery and reports']);
export class WatchStalled extends Error {}
export type WatchStepObserver = <T>(name: string, work: () => Promise<T>) => Promise<T>;
const clock: BudgetClock = {
  // WATCHHEALTH0305: a step budget is an interval; a machine that slept does not make it late.
  now: () => performance.now(),
  schedule(expire, delay) {
    const timer = setTimeout(expire, delay);
    return () => clearTimeout(timer);
  },
};

let latest: WatchSteps | undefined;
/** WATCHBLOCK0334: the stages of this process's watch now running, oldest first, as [name, started at (ms since the epoch)]. */
export function runningWatchStages(): [string, number][] { return latest?.runningStages() ?? []; }

/** "status collection (12 min 3 s), queue (4 s)": what ran, and for how long, at `now`. */
export function describeStages(stages: readonly (readonly [string, number])[], now: number): string {
  if (!stages.length) return 'none';
  return stages.map(([name, since]) => {
    const s = Math.max(0, Math.round((now - since) / 1000));
    return `${name} (${s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`})`;
  }).join(', ');
}

/** Skip late steps without starting another copy, or allowing a late snapshot to overwrite a newer one. */
export class WatchSteps {
  private readonly observe: WatchStepObserver | undefined;
  /** WATCHHEALTH0305: tells a sleep of the machine from a stall (wall clock against the monotonic one). */
  readonly sleep: SleepMonitor;
  constructor(observe?: WatchStepObserver, sleep: SleepMonitor = new SleepMonitor()) { this.observe = observe; this.sleep = sleep; latest = this; }
  private readonly running = new Map<string, number>();
  /** DISPATCH0339: the work of each running stage, so a dispatch stage can run again as soon as its previous run ends. */
  private readonly work = new Map<string, Promise<unknown>>();
  /** DISPATCH0341: the one follow-up run of a dispatch stage that a tick asked for while its previous run was still going. */
  private readonly followUps = new Map<string, () => Promise<unknown>>();
  private readonly skipped = new Map<string, {since: number; count: number; promoted: number}>();
  private promotion = 0;
  private last?: {step: string; state: string; since: number; reason?: string};
  /** WATCHOVERLOAD0328: told of every step given up, with its reason (the overload detector counts the timeouts). */
  onSkip?: (name: string, reason: string, at: number, budget?: number) => void;

  private heartbeat(ctx: Context): string {
    return JSON.stringify({
      pid: process.pid, ...this.last, at: ctx.runner.now(), running: Object.fromEntries(this.running),
      skipped: Object.fromEntries([...this.skipped].map(([name, item]) => [name, item.since])),
      consecutive: Object.fromEntries([...this.skipped].map(([name, item]) => [name, item.count])),
      ...(this.sleep.resumedAt !== undefined ? {resumedAt: this.sleep.resumedAt, sleptMs: this.sleep.lastGapMs} : {}),
    });
  }

  private writing?: Promise<void>;

  async flush(ctx: Context): Promise<void> {
    if (!this.last) return;
    await this.writing;
    await this.pulse(ctx);
  }

  /** The poll can publish independently of a stalled step. Serialize writes so heartbeat times cannot go backwards. */
  pulse(ctx: Context): Promise<void> {
    if (ctx.runner.dryRun) return Promise.resolve();
    this.writing ??= atomicWriteFileAsync(watchHeartbeatPath(ctx.config), this.heartbeat(ctx))
      .catch(error => ctx.out(`watch heartbeat: ${errorMessage(error)}`))
      .finally(() => { delete this.writing; });
    return this.writing;
  }

  runningStages(): [string, number][] { return [...this.running].sort((a, b) => a[1] - b[1]); }

  /** When the step now running started; undefined when it is not running. */
  runningSince(name: string): number | undefined { return this.running.get(name); }

  priority(stages: ReadonlyMap<string, unknown>): string | undefined {
    let pick: string | undefined;
    for (const [name, state] of this.skipped) {
      if (state.count <= 3 || !stages.has(name)) continue;
      if (!pick || state.promoted < this.skipped.get(pick)!.promoted) pick = name;
    }
    if (pick) this.skipped.get(pick)!.promoted = ++this.promotion;
    return pick;
  }

  busy(name: string): void {
    const since = this.running.get(name);
    // DISPATCH0339: a dispatch stage still running from the previous tick goes on; the watch queues its next run (never a skip).
    if (since === undefined || DISPATCH_STAGES.has(name)) return;
    const previous = this.skipped.get(name);
    if (previous) previous.count++;
    else this.skipped.set(name, {since, count: 1, promoted: 0});
  }

  private readonly finished = new Set<string>();
  /** WATCHSTALL0278: the stage completed at least once in this loop, which ends a stall incident of that stage. */
  succeeded(name: string): boolean { return this.finished.has(name); }

  /**
   * A sleep is not time the stages worked: their start times move forward by it, so it never counts towards the 10-minute stall.
   * Returns the sleep detected since the previous call (ms), 0 when there was none.
   */
  private slept(): number {
    const gap = this.sleep.poll();
    if (gap > 0) {
      for (const [name, since] of this.running) this.running.set(name, since + gap);
      for (const state of this.skipped.values()) state.since += gap;
    }
    return gap;
  }

  /** One "resumed after sleep N s" event per sleep (log line and journal). */
  resumed(ctx: Context): void {
    this.slept();
    const gap = this.sleep.takeResume();
    if (gap <= 0) return;
    const text = resumedText(gap);
    ctx.out(text);
    void recordJournal(ctx, { kind: 'watch-resumed', text }).catch(() => undefined);
  }

  stalled(now: number): string[] {
    this.slept();
    return [...new Set([
      ...[...this.running].filter(([, since]) => now - since >= WATCH_STALL_MS).map(([name]) => name),
      ...[...this.skipped].filter(([, state]) => now - state.since >= WATCH_STALL_MS).map(([name]) => name),
    ])];
  }

  private readonly missedTicks = new Map<string, number>();

  check(ctx: Context, log: string): void {
    this.resumed(ctx);
    for (const [name, since] of this.running) {
      const ticks = (this.missedTicks.get(name) ?? 0) + 1;
      this.missedTicks.set(name, ticks);
      if (ticks === 4) {
        const text = `Watch: etap „${name}” nie zakończył się przez ponad 3 cykle (PID ${process.pid}).`;
        void recordJournal(ctx, { kind: 'watch-stalled', text }).catch(() => undefined);
      }
      if (ctx.runner.now() - since >= WATCH_STALL_MS) {
        const text = `Watch exiting: stage "${name}" stalled for 10 minutes (PID ${process.pid})`;
        ctx.out(text);
        if (!ctx.runner.dryRun) {
          appendStartLog(log, text);
          appendStartLog(startLogPath(ctx.config, 'watch'), text);
        }
        throw new WatchStalled(text);
      }
    }
  }

  async run<T>(ctx: Context, log: string, name: string, step: (signal: AbortSignal) => Promise<T>, timer = clock, budget = WATCH_STEP_TIMEOUT_MS): Promise<T | undefined> {
    const execute = () => this.execute(ctx, log, name, step, timer, budget);
    return this.observe ? this.observe(name, execute) : execute();
  }

  private async execute<T>(ctx: Context, log: string, name: string, step: (signal: AbortSignal) => Promise<T>, timer: BudgetClock, budget: number): Promise<T | undefined> {
    const at = ctx.runner.now();
    const heartbeat = (state: string, since: number, reason?: string, timedOut?: number): void => {
      if (state === 'skipped') {
        const previous = this.skipped.get(name);
        if (previous) previous.count++;
        else this.skipped.set(name, {since, count: 1, promoted: 0});
      }
      if (state === 'done') { this.skipped.delete(name); this.finished.add(name); }
      this.last = {step: name, state, since, ...(reason ? {reason} : {})};
      if (state === 'skipped' && reason) { this.onSkip?.(name, reason, ctx.runner.now(), timedOut); void this.flush(ctx); }
      if (reason) {
        const line = `${new Date(ctx.runner.now()).toISOString()}  watch ${name}: ${reason}`;
        ctx.out(line);
        if (!ctx.runner.dryRun) {
          try { fs.mkdirSync(path.dirname(log), { recursive: true }); fs.appendFileSync(log, line + '\n'); }
          catch (error) { ctx.out(`watch log: ${errorMessage(error)}`); }
        }
      }
    };
    const dispatch = DISPATCH_STAGES.has(name);
    const previous = this.running.get(name);
    if (previous !== undefined) {
      // The original timeout already logged the reason. Avoid repeating it on every tick.
      if (!dispatch) {
        heartbeat('skipped', previous);
        return undefined;
      }
      // DISPATCH0341: the previous run was cut and is finishing its item. The stage runs again as soon as it ends (one follow-up run,
      // with the step of the latest tick), but the tick does not wait for it: DISPATCH0339 waited within this tick's budget, which held a
      // sequential tick for a whole stage budget (the interval) per dispatch stage still running.
      const queued = this.followUps.has(name);
      this.followUps.set(name, () => this.run(ctx, log, name, step, timer, budget));
      if (!queued) void (this.work.get(name) ?? Promise.resolve()).then(() => {
        const next = this.followUps.get(name);
        this.followUps.delete(name);
        return next?.();
      }).catch(() => undefined);
      heartbeat('continuing', previous);
      return undefined;
    }
    this.running.set(name, at);
    heartbeat('running', at);
    const abort = new AbortController();
    const deadline = timer.now() + budget;
    let cancel = () => {};
    const expired = new Promise<undefined>(resolve => {
      cancel = timer.schedule(() => {
        abort.abort();
        resolve(undefined);
      }, budget);
    });
    try {
      const work = Promise.resolve().then(() => step(abort.signal)).finally(() => {
        this.running.delete(name);
        this.work.delete(name);
        this.missedTicks.delete(name);
        // When a timed-out step finishes between ticks its earlier skip is no longer current.
        if (abort.signal.aborted) this.skipped.delete(name);
      });
      this.work.set(name, work.catch(() => undefined));
      const result = await Promise.race([work, expired]);
      if (abort.signal.aborted || timer.now() >= deadline) {
        if (dispatch) {
          // DISPATCH0339: cut, not skipped: the stage stops at its next item and the next tick resumes there. The overload detector still
          // hears of the timeout (load evidence); the stage itself is never shed.
          heartbeat('partial', at, `budget of ${budget} ms used; resumes in the next tick`);
          this.onSkip?.(name, `timed out after ${budget} ms`, ctx.runner.now(), budget);
          return undefined;
        }
        heartbeat('skipped', at, `timed out after ${budget} ms`, budget);
        return undefined;
      }
      heartbeat('done', at);
      const took = ctx.runner.now() - at;
      if (took >= WATCH_SLOW_STAGE_MS && !ctx.runner.dryRun) {
        try { fs.mkdirSync(path.dirname(log), { recursive: true }); fs.appendFileSync(log, `${new Date(ctx.runner.now()).toISOString()}  watch ${name}: slow, done in ${(took / 1000).toFixed(1)} s\n`); }
        catch { /* the log is diagnostics only */ }
      }
      return result;
    } catch (error) {
      heartbeat('skipped', at, errorMessage(error));
      return undefined;
    } finally { cancel(); }
  }
}
