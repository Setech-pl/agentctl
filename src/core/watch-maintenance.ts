import { fileURLToPath } from 'node:url';
import type { AutoGcVolume } from './auto-gc.ts';
import type { Context } from './context.ts';
import type { DiskReport } from './disk.ts';
import type { StatusCollectStats, StatusRow } from './status.ts';
import type { TaskRecord } from './taskstore.ts';
import { commandStage } from './command-stage.ts';

export const WATCH_SIZE_TIMEOUT_S = 120;

/**
 * PERF0306: the watcher's own task inventory (incremental by changed folder). A child that gets it does not list and read every
 * TASK.md again: a fresh process has no parse cache, so each disk, sizes or integration job read all current and archived headers.
 */
export interface JobRecords { current: TaskRecord[]; archived?: TaskRecord[] }

type Job = (
  | { kind: 'disk' | 'sizes' | 'integration' }
  /** PERF0306: with `snapshot`, the same child also builds the MCP snapshot of these rows (one Node process per sample, not two). */
  | { kind: 'status'; snapshot?: { disk: DiskReport; safeMode: boolean } }
  | { kind: 'auto-gc'; volumes: AutoGcVolume[]; held: boolean }
  | { kind: 'reports'; windows: string[] }
  | { kind: 'snapshot'; rows: StatusRow[]; disk?: DiskReport; safeMode?: boolean; statusStats?: StatusCollectStats | undefined }
) & { records?: JobRecords };

type Result<J extends Job> = J extends {kind: 'disk'} ? DiskReport
  : J extends {kind: 'status'} ? {rows: StatusRow[]; stats?: StatusCollectStats; snapshot?: Record<string, unknown>}
  : J extends {kind: 'snapshot'} ? object
  : null;

/** Git and filesystem probes belong to the same process group as their maintenance job. */
export async function watchMaintenance<J extends Job>(ctx: Context, job: J, timeoutMs: number, signal?: AbortSignal): Promise<Result<J>> {
  const entry = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './watch-maintenance-child.ts' : './watch-maintenance-child.js', import.meta.url));
  const args = entry.endsWith('.ts') ? ['--experimental-strip-types', '--no-warnings', entry] : [entry];
  const result = await commandStage.exit(() => ctx.runner.exec(process.execPath, args, {
    input: JSON.stringify({config: ctx.config, job}),
    timeoutMs, cleanProcessGroup: true, ...(signal ? {signal} : {}),
    ...(job.kind === 'auto-gc' && !ctx.config.disk.autoGc.dryRun ? {killGraceMs: ctx.config.git.timeoutS * 1000 + 10_000} : {}),
  }));
  if (result.code !== 0) throw Error(result.stderr.trim() || `maintenance process exited ${result.code}`);
  return JSON.parse(result.stdout) as Result<J>;
}
