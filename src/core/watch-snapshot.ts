import fs from 'node:fs';
import path from 'node:path';
import type { GlobalConfig } from './config.ts';
import { fileVersion } from './file-version.ts';

export const WATCH_STALE_MS = 120_000;
export const watchSnapshotPath = (config: GlobalConfig): string => path.join(config.stateDir, 'mcp-state-snapshot.json');
/** Watch callers read snapshots without blocking the heartbeat timer. */
export async function readWatchSnapshot(config: GlobalConfig): Promise<Record<string, unknown> | undefined> {
  try { return JSON.parse(await fs.promises.readFile(watchSnapshotPath(config), 'utf8')); }
  catch { return undefined; }
}
export const watchHeartbeatPath = (config: GlobalConfig): string => path.join(config.stateDir, 'watch-heartbeat.json');
export const WATCH_SAFE_MODE_TEXT = 'Watch działa w trybie awaryjnym po dwóch restartach w ciągu 30 min: status, kolejka i dostarczanie. Automatyczne GC i propozycje GC po integracji są wstrzymane do restartu watch.';

/** WATCHSTALL0278: the stages of the current stall incident; the owner hears of an incident once, not at every restart. */
export const watchStallIncidentPath = (config: GlobalConfig): string => path.join(config.stateDir, 'watch-stall-incident.json');
export const watchProgressPath = (config: GlobalConfig): string => path.join(config.stateDir, 'watch-progress.json');
export interface WatchProgress { version: string; pid: number; tick: number; startedAt: number; at: number; safeMode?: boolean; /** WATCHCWD0279: the watch's working directory at the tick. */ cwd?: string }

export function readWatchProgress(config: GlobalConfig): WatchProgress | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(watchProgressPath(config), 'utf8'));
    if (typeof value.version === 'string' && Number.isSafeInteger(value.pid) && Number.isSafeInteger(value.tick)
      && Number.isFinite(value.startedAt) && Number.isFinite(value.at)) return value;
  } catch { /* watch has not yet published progress */ }
  return undefined;
}

export function watchStepWarning(config: GlobalConfig, now = Date.now()): string | undefined {
  const skipped = readWatchHeartbeatFile(config).skipped.map(({ step, since }) =>
    `${step} od ${new Date(since).toISOString()} (${Math.max(0, Math.floor((now - since) / 1000))} s)`);
  if (skipped.length) return `Watch: pominięty etap – ${skipped.join(', ')}.`;
}

export function watchSnapshotWarning(at: number, now: number): string | undefined {
  if (now - at > WATCH_STALE_MS) return `watch nie odpowiada od ${Math.floor((now - at) / 60_000)} min – agentctl watch --tmux --restart`;
}

export interface SnapshotTimes { at: number | undefined; publishedAt: number | undefined; degraded: string | undefined; /** WATCHOVERLOAD0328: why the watch is overloaded. */ overload?: string | undefined }
const cached = new Map<string, SnapshotTimes & { version: string }>();

/** BOARDIDLE0318: the three times from one read; a caller that needs more than one asks once (a racy-recent file is not cached). */
export function watchSnapshotTimes(config: GlobalConfig): SnapshotTimes | undefined {
  const file = watchSnapshotPath(config);
  try {
    const version = fileVersion(fs.statSync(file, { bigint: true }));
    const known = cached.get(file);
    if (known && known.version === version) return known;
    const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
    const times = snapshotTimes(snap);
    if (version) cached.set(file, { version, ...times });
    return times;
  } catch { return undefined; }
}

/** A reader that already holds the rows can judge freshness from the same publication. */
export function snapshotTimes(snap: Record<string, unknown> | null): SnapshotTimes {
  const at = snap?.version === 1 && Number.isFinite(snap.at) ? snap.at as number : undefined;
  const publishedAt = at !== undefined && snap && Number.isFinite(snap.degraded_at) ? Math.max(at, snap.degraded_at as number) : at;
  const degraded = at !== undefined && snap && typeof snap.degraded === 'string' ? snap.degraded : undefined;
  const load = snap?.overload as { reason?: unknown } | undefined;
  const overload = at !== undefined && load && typeof load.reason === 'string' ? load.reason : undefined;
  return { at, publishedAt, degraded, ...(overload ? { overload } : {}) };
}

/** Share a board parse with readers that only need the times. */
export function rememberWatchSnapshot(config: GlobalConfig, stat: fs.BigIntStats, times: SnapshotTimes): void {
  const version = fileVersion(stat);
  if (version) cached.set(watchSnapshotPath(config), { version, ...times });
}

/** Time of the status data and time of the last publication serve different diagnostics. */
export const watchSnapshotTime = (config: GlobalConfig): number | undefined => watchSnapshotTimes(config)?.at;
export const watchPublicationTime = (config: GlobalConfig): number | undefined => watchSnapshotTimes(config)?.publishedAt;
export const watchSnapshotDegraded = (config: GlobalConfig): string | undefined => watchSnapshotTimes(config)?.degraded;

/** The step heartbeat file: stages skipped by the watch and the last sleep it noticed (WATCHHEALTH0305). */
export interface WatchHeartbeatFile { skipped: Array<{ step: string; since: number }>; resumedAt?: number; sleptMs?: number }
const heartbeats = new Map<string, { version: string; value: WatchHeartbeatFile }>();
/** BOARDIDLE0318: the watch rewrites this file every second; readers parse it again only when it changed. */
export function readWatchHeartbeatFile(config: GlobalConfig): WatchHeartbeatFile {
  const file = watchHeartbeatPath(config);
  let version: string | undefined;
  try { version = fileVersion(fs.statSync(file, { bigint: true })); } catch { return { skipped: [] }; }
  const known = version ? heartbeats.get(file) : undefined;
  if (known && known.version === version) return { ...known.value, skipped: [...known.value.skipped] };
  const value = parseWatchHeartbeatFile(file);
  if (version) heartbeats.set(file, { version, value });
  return value;
}
function parseWatchHeartbeatFile(file: string): WatchHeartbeatFile {
  try {
    const heartbeat = JSON.parse(fs.readFileSync(file, 'utf8'));
    const skipped = Object.entries(heartbeat.skipped ?? {}).flatMap(([step, since]) =>
      typeof since === 'number' && Number.isFinite(new Date(since).getTime()) ? [{ step, since }] : []);
    return { skipped, ...(Number.isFinite(heartbeat.resumedAt) ? { resumedAt: heartbeat.resumedAt, sleptMs: Number.isFinite(heartbeat.sleptMs) ? heartbeat.sleptMs : 0 } : {}) };
  } catch { return { skipped: [] }; /* missing, legacy or in the middle of a heartbeat write */ }
}
