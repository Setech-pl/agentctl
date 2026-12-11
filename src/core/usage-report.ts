import { refreshClaudePlan } from './providers/claude-probe.ts';
import { get as providerValue } from './providers/registry.ts';
import type { ProviderValues } from './providers/registry.ts';
import { parseAge } from './archive.ts';
import { provider as adapter, activeProviders } from './providers/registry.ts';
import type { AgentName } from './config.ts';
import type { Context } from './context.ts';
import { collectStatus } from './status.ts';
import type { StatusRow } from './status.ts';
import { collectTaskUsage, formatReset, hhmm, openReader, readPlans, stalePlanLabel } from './usage.ts';
import { snapshotRecords } from './taskstore.ts';
import type { PlanState, TaskUsage } from './usage.ts';
import type { TaskRecord } from './taskstore.ts';
import type { UsageReader } from './usage-sources.ts';
import { addTokens, formatTokens, freshTokens, localDay, sumBuckets, zeroTokens } from './usage-parse.ts';
import type { PlanWindow, Tokens } from './usage-parse.ts';
import { cohortKey } from './util.ts';

const fresh = (t: Tokens): string => formatTokens(freshTokens(t));

// ---- the report

export interface ProviderUsage {
  provider: AgentName;
  today: Tokens;
  /** Since the cut-off (`--since`, default 7d). */
  window: Tokens;
  byModel: Record<string, Tokens>;
  byDay: Record<string, Tokens>;
}

export interface TaskUsageRow {
  task: string;
  agent: string;
  model: string;
  cohort: string | null;
  state: string;
  active: boolean;
  sessions: number;
  tokens: Tokens;
  /** In the window of the report; `tokens` are in it too. */
  fresh: number;
  /** null: no session log found. */
  known: boolean;
  observed?: TaskUsage['observed'];
  warning?: string;
  /** ACTL-0321 (agentctl-823): the session logs live on this host and were not read: the tokens are unknown, not 0. */
  unreadHost?: string;
}

export interface CohortUsage {
  cohort: string;
  tasks: number;
  tokens: Tokens;
  fresh: number;
}

export interface UsageReport {
  now: number;
  /** The cut-off as asked ("7d"), and the first day counted. */
  since: string;
  sinceDay: string;
  today: string;
  plans: ProviderValues<PlanState>;
  providers: Record<AgentName, ProviderUsage>;
  tasks: TaskUsageRow[];
  cohorts: CohortUsage[];
}

const ACTIVE = new Set(['needs-attention', 'overloaded', 'working', 'background', 'waiting', 'needs-input', 'needs-trust', 'limited', 'report-ready']);

export interface UsageOptions {
  cohort?: string | undefined;
  /** "7d", "12h", "2w": tokens of the days since then (whole local days). */
  since?: string | undefined;
  reader?: UsageReader | undefined;
  rows?: StatusRow[] | undefined;
}

export async function collectUsage(ctx: Context, opts: UsageOptions = {}): Promise<UsageReport> {
  const { config } = ctx;
  const probeNote = activeProviders(config).includes('claude') ? await refreshClaudePlan(ctx) : null;
  const now = ctx.runner.now();
  const reader = opts.reader ?? openReader(config);
  const inventory = await snapshotRecords(config, true);
  const records = inventory.all;
  const usage = collectTaskUsage(config, reader, records, now);
  const rows = new Map((opts.rows ?? (await collectStatus(ctx, { progress: false, archived: true, records: inventory }))).map((r) => [r.task, r] as const));
  const plans = readPlans(config, reader, now, records, usage);
  if (probeNote && plans.claude) plans.claude.note = [plans.claude.note, probeNote].filter(Boolean).join('; ');
  reader.save();
  return buildUsageReport({ now, since: opts.since, cohort: opts.cohort, providers: activeProviders(config), plans, records, usage, rows });
}

/** What a usage report is made of: the tasks, their tokens and states, the plans. The watch keeps the same parts in usage-snapshot.json. */
export interface UsageParts {
  now: number;
  since?: string | undefined;
  cohort?: string | undefined;
  providers: AgentName[];
  plans: ProviderValues<PlanState>;
  records: readonly Pick<TaskRecord, 'task' | 'agent' | 'model' | 'cohort'>[];
  usage: ReadonlyMap<string, Pick<TaskUsage, 'buckets' | 'sessions' | 'observed' | 'warning' | 'unreadHost'>>;
  rows: ReadonlyMap<string, Pick<StatusRow, 'state' | 'closed' | 'cancelled' | 'window'>>;
}

export function buildUsageReport(input: UsageParts): UsageReport {
  const { now, plans, records, usage, rows } = input;
  const since = input.since ?? '7d';
  const sinceDay = localDay(now - parseAge(since));
  const today = localDay(now);
  const providers = {} as Record<AgentName, ProviderUsage>;
  for (const p of input.providers) providers[p] = { provider: p, today: zeroTokens(), window: zeroTokens(), byModel: {}, byDay: {} };
  const wanted = input.cohort === undefined ? undefined : cohortKey(input.cohort);
  const tasks: TaskUsageRow[] = [];
  const cohorts = new Map<string, CohortUsage>();
  for (const record of records) {
    if (wanted !== undefined && (record.cohort === undefined || cohortKey(record.cohort) !== wanted)) continue;
    const u = usage.get(record.task) ?? { buckets: {}, sessions: 0 };
    const inWindow = sumBuckets(u.buckets, { sinceDay });
    const row = rows.get(record.task);
    const provider = record.agent === 'unknown' ? undefined : providers[record.agent];
    if (provider) {
      for (const [key, t] of Object.entries(u.buckets)) {
        const [day = '', model = ''] = key.split('|');
        if (day < sinceDay) continue;
        provider.window = addTokens(provider.window, t);
        provider.byModel[model] = addTokens(provider.byModel[model] ?? zeroTokens(), t);
        provider.byDay[day] = addTokens(provider.byDay[day] ?? zeroTokens(), t);
        if (day === today) provider.today = addTokens(provider.today, t);
      }
    }
    const state = row?.state ?? 'unknown';
    const known = u.sessions > 0;
    // A task that neither worked in the window nor holds a window of its own is not listed.
    const active = row ? ACTIVE.has(row.state) && !row.closed && !row.cancelled && row.window === 'alive' : false;
    if (known && freshTokens(inWindow) === 0 && !active) continue;
    tasks.push({ task: record.task, agent: record.agent, model: record.model, cohort: record.cohort ?? null, state, active, sessions: u.sessions, tokens: inWindow, fresh: freshTokens(inWindow), known, ...(u.observed ? { observed: u.observed } : {}), ...(u.warning ? { warning: u.warning } : {}), ...(u.unreadHost ? { unreadHost: u.unreadHost } : {}) });
    if (record.cohort !== undefined && known) {
      const c = cohorts.get(cohortKey(record.cohort)) ?? { cohort: record.cohort, tasks: 0, tokens: zeroTokens(), fresh: 0 };
      c.tasks++;
      c.tokens = addTokens(c.tokens, inWindow);
      c.fresh = freshTokens(c.tokens);
      cohorts.set(cohortKey(record.cohort), c);
    }
  }
  tasks.sort((a, b) => Number(b.active) - Number(a.active) || b.fresh - a.fresh || a.task.localeCompare(b.task));
  return { now, since, sinceDay, today, plans, providers, tasks, cohorts: [...cohorts.values()].sort((a, b) => b.fresh - a.fresh || a.cohort.localeCompare(b.cohort)) };
}

// ---- text


/** "62% ↻ 14:30", or "n/d". */
export function windowText(state: PlanState, kind: PlanWindow['kind'], now: number): string {
  if (state.expired && state.readAt !== null) return stalePlanLabel(now - state.readAt);
  const w = state.windows.find((x) => x.kind === kind);
  if (!w) return 'n/d';
  return `${Math.round(w.usedPercent)}%${w.resetsAt === null ? '' : ` ↻ ${formatReset(w.resetsAt, now)}`}`;
}

/** "5h 62% ↻ 14:30 · week 41% ↻ Sun 18:00", or "n/d (why)". */
export function planLine(state: PlanState, now: number): string {
  if (state.expired && state.readAt !== null) return stalePlanLabel(now - state.readAt);
  if (!state.available) return `n/d${state.note ? ` (${state.note})` : ''}`;
  const parts = state.windows.map((w) => `${w.label} ${Math.round(w.usedPercent)}%${w.resetsAt === null ? '' : ` ↻ ${formatReset(w.resetsAt, now)}`}`);
  return `${parts.join(' · ')}${state.stale && state.readAt !== null ? ` (read ${hhmm(state.readAt)})` : ''}`;
}

/** Columns of a table, left-aligned with two spaces between. */
export function table(header: string[], body: string[][]): string[] {
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((r) => (r[i] ?? '').length)));
  const fmt = (cells: string[]): string => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i] as number))).join('  ').trimEnd();
  return [fmt(header), ...body.map(fmt)];
}

/** The lines of `agentctl usage`. */
export function renderUsage(report: UsageReport): string[] {
  const lines: string[] = [];
  const n = report.now;
  const hasWeek = (Object.keys(report.plans) as AgentName[]).some((p) => providerValue(report.plans, p).windows.some((w) => w.kind === 'week'));
  const header = ['PROVIDER', '5H LIMIT', ...(hasWeek ? ['WEEK LIMIT'] : []), 'TODAY', report.since.toUpperCase()];
  const body = (Object.keys(report.plans) as AgentName[]).map(p => {
    const plan = providerValue(report.plans, p);
    return [p, windowText(plan, 'session', n), ...(hasWeek ? [plan.expired ? '–' : windowText(plan, 'week', n)] : []), fresh(report.providers[p].today), fresh(report.providers[p].window)];
  });
  lines.push(...table(header, body));
  for (const p of (Object.keys(report.plans) as AgentName[])) {
    const s = providerValue(report.plans, p);
    if (s.expired) continue;
    const others = s.windows.filter((w) => w.kind === 'other');
    if (others.length > 0) lines.push(`${p}: ${others.map((w) => `${w.label} ${Math.round(w.usedPercent)}%${w.resetsAt === null ? '' : ` ↻ ${formatReset(w.resetsAt, n)}`}`).join(' · ')}`);
    if (!s.available) lines.push(`${p}: limit n/d – ${s.note}`);
    else if (s.stale && s.readAt !== null) lines.push(`${p}: plan read ${hhmm(s.readAt)} – may be out of date`);
  }
  lines.push('Tokens = input + output + cache writes of the tasks agentctl started (cache reads are not counted; see "agentctl usage --json").');

  for (const t of report.tasks) if (t.unreadHost) lines.push(`Usage of ${t.task} not read from host ${t.unreadHost}: its session logs are on that host.`);
  for (const t of report.tasks) if (t.warning) lines.push(`Warning ${t.task}: ${t.warning}; observed ${t.observed?.model}/${t.observed?.effort}`);
  const active = report.tasks.filter((t) => t.active);
  if (active.length > 0) {
    lines.push('', 'Active tasks:');
    lines.push(...table(['TASK', 'AGENT/MODEL', 'STATE', 'TOKENS', 'SINCE'], active.map((t) => [t.task, `${t.agent}/${t.model}`, t.state, tokenCell(t), report.since])));
  }
  const rest = report.tasks.filter((t) => !t.active);
  if (rest.length > 0) {
    lines.push('', `Other tasks with tokens since ${report.sinceDay}:`);
    lines.push(...table(['TASK', 'AGENT/MODEL', 'STATE', 'TOKENS'], rest.map((t) => [t.task, `${t.agent}/${t.model}`, t.state, tokenCell(t)])));
  }
  if (report.cohorts.length > 0) {
    lines.push('', 'Cohorts:');
    lines.push(...table(['COHORT', 'TASKS', 'TOKENS'], report.cohorts.map((c) => [c.cohort, String(c.tasks), formatTokens(c.fresh)])));
  }
  const models = (Object.keys(report.plans) as AgentName[]).flatMap((p) => Object.entries(report.providers[p].byModel).map(([m, t]) => [p, m, formatTokens(freshTokens(t)), formatTokens(t.cacheRead)]));
  if (models.length > 0) {
    lines.push('', 'By model:');
    lines.push(...table(['PROVIDER', 'MODEL', 'TOKENS', 'CACHE READ'], models));
  }
  return lines;
}

/** Tokens of a task row: n/d names the host whose logs were not read. */
const tokenCell = (t: TaskUsageRow): string => t.known ? formatTokens(t.fresh) : t.unreadHost ? `n/d (host ${t.unreadHost})` : 'n/d';

/** Markdown for `usage --clip`. */
export function usageMarkdown(report: UsageReport): string {
  const lines = ['| provider | 5h limit | week limit | today | ' + report.since + ' |', '|---|---|---|---|---|'];
  for (const p of (Object.keys(report.plans) as AgentName[])) lines.push(`| ${p} | ${windowText(providerValue(report.plans, p), 'session', report.now)} | ${windowText(providerValue(report.plans, p), 'week', report.now)} | ${fresh(report.providers[p].today)} | ${fresh(report.providers[p].window)} |`);
  if (report.tasks.length > 0) {
    lines.push('', '| task | agent/model | state | tokens |', '|---|---|---|---|');
    for (const t of report.tasks) lines.push(`| ${t.task} | ${t.agent}/${t.model} | ${t.state} | ${tokenCell(t)} |`);
  }
  if (report.cohorts.length > 0) {
    lines.push('', '| cohort | tasks | tokens |', '|---|---|---|');
    for (const c of report.cohorts) lines.push(`| ${c.cohort} | ${c.tasks} | ${formatTokens(c.fresh)} |`);
  }
  return `${lines.join('\n')}\n`;
}

/** "C 62% · X 18%" for the tmux status line: the highest window of each provider, a provider with no reading left out. */
export function planStatusLine(plans: ProviderValues<PlanState>, now = Date.now()): string {
  return (Object.keys(plans) as AgentName[]).flatMap(p => {
    const plan = providerValue(plans, p);
    if (plan.expired && plan.readAt !== null) return [`${adapter(p).letter} ${stalePlanLabel(now - plan.readAt)}`];
    return plan.available && plan.maxPercent !== null ? [`${adapter(p).letter} ${Math.round(plan.maxPercent)}%`] : [];
  }).join(' · ');
}
