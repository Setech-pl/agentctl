import type { GlobalConfig } from './config.ts';
import { perfHolderLines } from './perf-holder.ts';
import type { StatusRow } from './status.ts';

/** Lines shown on top of status (CLI and MCP) and the board header: conditions that hold back work and need the owner. */
export function statusBanners(config: GlobalConfig, rows: readonly StatusRow[], now: number): string[] {
  return [...perfHolderLines(config, rows, now)];
}
