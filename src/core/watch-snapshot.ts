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
  try {
    const heartbeat = JSON.parse(fs.readFileSync(watchHeartbeatPath(config), 'utf8'));
    const skipped = Object.entries(heartbeat.skipped ?? {}).flatMap(([step, since]) =>
      typeof since === 'number' && Number.isFinite(since) ? [`${step} od ${new Date(since).toISOString()} (${Math.max(0, Math.floor((now - since) / 1000))} s)`] : []);
    if (skipped.length) return `Watch: pominięty etap – ${skipped.join(', ')}.`;
  } catch { /* missing, legacy or in the middle of a heartbeat write */ }
}

export function watchSnapshotWarning(at: number, now: number): string | undefined {
  if (now - at > WATCH_STALE_MS) return `watch nie odpowiada od ${Math.floor((now - at) / 60_000)} min – agentctl watch --tmux --restart`;
}

const cached = new Map<string, { version: string; at: number | undefined; publishedAt: number | undefined }>();

function watchSnapshotTimes(config: GlobalConfig): {at: number | undefined; publishedAt: number | undefined} | undefined {
  const file = watchSnapshotPath(config);
  try {
    const version = fileVersion(fs.statSync(file, { bigint: true }));
    const known = cached.get(file);
    if (known && known.version === version) return known;
    const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
    const at = snap.version === 1 && Number.isFinite(snap.at) ? snap.at as number : undefined;
    const publishedAt = at !== undefined && Number.isFinite(snap.degraded_at) ? Math.max(at, snap.degraded_at) : at;
    if (version) cached.set(file, { version, at, publishedAt });
    return { at, publishedAt };
  } catch { return undefined; }
}

/** Time of the status data and time of the last publication serve different diagnostics. */
export const watchSnapshotTime = (config: GlobalConfig): number | undefined => watchSnapshotTimes(config)?.at;
export const watchPublicationTime = (config: GlobalConfig): number | undefined => watchSnapshotTimes(config)?.publishedAt;
