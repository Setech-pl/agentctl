import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { GlobalConfig } from './config.ts';

/**
 * WATCHOVERLOAD0328 (prod 12.12: eight agents started within three minutes, then 300–540 stage timeouts an hour until the Mac ran out of
 * memory): the watch notices that its own stages keep timing out (or that the machine reports memory pressure), sheds the stages that only
 * add detail, backs them off while they keep timing out, holds new local starts, and says so in its snapshot and in `watch --health`.
 */
export const SHEDDABLE_STAGES: ReadonlySet<string> = new Set([
  'usage', 'disk alerts', 'remote host samples', 'host sampling', 'window decorations', 'collisions', 'integration GC proposals',
]);
/** Stage timeouts within OVERLOAD_WINDOW_MS that make the watch overloaded. */
export const OVERLOAD_TIMEOUTS = 6;
export const OVERLOAD_WINDOW_MS = 120_000;
/**
 * LOADBUDGET0330: a step that ran out of a budget shorter than this was cut by a budget derived from a short `watch.interval`
 * (interval * 750 ms for the publication sweep, interval * 250 ms for the snapshot write). That says the interval is shorter than one
 * sweep, not that the host is overloaded, so it never holds local starts.
 */
export const OVERLOAD_MIN_BUDGET_MS = 2_000;
/** A shed stage runs at most every this many ticks once its back-off grew to the cap. */
export const MAX_BACKOFF_TICKS = 16;
/** A hold older than this belongs to a watch that stopped refreshing it (dead or restarted). */
export const OVERLOAD_HOLD_TTL_MS = 120_000;

export type MemoryPressure = 'normal' | 'warn' | 'critical';

export interface WatchLoadState { version: 1; pid: number; since: number; at: number; reason: string; shed: string[] }
export const watchLoadPath = (config: Pick<GlobalConfig, 'stateDir'>): string => path.join(config.stateDir, 'watch-load.json');

const isTimeout = (reason: string): boolean => /timed? out|ETIMEDOUT/i.test(reason);

export class WatchLoad {
  private timeouts: { name: string; at: number }[] = [];
  private readonly backoff = new Map<string, { every: number; next: number }>();
  private tick = 0;
  private pressure: MemoryPressure | undefined;
  private pressureAt = -Infinity;
  private sampling: Promise<void> | undefined;
  /** When the current overload began; undefined while the watch keeps up. */
  since: number | undefined;
  reason: string | undefined;
  /** Stages shed during the current tick. */
  readonly shedNow = new Set<string>();

  /** WatchSteps reports every skipped step with its reason (and the budget it ran out of); only timeouts of a real budget count as load. */
  noteSkip(name: string, reason: string, at: number, budget?: number): void {
    if (!isTimeout(reason)) return;
    if (budget !== undefined && budget < OVERLOAD_MIN_BUDGET_MS) return;
    this.timeouts.push({ name, at });
    const state = this.backoff.get(name);
    if (state && this.since !== undefined) state.every = Math.min(MAX_BACKOFF_TICKS, state.every * 2);
  }

  /** Memory pressure where the system reports it (macOS kern.memorystatus_vm_pressure_level, Linux PSI); sampled at most every 30 s. */
  samplePressure(now: number, sample: () => Promise<MemoryPressure | undefined> = readMemoryPressure): void {
    if (this.sampling || now - this.pressureAt < 30_000) return;
    this.pressureAt = now;
    this.sampling = sample().then(value => { this.pressure = value; }, () => { this.pressure = undefined; })
      .finally(() => { this.sampling = undefined; });
  }

  setPressure(value: MemoryPressure | undefined): void { this.pressure = value; this.pressureAt = Infinity; }

  /** Once per tick, before the stages are scheduled. Returns 'entered', 'left' or undefined (no change). */
  beginTick(now: number): 'entered' | 'left' | undefined {
    this.tick++;
    this.shedNow.clear();
    this.timeouts = this.timeouts.filter(item => now - item.at <= OVERLOAD_WINDOW_MS);
    const count = this.timeouts.length;
    const pressured = this.pressure === 'warn' || this.pressure === 'critical';
    if (this.since === undefined && (count >= OVERLOAD_TIMEOUTS || pressured)) {
      this.since = now;
      this.reason = this.describe(count);
      return 'entered';
    }
    if (this.since !== undefined) {
      if (count < 2 && !pressured) {
        this.since = undefined;
        this.reason = undefined;
        this.backoff.clear();
        return 'left';
      }
      this.reason = this.describe(count);
    }
    return undefined;
  }

  private describe(count: number): string {
    const parts = [];
    if (count) parts.push(`${count} przekroczeń czasu etapów w ${OVERLOAD_WINDOW_MS / 60_000} min`);
    if (this.pressure === 'warn' || this.pressure === 'critical') parts.push(`presja pamięci: ${this.pressure}`);
    return parts.join(', ') || 'przeciążenie';
  }

  /** True: skip this stage in this tick. Never sheds a stage the watch needs for status, queue, delivery or the snapshot. */
  shed(name: string): boolean {
    if (this.since === undefined || !SHEDDABLE_STAGES.has(name)) return false;
    let state = this.backoff.get(name);
    if (!state) this.backoff.set(name, state = { every: 2, next: this.tick });
    if (this.tick < state.next) { this.shedNow.add(name); return true; }
    state.next = this.tick + state.every;
    return false;
  }

  summary(now: number): WatchLoadState | undefined {
    if (this.since === undefined) return undefined;
    return { version: 1, pid: process.pid, since: this.since, at: now, reason: this.reason ?? 'przeciążenie', shed: [...this.shedNow].sort() };
  }
}

/** Write (or remove) the overload state that queue admission and `watch --health` read. */
export async function saveWatchLoad(config: Pick<GlobalConfig, 'stateDir'>, state: WatchLoadState | undefined): Promise<void> {
  const file = watchLoadPath(config);
  if (!state) { await fs.promises.unlink(file).catch(() => undefined); return; }
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(temporary, JSON.stringify(state));
  await fs.promises.rename(temporary, file);
}

/** The current overload of a live watch, or undefined (none, or a state the watch stopped refreshing). */
export function readWatchLoad(config: Pick<GlobalConfig, 'stateDir'>, now: number): WatchLoadState | undefined {
  try {
    const state = JSON.parse(fs.readFileSync(watchLoadPath(config), 'utf8')) as WatchLoadState;
    if (state?.version !== 1 || !Number.isFinite(state.at) || !Number.isFinite(state.since)) return undefined;
    return now - state.at <= OVERLOAD_HOLD_TTL_MS ? state : undefined;
  } catch { return undefined; }
}

/** Queue admission: no new local start while the watch is overloaded. */
export function watchOverloadHold(config: Pick<GlobalConfig, 'stateDir'>, now: number): string | undefined {
  const state = readWatchLoad(config, now);
  return state ? `wstrzymane: watch przeciążony od ${Math.max(0, Math.floor((now - state.since) / 60_000))} min (${state.reason}) – nowe lokalne starty czekają` : undefined;
}

/** macOS: 1 normal, 2 warn, 4 critical. Linux: PSI `full avg10` ≥ 10 critical, `some avg10` ≥ 20 warn. Elsewhere unknown. */
export function readMemoryPressure(): Promise<MemoryPressure | undefined> {
  const forced = process.env.AGENTCTL_MEMORY_PRESSURE;
  if (forced === 'normal' || forced === 'warn' || forced === 'critical') return Promise.resolve(forced);
  if (process.platform === 'darwin') {
    return new Promise(resolve => execFile('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeout: 2000 }, (error, stdout) => {
      const level = Number(String(stdout).trim());
      resolve(error ? undefined : level >= 4 ? 'critical' : level >= 2 ? 'warn' : level === 1 ? 'normal' : undefined);
    }));
  }
  if (process.platform === 'linux') {
    return fs.promises.readFile('/proc/pressure/memory', 'utf8').then(parsePsi, () => undefined);
  }
  return Promise.resolve(undefined);
}

export function parsePsi(text: string): MemoryPressure | undefined {
  const avg = (kind: string): number | undefined => {
    const match = new RegExp(`^${kind} avg10=([\\d.]+)`, 'm').exec(text);
    return match ? Number(match[1]) : undefined;
  };
  const some = avg('some'), full = avg('full');
  if (some === undefined) return undefined;
  return (full ?? 0) >= 10 ? 'critical' : some >= 20 ? 'warn' : 'normal';
}
