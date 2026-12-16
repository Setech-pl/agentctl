import type { GlobalConfig } from './config.ts';
import { WATCH_STALE_MS, readWatchHeartbeatFile, watchSnapshotTimes, watchSnapshotWarning, watchStepWarning, type SnapshotTimes } from './watch-snapshot.ts';

/**
 * WATCHHEALTH0305: one judgement of "is the watch healthy" for the watchdog, doctor, board, status line, MCP status/doctor, the
 * dead-watch alarm and the upgrade health check. They used to read different fields (`at`, `degraded_at`, the heartbeat file) with
 * different limits (120 s, 300 s, 60 s).
 *
 *  - data age: how old the status data is (`at` of the snapshot). A degraded publication ("status collection" slow) does NOT advance it.
 *  - publication age: how long ago the watch last published anything (`max(at, degraded_at)`). A live but slow watch keeps this fresh.
 *  - skipped stages: the stages the watch gave up on (heartbeat file) and the step a degraded snapshot names.
 * Time the machine slept (reported by the watch in its heartbeat file) counts in neither age.
 */
export const DEFAULT_STALE_ALARM_S = 300;

export type WatchVerdict =
  /** No readable snapshot: a fresh instance, not an incident. */
  | 'unknown'
  /** Publishing, data within the limit, nothing skipped. */
  | 'ok'
  /** Publishing (the watch is alive), but the data is old or a stage is skipped. Never a reason to restart. */
  | 'degraded'
  /** No publication for longer than the stale limit. */
  | 'stale'
  /** No publication for longer than the alarm limit: dead or truly stalled. The only verdict that asks for a restart. */
  | 'dead';

export interface WatchHealth {
  verdict: WatchVerdict;
  /** Time of the status data (`at`). */
  dataAt?: number;
  dataAgeMs?: number;
  /** Time of the last publication, complete or degraded. */
  publicationAt?: number;
  publicationAgeMs?: number;
  /** The data is within WATCH_STALE_MS (what the stale markers of the status line and the board show). */
  dataFresh: boolean;
  /** The step a degraded snapshot names. */
  degraded?: string;
  /** Skipped stages: the heartbeat file plus the degraded step, without repeats. */
  skipped: string[];
  /** The watchdog restarts the watch only on this. */
  restart: boolean;
  /** Time the machine slept after the last publication (ms), taken out of both ages. */
  sleptMs: number;
  /** "watch nie odpowiada …" for stale and dead; undefined while the watch publishes. */
  warning?: string;
  /** The watch publishes but its data is old (degraded publication): alive, never a restart. */
  dataNote?: string;
  /** "Watch: pominięty etap – …" for skipped stages. */
  stepWarning?: string;
  /** WATCHOVERLOAD0328: the watch is overloaded (stage timeouts, memory pressure): alive, sheds optional stages; dispatch and starts go on (QUEUESTARVE0337). */
  overload?: string;
}

export interface WatchHealthInput {
  at: number | undefined;
  publishedAt: number | undefined;
  degraded?: string | undefined;
  skipped?: Array<{ step: string; since: number }>;
  resumedAt?: number | undefined;
  sleptMs?: number | undefined;
  alarmMs?: number;
  overload?: string | undefined;
}

/** Time since `since` without the sleep the watch noticed after it. */
const awakeAge = (now: number, since: number, resumedAt: number | undefined, sleptMs: number): number =>
  Math.max(0, now - since - (resumedAt !== undefined && resumedAt > since ? Math.min(sleptMs, resumedAt - since) : 0));

/** The verdict from already-read facts (pure: the tests and the consumers that hold a parsed snapshot use it). */
export function judgeWatch(input: WatchHealthInput, now: number, stepLine?: string): WatchHealth {
  const skipped = [...new Set([...(input.skipped ?? []).map(item => item.step), ...(input.degraded ? [input.degraded] : [])])];
  const sleptMs = input.sleptMs ?? 0;
  const base = { skipped, restart: false, sleptMs, ...(input.degraded ? { degraded: input.degraded } : {}), ...(stepLine ? { stepWarning: stepLine } : {}),
    ...(input.overload ? { overload: input.overload } : {}) };
  if (input.at === undefined) return { ...base, verdict: 'unknown', dataFresh: false };
  const publishedAt = Math.max(input.at, input.publishedAt ?? input.at);
  const dataAgeMs = awakeAge(now, input.at, input.resumedAt, sleptMs);
  const publicationAgeMs = awakeAge(now, publishedAt, input.resumedAt, sleptMs);
  const alarmMs = input.alarmMs ?? DEFAULT_STALE_ALARM_S * 1000;
  const dataFresh = dataAgeMs <= WATCH_STALE_MS;
  const verdict: WatchVerdict = publicationAgeMs > alarmMs ? 'dead' : publicationAgeMs > WATCH_STALE_MS ? 'stale'
    : !dataFresh || skipped.length > 0 || input.overload ? 'degraded' : 'ok';
  const warning = publicationAgeMs > WATCH_STALE_MS ? watchSnapshotWarning(now - publicationAgeMs, now) : undefined;
  const dataNote = !warning && !dataFresh ? `Watch działa (publikuje), ale dane są sprzed ${Math.floor(dataAgeMs / 60_000)} min${skipped.length ? ` – pominięty etap: ${skipped.join(', ')}` : ''}.` : undefined;
  return { ...base, verdict, dataAt: input.at, dataAgeMs, publicationAt: publishedAt, publicationAgeMs, dataFresh, restart: verdict === 'dead',
    ...(warning ? { warning } : {}), ...(dataNote ? { dataNote } : {}) };
}

/** The one verdict for this instance. */
export function watchHealth(config: GlobalConfig, now: number, times: SnapshotTimes | undefined = watchSnapshotTimes(config)): WatchHealth {
  const heartbeat = readWatchHeartbeatFile(config);
  return judgeWatch({
    at: times?.at, publishedAt: times?.publishedAt, degraded: times?.degraded, overload: times?.overload,
    skipped: heartbeat.skipped, resumedAt: heartbeat.resumedAt, sleptMs: heartbeat.sleptMs,
    alarmMs: (config.watch.staleAlarmS ?? DEFAULT_STALE_ALARM_S) * 1000,
  }, now, watchStepWarning(config, now));
}

/** WATCHDOG0328: the exit code of `agentctl watch --health` per verdict; an external watchdog restarts on DEAD only. */
export const HEALTH_EXIT: Record<WatchVerdict, number> = { ok: 0, degraded: 1, unknown: 2, stale: 3, dead: 4 };

export interface WatchHealthReport {
  verdict: WatchVerdict;
  restart: boolean;
  exitCode: number;
  /** The watch process of the last progress record, and whether it still runs. */
  pid?: number;
  processAlive?: boolean;
  dataAgeS?: number;
  publicationAgeS?: number;
  degraded?: string;
  skipped: string[];
  overload?: string;
  note?: string;
}

/**
 * WATCHDOG0328 (prod 12.12: an external launchd watchdog restarted the watch every ten minutes because the snapshot's *data* was old,
 * killing it in the middle of starts; the data never became fresh again): the one verdict an external watchdog must use. `degraded`
 * means alive (publishing; overloaded or slow) and is never a reason to restart. `stale` waits. `dead` (no publication for
 * `watch.stale_alarm_s`, or a stale watch whose process is gone) is the only verdict that asks for a restart.
 */
export function watchHealthReport(config: GlobalConfig, now: number, alive: (pid: number) => boolean, progress?: { pid: number }): WatchHealthReport {
  const health = watchHealth(config, now);
  const processAlive = progress ? alive(progress.pid) : undefined;
  const verdict: WatchVerdict = health.verdict === 'stale' && processAlive === false ? 'dead' : health.verdict;
  const seconds = (ms: number | undefined) => ms === undefined ? undefined : Math.floor(ms / 1000);
  const note = verdict === 'dead' ? 'restart: agentctl watch --tmux --restart' : verdict === 'degraded' ? 'alive: do not restart; it sheds work and tells the owner itself'
    : verdict === 'stale' ? 'wait: not publishing for a while, not yet dead' : verdict === 'unknown' ? 'no snapshot yet (fresh instance or just started)' : undefined;
  return {
    verdict, restart: verdict === 'dead', exitCode: HEALTH_EXIT[verdict],
    ...(progress ? { pid: progress.pid, processAlive } : {}),
    ...(health.dataAgeMs !== undefined ? { dataAgeS: seconds(health.dataAgeMs) } : {}),
    ...(health.publicationAgeMs !== undefined ? { publicationAgeS: seconds(health.publicationAgeMs) } : {}),
    ...(health.degraded ? { degraded: health.degraded } : {}), skipped: health.skipped,
    ...(health.overload ? { overload: health.overload } : {}), ...(note ? { note } : {}),
  };
}
