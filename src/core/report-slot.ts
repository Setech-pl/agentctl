import type { GlobalConfig } from './config.ts';
import { formatLocalTime } from './util.ts';

/** Why an alive window with a complete report holds no provider/host slot. */
export type SlotRelease = 'idle' | 'pulled' | 'grace';

export interface SlotFacts {
  state: string;
  report: string;
  pulled?: string | null;
  reportMtime?: number;
  window: string;
  closed?: boolean;
  cancelled?: boolean;
}

type SlotConfig = Pick<GlobalConfig, 'countReportReady' | 'reportReadyGraceM'>;

/**
 * RRSLOT0331: the slot rule of an alive window whose report is complete (`report: yes`, so a follow-up sent after the report has not
 * made it current again). An idle report-ready window and a pulled report release the slot at once; any other complete, unpulled
 * report releases it `limits.report_ready_grace_m` minutes after the report was written, whatever the screen shows (a background shell,
 * a stale spinner, a host screen not sampled yet). The window, worktree and report stay. `limits.count_report_ready: true` counts every
 * window until close; `report_ready_grace_m: off` keeps the 0.27.17 rule (only an idle report-ready window is released).
 */
export function reportSlotRelease(config: SlotConfig, row: SlotFacts, now: number): SlotRelease | undefined {
  if (config.countReportReady || row.window !== 'alive' || row.closed || row.cancelled || row.report !== 'yes') return undefined;
  if (row.state === 'report-ready') return row.pulled ? 'pulled' : 'idle';
  if (config.reportReadyGraceM === null || row.state === 'host-unreachable') return undefined;
  if (row.pulled) return 'pulled';
  if (row.reportMtime !== undefined && now - row.reportMtime >= config.reportReadyGraceM * 60_000) return 'grace';
  return undefined;
}

/** When a complete report that still counts stops counting (undefined: never by the grace, or it does not count). */
export function reportSlotReleaseAt(config: SlotConfig, row: SlotFacts, now: number): number | undefined {
  if (config.countReportReady || config.reportReadyGraceM === null || row.window !== 'alive' || row.closed || row.cancelled || row.report !== 'yes' || row.state === 'host-unreachable') return undefined;
  if (reportSlotRelease(config, row, now) || row.reportMtime === undefined) return undefined;
  return row.reportMtime + config.reportReadyGraceM * 60_000;
}

/** The state label of status, board and limits: "report-ready (not counted)" once the slot is released. */
export function slotStateLabel(row: { state: string; slotReleased?: SlotRelease }): string {
  if (!row.slotReleased) return row.state;
  return row.state === 'report-ready' ? 'report-ready (not counted)' : `${row.state} · report-ready (not counted)`;
}

export function releaseAtText(at: number): string {
  return `counted until ${formatLocalTime(new Date(at).toISOString())}`;
}
