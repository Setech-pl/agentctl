import type { GlobalConfig } from './config.ts';
import { perfHolderLines } from './perf-holder.ts';
import type { RecordLookup } from './perf-holder.ts';
import { planWaitLines } from './plan-wait.ts';
import type { StatusRow } from './status.ts';
import { watchDeadLine } from './watch-alarm.ts';

/** Lines shown on top of status (CLI and MCP) and the board header: conditions that hold back work and need the owner. `records`: the caller's task records (PERFREAD0336). */
export function statusBanners(config: GlobalConfig, rows: readonly StatusRow[], now: number, records?: RecordLookup): string[] {
  return [...perfHolderLines(config, rows, now, records), ...planWaitLines(config, rows, now)];
}

/** The board header: the dead-watch alarm (WATCHDEAD0279) first, then the status banners. */
export const boardBanners = (config: GlobalConfig, rows: readonly StatusRow[], now: number, records?: RecordLookup): string[] =>
  [...[watchDeadLine(config, now)].filter((line): line is string => line !== undefined), ...statusBanners(config, rows, now, records)];
