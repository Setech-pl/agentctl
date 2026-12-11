import fs from 'node:fs/promises';
import { instanceName } from './instance.ts';
import type { Context } from './context.ts';
import { DEFAULT_WINDOW_ICONS } from './icons.ts';
import type { StatusRow } from './status.ts';
import { readAway } from './away.ts';
import { shownRows } from './status.ts';
import { readQueue } from './queue.ts';
import { openReader, readPlans } from './usage.ts';
import { planStatusLine } from './usage-report.ts';
import type { TaskState } from './state.ts';
import { watchSnapshotPath } from './watch-snapshot.ts';
import { watchHealth } from './watch-health.ts';

/** The queue in the line: "3⧗" is three tasks waiting for a free window or for another task. */
export const QUEUE_ICON = '⧗';

/** In front of the line while away is on (the phone gets the notifications). */
export const AWAY_ICON = '📱';

/** Seconds between two runs of the status command in tmux. */
export const STATUS_INTERVAL = 10;

/** Left to right in the tmux status line: running work first, then what waits for you. */
const LINE_ORDER: TaskState[][] = [['needs-attention'], ['working', 'background'], ['waiting'], ['report-ready'], ['needs-input'], ['needs-trust'], ['limited'], ['overloaded'], ['orphan', 'dead']];

/**
 * One short line for the tmux status bar: "📱 2⚙ 1✓ 1? 3⧗" (the last one: tasks in the queue), then the plans "C 62% · X 18%" (usage.status_line); the 📱 in front means away is on. The count of tasks per state, zero counts left out; reports that were
 * already pulled do not count as ✓ (nothing is left to do with them). Empty when there is nothing to show.
 */
export function tmuxLine(rows: StatusRow[], icons: Record<TaskState, string> | null, queued = 0, plan = '', away = false, stale = false): string {
  const set = icons ?? DEFAULT_WINDOW_ICONS;
  const parts: string[] = stale ? ['stale'] : [];
  for (const states of LINE_ORDER) {
    const count = rows.filter((r) => states.includes(r.state) && !(r.state === 'report-ready' && r.pulled !== null)).length;
    if (count > 0) parts.push(`${count}${set[states[0] as TaskState]}`);
  }
  if (queued > 0) parts.push(`${queued}${QUEUE_ICON}`);
  const tasks = parts.join(' ');
  const body = tasks !== '' && plan !== '' ? `${tasks} │ ${plan}` : `${tasks}${plan}`;
  return away ? (body === '' ? AWAY_ICON : `${AWAY_ICON} ${body}`) : body;
}

export async function statusTmuxLine(ctx: Context): Promise<string> {
  const now = ctx.runner.now();
  let rows: StatusRow[] = [];
  let stale = true;
  try {
    const snapshot = JSON.parse(await fs.readFile(watchSnapshotPath(ctx.config), 'utf8'));
    if (snapshot?.version === 1 && Number.isFinite(snapshot.at) && snapshot.at <= now
      && Array.isArray(snapshot.rows) && snapshot.rows.every((row: StatusRow | null) => typeof row?.state === 'string')) {
      rows = snapshot.rows;
      stale = !watchHealth(ctx.config, now).dataFresh;
    }
  } catch { /* watch has not published a readable snapshot */ }
  // Waiting and starting entries count; a failed one is waiting for a human, not for a window.
  const queued = readQueue(ctx.config).filter((e) => e.status !== 'failed').length;
  let plan = '';
  if (ctx.config.usage.statusLine) {
    const reader = openReader(ctx.config);
    plan = planStatusLine(readPlans(ctx.config, reader, now), now);
    reader.save();
  }
  return tmuxLine(shownRows(rows, false), ctx.config.watch.windowIcons, queued, plan, readAway(ctx.config).on, stale);
}

/**
 * `status-right` value that runs `command` every status-interval. `%` (strftime) and `#` (formats) are escaped; a command
 * with unbalanced parentheses cannot be put inside `#( )` and gives undefined.
 */
export function statusRightFormat(command: string): string | undefined {
  let depth = 0;
  for (const ch of command) {
    if (ch === '(') depth++;
    if (ch === ')' && --depth < 0) return undefined;
  }
  if (depth !== 0) return undefined;
  return `#(${command.replace(/#/g, '##').replace(/%/g, '%%')})`;
}

export type StatusLineResult = 'set' | 'no-session' | 'unsupported-command' | { failed: string };

/** Show the line in the status bar of the agentctl session only (session options, never `-g`). */
export async function applyStatusLine(ctx: Context, command: string): Promise<StatusLineResult> {
  const format = statusRightFormat(command);
  if (!format) return 'unsupported-command';
  if (!(await ctx.tmux.hasSession())) return 'no-session';
  for (const [option, value] of [['status-right', format], ['status-interval', String(STATUS_INTERVAL)], ['status-left', `${instanceName(ctx.config)} `], ['status-left-length', String(Math.max(20, instanceName(ctx.config).length + 1))]] as const) {
    const r = await ctx.tmux.setSessionOption(option, value);
    if (r.code !== 0) return { failed: `tmux set-option ${option}: ${r.stderr.trim() || `exit ${r.code}`}` };
  }
  return 'set';
}
