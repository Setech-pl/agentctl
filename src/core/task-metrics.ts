import fs from 'node:fs';
import type { AgentName, GlobalConfig } from './config.ts';
import type { TaskRecord } from './taskstore.ts';
import { formatTokens } from './usage-parse.ts';
import { openReader, taskSessionFiles } from './usage.ts';
import { isObject } from './util.ts';

/*
 * METRICS0278: how a task used its context, from its own session files (no inference): model turns, mean and max context per turn,
 * the share of context read from the prompt cache, and tool results above 2k tokens (est. 4 bytes per token).
 * Claude: assistant `message.usage` (one per message id) and user `tool_result` blocks; Codex: `token_count.info.last_token_usage`
 * and `function_call_output` / `custom_tool_call_output` items.
 */
export const BIG_TOOL_RESULT_TOKENS = 2000;
export interface TaskMetrics { turns: number; meanContext: number; maxContext: number; cacheReadShare: number | null; bigToolResults: number; /** The context of the newest turn. */ lastContext?: number }

interface Acc { contexts: number[]; cacheRead: number; contextSum: number; big: number; claudeIds: Map<string, { ctx: number; cache: number }> }
const acc = (): Acc => ({ contexts: [], cacheRead: 0, contextSum: 0, big: 0, claudeIds: new Map() });
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const textBytes = (v: unknown): number => typeof v === 'string' ? Buffer.byteLength(v, 'utf8') : Array.isArray(v) ? v.reduce((n: number, x) => n + textBytes(isObject(x) ? x.text ?? x.content ?? x.output : x), 0) : isObject(v) ? textBytes(v.text ?? v.content ?? v.output) : 0;
const big = (bytes: number): boolean => Math.ceil(bytes / 4) > BIG_TOOL_RESULT_TOKENS;

function feed(a: Acc, provider: AgentName, line: string): void {
  if (!line.trim()) return;
  let o: unknown;
  try { o = JSON.parse(line); } catch { return; }
  if (!isObject(o)) return;
  if (provider === 'codex') {
    const p = isObject(o.payload) ? o.payload : undefined;
    if (!p) return;
    if (p.type === 'token_count' && isObject(p.info) && isObject(p.info.last_token_usage)) {
      const u = p.info.last_token_usage;
      const ctx = num(u.input_tokens);
      if (ctx > 0) { a.contexts.push(ctx); a.contextSum += ctx; a.cacheRead += num(u.cached_input_tokens); }
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      if (big(textBytes(p.output))) a.big++;
    }
    return;
  }
  const m = isObject(o.message) ? o.message : undefined;
  if (!m) return;
  if (o.type === 'assistant' && isObject(m.usage)) {
    const u = m.usage;
    const cache = num(u.cache_read_input_tokens);
    const ctx = num(u.input_tokens) + cache + num(u.cache_creation_input_tokens);
    const id = typeof m.id === 'string' ? m.id : `line${a.claudeIds.size}`;
    if (ctx > 0) a.claudeIds.set(id, { ctx, cache });
  } else if (o.type === 'user' && Array.isArray(m.content)) {
    for (const block of m.content) if (isObject(block) && block.type === 'tool_result' && big(textBytes(block.content))) a.big++;
  }
}

/** Claude writes one usage per message id (repeated per content block): count each id once, per file. */
function settle(a: Acc): void {
  for (const { ctx, cache } of a.claudeIds.values()) { a.contexts.push(ctx); a.contextSum += ctx; a.cacheRead += cache; }
  a.claudeIds.clear();
}

function result(a: Acc): TaskMetrics {
  settle(a);
  const turns = a.contexts.length;
  return { turns, meanContext: turns ? Math.round(a.contextSum / turns) : 0, maxContext: turns ? Math.max(...a.contexts) : 0, cacheReadShare: a.contextSum ? a.cacheRead / a.contextSum : null, bigToolResults: a.big, ...(turns ? { lastContext: a.contexts[turns - 1]! } : {}) };
}

/** The metrics of the text of session files (each one a JSONL log of `provider`). */
export function metricsFromSessions(files: { provider: AgentName; text: string }[]): TaskMetrics {
  const a = acc();
  for (const f of files) {
    for (const line of f.text.split('\n')) feed(a, f.provider, line);
    settle(a);
  }
  return result(a);
}

const MAX_FILE = 64 * 1024 * 1024;
const memo = new Map<string, { size: number; metrics: TaskMetrics }>();

/** The metrics of a local task, or undefined when it has no readable session file (remote tasks: n/d). */
export function taskMetrics(config: GlobalConfig, record: TaskRecord, now: number): TaskMetrics | undefined {
  if (record.host || record.agent === 'unknown') return undefined;
  let files: { file: string; provider: AgentName }[];
  try { files = taskSessionFiles(config, openReader(config), record, now); } catch { return undefined; }
  if (!files.length) return undefined;
  const sizes = files.map((f) => { try { return fs.statSync(f.file).size; } catch { return -1; } });
  const key = `${record.task}|${record.started}|${files.map((f) => f.file).join('|')}`;
  const total = sizes.reduce((n, s) => n + Math.max(0, s), 0);
  const seen = memo.get(key);
  if (seen && seen.size === total) return seen.metrics;
  const texts = files.flatMap((f, i) => {
    if (sizes[i]! < 0 || sizes[i]! > MAX_FILE) return [];
    try { return [{ provider: f.provider, text: fs.readFileSync(f.file, 'utf8') }]; } catch { return []; }
  });
  if (!texts.length) return undefined;
  const metrics = metricsFromSessions(texts);
  if (memo.size > 500) memo.delete(memo.keys().next().value!);
  memo.set(key, { size: total, metrics });
  return metrics;
}

/** "34 turns · ctx mean 82k / max 141k · cache-read 91% · 3 tool results > 2k tok" */
export function metricsLine(m: TaskMetrics): string {
  return `${m.turns} turns · ctx mean ${formatTokens(m.meanContext)} / max ${formatTokens(m.maxContext)} · cache-read ${m.cacheReadShare === null ? 'n/d' : `${Math.round(m.cacheReadShare * 100)}%`} · ${m.bigToolResults} tool results > 2k tok`;
}

/** The line under a report header ("=== T (agent model/effort) ==="), or '' when the task has no readable session file. */
export function metricsHeaderLine(config: GlobalConfig, record: TaskRecord | undefined, now: number): string {
  const m = record ? taskMetrics(config, record, now) : undefined;
  return m && m.turns ? `metrics: ${metricsLine(m)}\n` : '';
}

/** SEND0278-CTX: a follow-up above this many bytes into a session above SEND_CTX_TOKENS of context gets a warning (short corrections pass). */
export const SEND_WARN_BYTES = 1024;
export const SEND_CTX_TOKENS = 150_000;
export function sendContextWarning(config: GlobalConfig, record: TaskRecord, prompt: string, now: number): string | undefined {
  if (Buffer.byteLength(prompt, 'utf8') <= SEND_WARN_BYTES) return undefined;
  return contextWarningText(record.task, prompt, taskMetrics(config, record, now)?.lastContext);
}

/** The warning for `prompt` into a session whose newest turn had `lastContext` tokens, or undefined. */
export function contextWarningText(task: string, prompt: string, lastContext: number | undefined): string | undefined {
  const bytes = Buffer.byteLength(prompt, 'utf8');
  if (bytes <= SEND_WARN_BYTES || !lastContext || lastContext <= SEND_CTX_TOKENS) return undefined;
  return `${task}: ${(bytes / 1024).toFixed(1)} KB sent into a session with ${formatTokens(lastContext)} tokens of context (> ${formatTokens(SEND_CTX_TOKENS)}); a long follow-up there is expensive and may be compacted – prefer a short correction or a new task`;
}
