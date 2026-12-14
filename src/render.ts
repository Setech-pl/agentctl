import { pulledOpen, pulledSummary } from './core/pulled.ts';
import type { Check } from './core/doctor.ts';
import { collideText } from './core/collisions.ts';
import type { StatusRow } from './core/status.ts';
import { formatTokens } from './core/usage-parse.ts';
import { slotStateLabel } from './core/report-slot.ts';

/** Plain-text status table. The core returns rows (data); this is only presentation. */
export function renderStatusTable(rows: StatusRow[], maxLast = 60, opts: { cohort?: boolean } = {}): string[] {
  // The COLLIDE column is there only while some task collides with another one, COHORT only while some task has a cohort.
  const collide = rows.some((r) => r.collide.length > 0);
  const cohort = opts.cohort !== false && rows.some((r) => r.cohort !== null);
  // TOKENS is there when some task has a session log to count (a task without one says n/d).
  const owner = rows.some(r => r.owner);
  const tokens = rows.some((r) => Boolean(r.tokens));
  const header = ['TASK', ...(owner ? ['OWNER'] : []), ...(cohort ? ['COHORT'] : []), 'AGENT/MODEL/EFFORT', 'STATE', 'WINDOW', 'STARTED', 'DURATION', ...(tokens ? ['TOKENS'] : []), 'PROGRESS', ...(collide ? ['COLLIDE'] : []), 'REPORT', 'DECISIONS', 'ACTIONS', 'MESSAGES', 'LAST LINE'];
  const body = rows.map((r) => [
    (r.host || r.placementReason ? `[${r.host ?? 'local'}] ` : '') + (r.pin ? '📌 ' : '') + (r.archived ? `${r.task} (archived)` : r.cancelled ? `${r.task} (cancelled)` : r.closed ? `${r.task} (closed)` : r.hidden ? `${r.task} (hidden)` : r.task),
    ...(owner ? [r.owner ?? '-'] : []),
    ...(cohort ? [r.cohort ?? '-'] : []),
    (r.switchedBy ? `${r.agent}/${r.model}/${r.effort} (ordered ${r.requested})` : `${r.agent}/${r.model}/${r.effort}`) + (r.speed ? ` [${r.speed}]` : ''),
    slotStateLabel(r),
    r.window,
    r.startedLocal,
    r.duration,
    ...(tokens ? [r.tokens ? formatTokens(r.tokens.fresh) : 'n/d'] : []),
    r.progress?.text ?? '-',
    ...(collide ? [collideText(r.collide) || '-'] : []),
    r.report === 'yes' ? (r.pulled ? 'pulled' : 'yes') : r.reportCandidate ? 'candidate' : 'no',
    String(r.decisionsCount ?? 0),
    String(r.actionsCount ?? 0),
    String(r.promptQueue?.length ?? 0),
    r.lastLine.length > maxLast ? `${r.lastLine.slice(0, maxLast - 1)}…` : r.lastLine,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((row) => (row[i] as string).length)));
  const fmt = (cells: string[]): string => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i] as number))).join('  ').trimEnd();
  return [fmt(header), ...body.filter((_, i) => !pulledOpen(rows[i]!)).map(fmt), ...pulledSummary(rows), ...body.filter((_, i) => pulledOpen(rows[i]!)).map(fmt)];
}

/** Lines under the status table: what to do about rows that need an action (orphans). */
export function renderStatusHints(rows: StatusRow[]): string[] {
  return rows.filter((r) => r.hint).map((r) => `${r.task}: ${r.hint}`);
}

const MARK = { ok: '✓', warn: '!', fail: '✗' } as const;

export function renderChecks(checks: Check[]): string[] {
  return checks.map((c) => `${MARK[c.status]} ${c.name.padEnd(15)} ${c.detail}`);
}
