import { pollJson } from './poll-cache.ts';
import path from 'node:path';
import type { AgentName } from './config.ts';
import type { Context } from './context.ts';
import { activeProviders } from './providers/registry.ts';
import type { ProviderValues } from './providers/registry.ts';
import type { StatusRow } from './status.ts';
import type { TaskRecord } from './taskstore.ts';
import { collectTaskUsageAsync, openReader, readPlans } from './usage.ts';
import type { PlanState, TaskUsage } from './usage.ts';
import { localDay } from './usage-parse.ts';
import type { Tokens } from './usage-parse.ts';
import { parseAge } from './archive.ts';
import { buildUsageReport } from './usage-report.ts';
import type { UsageReport } from './usage-report.ts';
import { atomicWriteFile } from './atomic-file.ts';

/*
 * ACTL-0275 B: the `usage` read fast path. The watch keeps `<state_dir>/usage-snapshot.json`: the plan readings of its usage stage
 * and the tokens per task (day|model buckets of the last USAGE_HORIZON_DAYS days), refreshed at most every USAGE_REFRESH_MS with a
 * token aggregation that yields to the event loop. MCP and CLI `usage` build the report from it in O(tasks) without opening a
 * session log, the usage cache or a status collection; the full path stays for a missing, old or too short snapshot (`--fresh`).
 */
export const USAGE_SNAPSHOT_VERSION = 1;
/** Buckets older than this are left out of the snapshot: a `since` that reaches further takes the full path. */
export const USAGE_HORIZON_DAYS = 35;
/** The watch refreshes the token part at most this often (the plans come with it). */
export const USAGE_REFRESH_MS = 120_000;
/** A snapshot older than this is not served as the answer of a normal read (the budget fallback still shows it, with its age). */
export const USAGE_SNAPSHOT_MAX_AGE_MS = 15 * 60_000;

export interface UsageSnapshotTask {
  task: string;
  agent: TaskRecord['agent'];
  model: string;
  cohort?: string;
  sessions: number;
  buckets: Record<string, Tokens>;
  observed?: TaskUsage['observed'];
  warning?: string;
  unreadHost?: string;
  /** The row the watch had for the task when the snapshot was written (state for the report, when no fresh watch snapshot has rows). */
  row?: Pick<StatusRow, 'state' | 'closed' | 'cancelled' | 'window'>;
}

export interface UsageSnapshot {
  version: number;
  at: number;
  /** Milliseconds the token aggregation took in the watch. */
  collectMs: number;
  providers: AgentName[];
  horizonDay: string;
  plans: ProviderValues<PlanState>;
  tasks: UsageSnapshotTask[];
}

export const usageSnapshotPath = (config: Context['config']): string => path.join(config.stateDir, 'usage-snapshot.json');

/** The snapshot as written, or undefined when there is none or it is not this version's. */
export function readUsageSnapshot(config: Context['config']): UsageSnapshot | undefined {
  try {
    const data = pollJson(usageSnapshotPath(config)) as UsageSnapshot;
    return data.version === USAGE_SNAPSHOT_VERSION && typeof data.at === 'number' && Array.isArray(data.tasks) && Array.isArray(data.providers) ? data : undefined;
  } catch {
    return undefined;
  }
}

const inFlight = new Map<string, Promise<boolean>>();

/** The refresh still running for this state directory, if any (tests and a stopping watch wait for it). */
export const usageSnapshotRefresh = (config: Context['config']): Promise<boolean> | undefined => inFlight.get(usageSnapshotPath(config));

/**
 * The watch's usage stage: write a new snapshot when the last one is older than USAGE_REFRESH_MS. One refresh per state directory
 * runs at a time; a refresh still running from an earlier tick is not started again (the stage returns at once).
 */
export function refreshUsageSnapshot(ctx: Context, records: readonly TaskRecord[], rows: readonly StatusRow[] | undefined, force = false): Promise<boolean> {
  const file = usageSnapshotPath(ctx.config);
  const running = inFlight.get(file);
  if (running) return Promise.resolve(false);
  const previous = force ? undefined : readUsageSnapshot(ctx.config);
  const now = ctx.runner.now();
  if (previous && now - previous.at >= 0 && now - previous.at < USAGE_REFRESH_MS && sameProviders(previous.providers, activeProviders(ctx.config))) return Promise.resolve(false);
  const work = writeUsageSnapshot(ctx, records, rows, previous).finally(() => inFlight.delete(file));
  inFlight.set(file, work);
  return work;
}

async function writeUsageSnapshot(ctx: Context, records: readonly TaskRecord[], rows: readonly StatusRow[] | undefined, previous: UsageSnapshot | undefined): Promise<boolean> {
  const { config, runner } = ctx;
  if (runner.dryRun) return false;
  const started = Date.now();
  const now = runner.now();
  const reader = openReader(config);
  const usage = await collectTaskUsageAsync(config, reader, records, now);
  const plans = readPlans(config, reader, now, records, usage);
  reader.save();
  const horizonDay = localDay(now - USAGE_HORIZON_DAYS * 86_400_000);
  const byTask = new Map((rows ?? []).map((r) => [r.task, r] as const));
  const before = new Map((previous?.tasks ?? []).map((t) => [t.task, t] as const));
  const tasks: UsageSnapshotTask[] = records.map((record) => {
    const u = usage.get(record.task);
    const buckets: Record<string, Tokens> = {};
    for (const [key, t] of Object.entries(u?.buckets ?? {})) if ((key.split('|')[0] ?? '') >= horizonDay) buckets[key] = t;
    const row = byTask.get(record.task) ?? before.get(record.task)?.row;
    return {
      task: record.task, agent: record.agent, model: record.model, ...(record.cohort !== undefined ? { cohort: record.cohort } : {}),
      sessions: u?.sessions ?? 0, buckets, ...(u?.observed ? { observed: u.observed } : {}), ...(u?.warning ? { warning: u.warning } : {}), ...(u?.unreadHost ? { unreadHost: u.unreadHost } : {}),
      ...(row ? { row: { state: row.state, closed: row.closed, cancelled: row.cancelled, window: row.window } } : {}),
    };
  });
  const snapshot: UsageSnapshot = { version: USAGE_SNAPSHOT_VERSION, at: now, collectMs: Date.now() - started, providers: activeProviders(config), horizonDay, plans, tasks };
  try { atomicWriteFile(usageSnapshotPath(config), JSON.stringify(snapshot)); } catch { return false; }
  return true;
}

const sameProviders = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((p, i) => p === b[i]);

export interface SnapshotUsage {
  report: UsageReport;
  /** Age of the usage snapshot in milliseconds. */
  ageMs: number;
  /** Where the task states came from. */
  rowsFrom: 'watch snapshot' | 'usage snapshot';
}

/**
 * The usage report from the snapshot: undefined when there is none, it belongs to other providers, it is older than `maxAgeMs`, or
 * `since` reaches before its horizon. `rows` (a fresh watch snapshot's) win over the states stored with the snapshot.
 */
export function usageFromSnapshot(ctx: Context, opts: { cohort?: string | undefined; since?: string | undefined; rows?: readonly StatusRow[] | undefined; maxAgeMs?: number }): SnapshotUsage | undefined {
  const snap = readUsageSnapshot(ctx.config);
  if (!snap) return undefined;
  const now = ctx.runner.now();
  const ageMs = now - snap.at;
  if (ageMs < 0 || ageMs > (opts.maxAgeMs ?? USAGE_SNAPSHOT_MAX_AGE_MS)) return undefined;
  if (!sameProviders(snap.providers, activeProviders(ctx.config))) return undefined;
  let sinceMs: number;
  try { sinceMs = parseAge(opts.since ?? '7d'); } catch { return undefined; }
  if (localDay(now - sinceMs) < snap.horizonDay) return undefined;
  const rows = new Map<string, Pick<StatusRow, 'state' | 'closed' | 'cancelled' | 'window'>>();
  for (const t of snap.tasks) if (t.row) rows.set(t.task, t.row);
  if (opts.rows) for (const r of opts.rows) rows.set(r.task, r);
  const usage = new Map(snap.tasks.map((t) => [t.task, t] as const));
  const records = snap.tasks.map((t) => ({ task: t.task, agent: t.agent, model: t.model, ...(t.cohort !== undefined ? { cohort: t.cohort } : {}) }));
  const report = buildUsageReport({ now, since: opts.since, cohort: opts.cohort, providers: snap.providers, plans: snap.plans, records, usage, rows });
  return { report, ageMs, rowsFrom: opts.rows ? 'watch snapshot' : 'usage snapshot' };
}

/** "usage snapshot 42 s old (watch); tokens refreshed every 120 s" */
export function snapshotUsageNote(result: Pick<SnapshotUsage, 'ageMs' | 'rowsFrom'>): string {
  return `From the watch usage snapshot, ${Math.round(result.ageMs / 1000)} s old (tokens refreshed at most every ${USAGE_REFRESH_MS / 1000} s; states from the ${result.rowsFrom}). / Z migawki zużycia watch sprzed ${Math.round(result.ageMs / 1000)} s.`;
}
