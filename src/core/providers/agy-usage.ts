import { pollJson } from '../poll-cache.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UsageSupport, UsageCandidate, SessionRef } from './types.ts';
import type { GlobalConfig } from '../config.ts';
import type { Context } from '../context.ts';
import type { SessionStats, PlanSnapshot, PlanWindow } from '../usage-parse.ts';
import { num, str, timeOf, touch, addToBucket } from '../usage-parse.ts';
import { planState } from '../usage.ts';
import { homeDir } from '../usage-sources.ts';
import { isObject } from '../util.ts';
import { within } from './usage-shared.ts';

/*
 * Antigravity CLI (agy) 1.5.24 on disk (read-only for agentctl):
 * - `~/.gemini/antigravity-cli/log/cli-<YYYYMMDD_HHMMSS>.log`: one log per agy process. It names the workspace
 *   ("Creating CLI server backend: … workspaceDirs=[<cwd>]") and the conversation ("Created conversation <uuid>" / "Resuming conversation <uuid>").
 * - `~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript.jsonl`: one JSON line per step; a `PLANNER_RESPONSE` step
 *   carries `model` ("gemini-4-hydrogen-low"), `input_tokens` (fresh), `cache_read_tokens` and `output_tokens`.
 * - `agy usage --json`: the account quota ("Weekly Limit Remaining", `remaining_fraction`, `reset_time`) without a model turn.
 * - `agy models`: "<id>\t<display name>" per model the account may use.
 * agentctl never reads credentials or OAuth tokens and never edits ~/.gemini.
 */

/** The efforts agy offers per model (the model ID carries it: gemini-4-hydrogen-high). */
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
const EFFORT_SUFFIX = new RegExp(`-(${AGY_EFFORTS.join('|')})$`);

/** "gemini-4-hydrogen-xhigh" -> {model: "gemini-4-hydrogen", effort: "xhigh"}; an ID without an effort suffix keeps effort null. */
export function splitAgyModel(id: string): { model: string; effort: string | null } {
  const m = EFFORT_SUFFIX.exec(id);
  return m ? { model: id.slice(0, m.index), effort: m[1]! } : { model: id, effort: null };
}

/** The agy data directory: `usage.agy_dir`, else ~/.gemini/antigravity-cli (agy has no environment variable that moves it). */
export function agyHome(config: Pick<GlobalConfig, 'usage'>, env: Record<string, string | undefined> = process.env): string {
  return config.usage.agyDir ?? path.join(env.HOME ?? os.homedir(), '.gemini', 'antigravity-cli');
}

export const agyTranscript = (home: string, id: string): string => path.join(home, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');

const LOG_MAX_BYTES = 4 * 1024 * 1024;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** One agy process log: its workspaces, conversations and the models it resolved. */
export function parseAgyLog(text: string): { workspaces: string[]; conversations: string[]; models: string[] } {
  const workspaces = [...text.matchAll(/workspaceDirs=\[([^\]\n]*)\]/g)].flatMap(m => m[1]!.split(/\s+/).filter(Boolean));
  const conversations = [...new Set([...text.matchAll(new RegExp(`(?:Created|Resuming) conversation (${UUID})`, 'g'))].map(m => m[1]!))];
  const models = [...text.matchAll(/Resolving model ([\w.-]+)/g)].map(m => m[1]!);
  return { workspaces: [...new Set(workspaces)], conversations, models };
}

/**
 * The conversations agy processes opened in one of `worktrees` since `sinceMs` (the process logs, newest last). A process log is written by one agy
 * run; files older than the task are not read.
 */
export function agyLogConversations(home: string, worktrees: readonly string[], sinceMs: number): { id: string; at: number; models: string[] }[] {
  const dir = path.join(home, 'log');
  let names: string[];
  try { names = fs.readdirSync(dir).filter(name => /^cli-\d{8}_\d{6}\.log$/.test(name)); } catch { return []; }
  const out: { id: string; at: number; models: string[] }[] = [];
  for (const name of names.sort()) {
    const file = path.join(dir, name);
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { continue; }
    if (stat.mtimeMs < sinceMs) continue;
    let text: string;
    try {
      const fd = fs.openSync(file, 'r');
      try { const buf = Buffer.alloc(Math.min(stat.size, LOG_MAX_BYTES)); fs.readSync(fd, buf, 0, buf.length, 0); text = buf.toString('utf8'); } finally { fs.closeSync(fd); }
    } catch { continue; }
    const log = parseAgyLog(text);
    if (!log.workspaces.some(w => worktrees.some(t => within(w, t)))) continue;
    const at = stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
    for (const id of log.conversations) if (!out.some(o => o.id === id)) out.push({ id, at, models: log.models });
  }
  return out;
}

/** Transcripts of the task: conversations named in sessions.json, then those the agy logs bind to the task's worktrees since it started. */
export function agySessions(home: string, record: { started: string }, worktrees: readonly string[], known: readonly SessionRef[]): UsageCandidate[] {
  const started = Date.parse(record.started);
  const ids = [...known.map(s => s.id), ...agyLogConversations(home, worktrees, Number.isFinite(started) ? started - 60_000 : 0).map(c => c.id)];
  const out: UsageCandidate[] = [];
  for (const id of [...new Set(ids)]) {
    const file = agyTranscript(home, id);
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { continue; }
    out.push({ file, firstAt: stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs, explicit: true });
  }
  return out;
}

/** One transcript.jsonl line: tokens of a PLANNER_RESPONSE step (input_tokens is the fresh part, cache reads apart), and the model it ran. */
export function feedAgyLine(stats: SessionStats, line: string): void {
  let o: unknown;
  try { o = JSON.parse(line); } catch { return; }
  if (!isObject(o)) return;
  const ms = timeOf(o.created_at);
  touch(stats, ms);
  if (o.type !== 'PLANNER_RESPONSE' || typeof o.model !== 'string') return;
  const { model, effort } = splitAgyModel(o.model);
  stats.observed = { model, effort: effort ?? 'unknown', cliVersion: stats.observed?.cliVersion ?? 'unknown' };
  addToBucket(stats, ms, str(model) || 'unknown', { input: num(o.input_tokens), output: num(o.output_tokens), cacheRead: num(o.cache_read_tokens), cacheWrite: 0 });
}

/** The user messages of an agy transcript.jsonl: `USER_INPUT` steps carry "<USER_REQUEST>\n<text>\n</USER_REQUEST>" plus metadata (1.5.24). */
export function agyUserMessages(jsonl: string): { at: number; text: string }[] {
  const out: { at: number; text: string }[] = [];
  for (const line of jsonl.split('\n')) {
    if (!line.startsWith('{')) continue;
    let o: unknown;
    try { o = JSON.parse(line); } catch { continue; }
    if (!isObject(o) || o.type !== 'USER_INPUT' || typeof o.content !== 'string') continue;
    const at = timeOf(o.created_at), m = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(o.content);
    if (at !== null && m) out.push({ at, text: m[1]! });
  }
  return out;
}

// ---- plan: `agy usage --json`

export const agyPlanFile = (config: Pick<GlobalConfig, 'path'>): string => path.join(homeDir(config), 'usage', 'agy-plan.json');
export const agyModelsFile = (config: Pick<GlobalConfig, 'path'>): string => path.join(homeDir(config), 'usage', 'agy-models.json');

const WINDOW_MINUTES: Record<string, number> = { weekly: 10080, daily: 1440, monthly: 43200 };

/** `agy usage --json` (1.5.24): command.data.groups[].buckets[] with window, remaining_fraction and reset_time. Only percentages and resets are kept. */
export function parseAgyUsage(stdout: string, now: number): PlanSnapshot | undefined {
  let o: unknown;
  try { o = JSON.parse(stdout); } catch { return undefined; }
  const data = isObject(o) && isObject(o.command) && isObject(o.command.data) ? o.command.data : undefined;
  const windows: PlanWindow[] = [];
  for (const group of Array.isArray(data?.groups) ? data.groups : []) {
    if (!isObject(group)) continue;
    for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
      if (!isObject(bucket) || typeof bucket.remaining_fraction !== 'number' || bucket.remaining_fraction < 0 || bucket.remaining_fraction > 1) continue;
      const minutes = WINDOW_MINUTES[String(bucket.window)] ?? null;
      const reset = timeOf(bucket.reset_time);
      windows.push({ kind: minutes === 10080 ? 'week' : 'other', minutes, usedPercent: Math.round((1 - bucket.remaining_fraction) * 1000) / 10, resetsAt: reset === null ? null : Math.floor(reset / 1000) });
    }
  }
  return windows.length ? { at: now, planType: null, windows } : undefined;
}

export function readAgySnapshot(config: Pick<GlobalConfig, 'path'>): PlanSnapshot | undefined {
  try {
    const value: unknown = pollJson(agyPlanFile(config));
    if (!isObject(value) || typeof value.at !== 'number' || !Array.isArray(value.windows)) return undefined;
    const windows = value.windows.filter((w): w is PlanWindow => isObject(w) && ['session', 'week', 'other'].includes(String(w.kind)) && typeof w.usedPercent === 'number' && w.usedPercent >= 0 && w.usedPercent <= 100 && (w.resetsAt === null || typeof w.resetsAt === 'number'));
    return windows.length ? { at: value.at, planType: null, windows } : undefined;
  } catch { return undefined; }
}

/** How often capacity may run `agy usage --json` (no model turn; every run writes a small agy process log). */
export const AGY_USAGE_INTERVAL_MS = 15 * 60_000;

/** The account quota from `agy usage --json`, at most every 15 minutes. "Please sign in" is a note, never an error. */
export async function refreshAgyPlan(ctx: Context): Promise<string | null> {
  if (ctx.runner.dryRun) return null;
  const file = agyPlanFile(ctx.config);
  const previous = readAgySnapshot(ctx.config);
  if (previous && Date.now() - previous.at < AGY_USAGE_INTERVAL_MS) return null;
  const result = await ctx.runner.exec('agy', ['usage', '--json'], { readOnly: true });
  if (result.code !== 0) return /sign in/i.test(result.stdout + result.stderr) ? 'agy is not signed in (run agy once in a terminal)' : `agy usage failed (exit ${result.code})`;
  const snapshot = parseAgyUsage(result.stdout, Date.now());
  if (!snapshot) return 'agy usage --json had no quota buckets';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(snapshot));
  return null;
}

export const agyUsage: UsageSupport = {
  home: agyHome, homeEnv: null,
  sessions: (_reader, home, record, worktrees, known) => agySessions(home, record, worktrees, known),
  feedLine: feedAgyLine,
  readPlan(config, _reader, now) {
    const plan = planState('agy', readAgySnapshot(config), now, 'no agy usage reading yet (capacity runs `agy usage --json` at most every 15 min)');
    plan.source = 'agy-usage';
    return plan;
  },
  refreshPlan: refreshAgyPlan,
  planSources: ['agy-usage'],
};
