import { pollCacheGet, pollCacheSet } from './poll-cache.ts';
import type { PerfSpec } from './perf-spec.ts';
import { chatOwner } from './chat-quotas.ts';
import { fileVersion } from './file-version.ts';
import { withFileLockSync, withStateWriteLock, taskLock } from './file-lock.ts';
import { noteStateWriteFailure, atomicWriteFile } from './atomic-file.ts';
import { attemptFields } from './report-state.ts';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type { Runner } from './runner.ts';
import { AGENT_NAMES, EFFORTS } from './config.ts';
import type { AgentName, Effort, GlobalConfig, Link, ReviewSettings } from './config.ts';
import type { ResolvedRepo, ResolvedSpec, AutoReviewSource } from './spec.ts';
import type { Order } from './equivalents.ts';
import { isObject, windowName, TASK_ID } from './util.ts';

/** Agent, model and effort are "unknown" for a task restored with `agentctl adopt` without those flags. */
export type RecordAgent = AgentName | 'unknown';
export type RecordEffort = Effort | 'unknown';

/** What agentctl remembers about a task: the YAML header of `<state_dir>/<task>/TASK.md`. */
export interface TaskRecord {
  perf?: PerfSpec;
  placementReason?: string;
  reuseWorktree?: string;
  owner?: string;
  host?: string;
  remoteReport?: string;
  remoteDir?: string;
  remoteCwd?: string;
  weight?: 'normal' | 'heavy';
  autoReview?: AutoReviewSource;
  task: string;
  window: string;
  /**
   * tmux's own ID of the window ("@12"): stays the same when the name changes (state icons) and is used as the target
   * while it still belongs to this task's window. Absent for tasks started before it was recorded.
   */
  windowId?: string;
  launchAt?: string;
  launchRetried?: boolean;
  session: string;
  agent: RecordAgent;
  model: string;
  effort: RecordEffort;
  repos: ResolvedRepo[];
  links: Link[];
  env: Record<string, string>;
  reviewOf?: string;
  review?: ReviewSettings;
  reviewMode?: 'readonly-on-author';
  reviewFreshness?: string;
  /** The cohort of the task (display name, as the cohort was first written). Absent: no cohort. */
  cohort?: string;
  report: string;
  /** Other places the report may be (paths and globs; relative ones are relative to the worktree): `report: [canonical, ...]`. */
  reportAlt?: string[];
  /** Where the report was found when the agent wrote it elsewhere; the canonical file is a copy of it. */
  reportSource?: string;
  reportConfirmed?: string;
  pendingPrompt?: string;
  promptKind?: 'initial' | 'followup';
  deliveryWasBusy?: boolean;
  promptDelivery?: 'launching' | 'pending' | 'sending' | 'confirming' | 'sent' | 'needs-attention' | 'needs-input';
  /** Delivery result: delivered, unconfirmed screen queue, confirmed transcript queue (pending until injection), paste still in the field, or withdrawn after the delivery began (stale). */
  deliveryResult?: 'delivered' | 'queued-in-agent' | 'queued-in-agent-confirmed' | 'not-delivered-in-field' | 'stale';
  /** Identity of the input-field area right after our paste ("image:<digest>", see input-field.ts). It is also the record that agentctl pasted for this delivery: `send --enter-only` presses Enter only for an area that is, byte for byte, this one. */
  deliveryField?: string;
  /** What confirmed the delivery: hook, transcript, transcript-queue (Claude took it into its queue), screen (an idle agent started working) or report. */
  deliverySource?: string;
  /** The agent's queue sign was on the screen just before our last Enter: then it proves nothing about the message that Enter sent. */
  deliveryQueueSign?: boolean;
  /** Enter presses of this delivery and the time of the last one. */
  deliveryEnters?: number;
  deliveryEnterAt?: string;
  /** How many lines of the screen already echoed the start of the prompt when the delivery began. */
  deliveryEchoBaseline?: number;
  deliveryId?: string;
  deliveryStartedAt?: string;
  deliveryReportBaseline?: string;
  /** Retained message history warning; never a readiness marker. */
  reportMessageWarning?: string;
  deliveryOutputBaseline?: string;
  promptSentAt?: string;
  promptError?: string;
  reportCandidate?: string;
  reportCompleteHash?: string;
  agentCliVersion?: string;
  /** ISO time of the last copy from `reportSource` and the modification time (ISO) of the source that was copied. */
  reportCopied?: string;
  reportSourceMtime?: string;
  /** ISO timestamp of `agentctl new`. */
  started: string;
  attempt?: number;
  attemptId?: string;
  /** The version of the outputs protocol that the agent of this attempt was told to follow (absent: the attempt predates it). */
  outputsProtocol?: number;
  attemptStarted?: string;
  attemptReportBaseline?: string;
  turnEndedAt?: string;
  summaryDelivered?: string;
  /** The order as written in the spec; agent/model/effort above are what actually runs. */
  requested: Order;
  observed?: { model: string; effort: string; cliVersion: string };
  observedWarning?: string;
  /** The class the model matrix judged the order by (`class:` or inferred from the task name). */
  modelClass?: string;
  /** The order (requested) was outside the matrix and the matrix cell runs instead. */
  matrixRewritten?: boolean;
  /** The requested model was banned (`providers_config.<p>.banned_models`): the glob that banned it; the matrix cell runs instead. */
  bannedRewritten?: string;
  /** SPEED0277-GUARD: the last speed read for the task (standard, fast, ultrafast); `status` and `stats` show it. */
  speed?: string;
  switchedBy?: 'flag' | 'limit';
  /** ISO timestamp of the last `pull --ready` that took the report. */
  pulled?: string;
  /** ISO timestamp of `agentctl adopt`: the record was rebuilt, the original prompt is lost. */
  adopted?: string;
  /** `pin: true` in the spec: `agentctl move` never hands this task to the other provider. Absent in records from before it was kept. */
  pin?: boolean;
  keepCache?: boolean;
  integration?: boolean;
  /** `remote_control: true` in the spec: the agent runs with `--remote-control <TASK>` (the session in the Claude app is named after the task). */
  remoteControl?: boolean;
  /** The task that took over after `agentctl move`; this one is then `superseded`. */
  supersededBy?: string;
  /** The task this one continues (`agentctl move`). */
  continues?: string;
  /**
   * `hide` / `unhide`. true: hidden from board and status (the task itself and its worktree are untouched). false: shown on purpose,
   * so `board.auto_hide_pulled_dead` leaves it alone. Absent: the auto-hide rule decides.
   */
  hidden?: boolean;
  /** `agentctl close` ran: the task is off `status`, the board, `pull --ready` and `watch` (`status --all` lists it). State and report stay. */
  closed?: boolean;
  /** ISO timestamp of the `close`. */
  closedAt?: string;
  /**
   * `agentctl cancel` ran: the work was abandoned (mid-turn, or before it started: a task from the queue has a record only for this).
   * The task is off `status`, the board, `pull --ready` and the limits (`status --all` lists it); the state, the report and the worktree stay.
   */
  cancelled?: boolean;
  /** ISO timestamp of the `cancel`, the reason that was given and where the cancel came from (history: `stats` counts them). */
  cancelledAt?: string;
  cancelReason?: string;
  cancelSource?: CancelSource;
}

/** Who asked for the cancellation: the CLI, the board, or the chat (MCP). */
export type CancelSource = 'cli' | 'board' | 'mcp';

/** agentctl's own state for a task. Agents get the report directory (`<cache>/<task>/`), never this one. */
export function taskDir(config: GlobalConfig, window: string): string {
  return path.join(config.stateDir, window);
}

export function taskFile(config: GlobalConfig, window: string): string {
  return path.join(taskDir(config, window), 'TASK.md');
}

export function recordFromSpec(spec: ResolvedSpec, config: GlobalConfig, startedMs: number): TaskRecord {
  const record: TaskRecord = {
    host: spec.host,
    ...(spec.perf ? {perf: spec.perf} : {}),
    ...(spec.placementReason ? {placementReason: spec.placementReason} : {}),
    ...(spec.reuseWorktree ? {reuseWorktree: spec.reuseWorktree} : {}),
    weight: spec.weight,
    task: spec.task,
    window: spec.window,
    session: config.session,
    agent: spec.agent,
    model: spec.model,
    effort: spec.effort,
    repos: spec.repos,
    links: spec.links,
    env: spec.env,
    report: spec.report,
    started: new Date(startedMs).toISOString(),
    requested: spec.requested,
  };
  Object.assign(record, attemptFields(record, startedMs));
  if (spec.switchedBy) record.switchedBy = spec.switchedBy;
  if (spec.modelClass) record.modelClass = spec.modelClass;
  if (spec.matrixRewrite) record.matrixRewritten = true;
  if (spec.matrixRewrite?.banned) record.bannedRewritten = spec.matrixRewrite.banned;
  if (spec.reviewOf) record.reviewOf = spec.reviewOf;
  if (spec.review) record.review = spec.review;
  if (spec.reviewMode) record.reviewMode = spec.reviewMode;
  if (spec.reviewFreshness) record.reviewFreshness = spec.reviewFreshness;
  if (spec.autoReview) record.autoReview = spec.autoReview;
  if (spec.keepCache) record.keepCache = true;
  if (spec.integration) record.integration = true;
  if (spec.pin) record.pin = true;
  if (spec.remoteControl) record.remoteControl = true;
  if (spec.owner) record.owner = spec.owner;
  if (spec.cohort) record.cohort = spec.cohort;
  if (spec.reportAlt) record.reportAlt = spec.reportAlt;
  return record;
}

/** Render TASK.md: a YAML header (marked `agentctl: 1`) followed by the prompt. */
export function renderTaskMd(record: TaskRecord, prompt: string): string {
  const header: Record<string, unknown> = {
    agentctl: 1,
    task: record.task,
    window: record.window,
    ...(record.windowId ? { window_id: record.windowId } : {}),
    ...(record.launchAt ? { launch_at: record.launchAt } : {}),
    ...(record.launchRetried ? { launch_retried: true } : {}),
    session: record.session,
    agent: record.agent,
    model: record.model,
    effort: record.effort,
    requested: record.requested,
    ...(record.observed ? { observed: record.observed } : {}),
    ...(record.observedWarning ? { observed_warning: record.observedWarning } : {}),
    ...(record.modelClass ? { model_class: record.modelClass } : {}),
    ...(record.matrixRewritten ? { matrix_rewritten: true } : {}),
    ...(record.bannedRewritten ? { banned_rewritten: record.bannedRewritten } : {}),
    ...(record.speed ? { speed: record.speed } : {}),
    repos: record.repos,
    links: record.links,
    env: record.env,
  };
  if (record.host) header.host = record.host;
  if (record.perf) header.perf = record.perf;
  if (record.placementReason) header.placement_reason = record.placementReason;
  if (record.reuseWorktree) header.reuse_worktree = record.reuseWorktree;
  if (record.remoteReport) header.remote_report = record.remoteReport;
  if (record.remoteDir) header.remote_dir = record.remoteDir;
  if (record.remoteCwd) header.remote_cwd = record.remoteCwd;
  if (record.weight) header.weight = record.weight;
  if (record.reviewOf) header.review_of = record.reviewOf;
  if (record.reviewMode) header.review_mode = record.reviewMode;
  if (record.reviewFreshness) header.review_freshness = record.reviewFreshness;
  if (record.review) header.review = record.review;
  if (record.autoReview) header.auto_review = record.autoReview;
  if (record.switchedBy) header.switched_by = record.switchedBy;
  if (record.owner) header.owner = record.owner;
  if (record.cohort) header.cohort = record.cohort;
  for (const [key, value] of Object.entries({ delivery_output_baseline: record.deliveryOutputBaseline, delivery_id: record.deliveryId, delivery_started_at: record.deliveryStartedAt, delivery_report_baseline: record.deliveryReportBaseline, report_message_warning: record.reportMessageWarning, report_confirmed: record.reportConfirmed, pending_prompt: record.pendingPrompt, prompt_delivery: record.promptDelivery, prompt_sent_at: record.promptSentAt, prompt_error: record.promptError, delivery_result: record.deliveryResult, delivery_field: record.deliveryField, delivery_source: record.deliverySource, delivery_enters: record.deliveryEnters, delivery_enter_at: record.deliveryEnterAt, delivery_echo_baseline: record.deliveryEchoBaseline })) if (value !== undefined) header[key] = value;
  if (record.promptKind) header.prompt_kind = record.promptKind;
  if (record.deliveryWasBusy !== undefined) header.delivery_was_busy = record.deliveryWasBusy;
  if (record.deliveryQueueSign !== undefined) header.delivery_queue_sign = record.deliveryQueueSign;
  header.report = record.report;
  if (record.reportAlt && record.reportAlt.length > 0) header.report_alt = record.reportAlt;
  if (record.agentCliVersion) header.agent_cli_version = record.agentCliVersion;
  if (record.reportCandidate) header.report_candidate = record.reportCandidate;
  if (record.reportCompleteHash) header.report_complete_hash = record.reportCompleteHash;
  if (record.reportSource) header.report_source = record.reportSource;
  if (record.reportCopied) header.report_copied = record.reportCopied;
  if (record.reportSourceMtime) header.report_source_mtime = record.reportSourceMtime;
  header.started = record.started;
  for (const [key, value] of Object.entries({ attempt: record.attempt, attempt_id: record.attemptId, outputs_protocol: record.outputsProtocol, attempt_started: record.attemptStarted, attempt_report_baseline: record.attemptReportBaseline, turn_ended_at: record.turnEndedAt, summary_delivered: record.summaryDelivered })) if (value !== undefined) header[key] = value;
  if (record.pulled) header.pulled = record.pulled;
  if (record.adopted) header.adopted = record.adopted;
  if (record.keepCache) header.keep_cache = true;
  if (record.integration) header.integration = true;
  if (record.pin) header.pin = true;
  if (record.remoteControl) header.remote_control = true;
  if (record.supersededBy) header.superseded_by = record.supersededBy;
  if (record.continues) header.continues = record.continues;
  if (record.hidden !== undefined) header.hidden = record.hidden;
  if (record.closed) header.closed = true;
  if (record.closedAt) header.closed_at = record.closedAt;
  if (record.cancelled) header.cancelled = true;
  if (record.cancelledAt) header.cancelled_at = record.cancelledAt;
  if (record.cancelReason) header.cancel_reason = record.cancelReason;
  if (record.cancelSource) header.cancel_source = record.cancelSource;
  return `---\n${YAML.stringify(header)}---\n\n${prompt.trim()}\n`;
}

export function renderFollowUp(prompt: string, whenIso: string): string {
  return `\n\n## Follow-up sent ${whenIso}\n\n${prompt.trim()}\n`;
}

/**
 * PERF0306: parsed headers by file identity (path + fileVersion: device, inode, size, mtime, ctime). An unchanged TASK.md is never
 * read or parsed again by any caller of readRecordFile/readRecordFileAsync (watch read the 25 live headers twice per tick). A racily
 * recent change has no reusable version and is read again. Callers get a copy: they may annotate it.
 */
const headerFiles = new Map<string, { version: string; record: TaskRecord }>();
const HEADER_FILES_MAX = 4096;

function cachedHeader(file: string, st: fs.BigIntStats | undefined): { version?: string; record?: TaskRecord } {
  const version = st && st.isFile() ? fileVersion(st) : undefined;
  if (version === undefined) { headerFiles.delete(file); return {}; }
  const hit = headerFiles.get(file);
  return hit?.version === version ? { version, record: structuredClone(hit.record) } : { version };
}

function storeHeader(file: string, version: string | undefined, record: TaskRecord | undefined): TaskRecord | undefined {
  if (version === undefined || !record) return record;
  headerFiles.delete(file);
  headerFiles.set(file, { version, record: structuredClone(record) });
  if (headerFiles.size > HEADER_FILES_MAX) headerFiles.delete(headerFiles.keys().next().value!);
  return record;
}

/** Read only the YAML envelope, never the prompt/follow-up body (which may be megabytes). */
export function readRecordFile(file: string): TaskRecord | undefined {
  let st: fs.BigIntStats | undefined;
  try { st = fs.statSync(file, { bigint: true }); } catch { headerFiles.delete(file); return undefined; }
  const cached = cachedHeader(file, st);
  if (cached.record) return cached.record;
  return storeHeader(file, cached.version, readRecordFileUncached(file));
}

function readRecordFileUncached(file: string): TaskRecord | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const chunks: Buffer[] = [];
    let length = 0;
    // Headers contain paths/env; bound malformed input without reading an unbounded prompt.
    while (length < 1024 * 1024) {
      const chunk = Buffer.alloc(4096);
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!n) return parseTaskRecord(Buffer.concat(chunks).toString('utf8'));
      chunks.push(chunk.subarray(0, n)); length += n;
      const text = Buffer.concat(chunks).toString('utf8');
      const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
      if (match) return parseTaskRecord(match[0]);
      if (length >= 4 && !text.startsWith('---\n') && !text.startsWith('---\r\n')) return undefined;
    }
  } catch { /* missing/unreadable record */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return undefined;
}
export function readTaskRecord(config: GlobalConfig, window: string): TaskRecord | undefined {
  return readRecordFile(taskFile(config, window));
}

/** Async header reads keep watch timers responsive when the state volume stalls. */
export async function readRecordFileAsync(file: string, known?: fs.BigIntStats): Promise<TaskRecord | undefined> {
  // A scan that has just taken the file's (l)stat passes it: no second stat per header.
  const st = known ?? await fs.promises.stat(file, { bigint: true }).catch(() => undefined);
  if (!st) { headerFiles.delete(file); return undefined; }
  const cached = cachedHeader(file, st);
  if (cached.record) return cached.record;
  return storeHeader(file, cached.version, await readRecordFileAsyncUncached(file));
}

async function readRecordFileAsyncUncached(file: string): Promise<TaskRecord | undefined> {
  const fd = await fs.promises.open(file, 'r').catch(() => undefined);
  if (!fd) return;
  try {
    const chunks: Buffer[] = [];
    for (let length = 0; length < 1024 * 1024;) {
      const chunk = Buffer.alloc(4096);
      const { bytesRead } = await fd.read(chunk);
      if (bytesRead) chunks.push(chunk.subarray(0, bytesRead));
      length += bytesRead;
      const text = Buffer.concat(chunks).toString('utf8');
      const header = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
      if (header || !bytesRead) return parseTaskRecord(header?.[0] ?? text);
      if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) return;
    }
  } catch { /* missing/unreadable record */ }
  finally { await fd.close().catch(() => undefined); }
}

/** The prompt the task started with: the text after the header, up to the first follow-up that `send` appended. */
export function readTaskPrompt(config: GlobalConfig, window: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(taskFile(config, window), 'utf8');
  } catch {
    return undefined;
  }
  const match = /^---\n[\s\S]*?\n---(?:\n|$)/.exec(text.replace(/\r\n/g, '\n'));
  if (!match) return undefined;
  const body = text.replace(/\r\n/g, '\n').slice(match[0].length);
  return body.split(/\n\n## Follow-up (?:sent|queued|pasted, unconfirmed) /)[0]?.trim();
}

const parsedHeaders = new Map<string, TaskRecord | undefined>();
let parsedHeaderBytes = 0;
/** Repeated consumers share YAML parsing, never mutable records. Header content is the invalidation key. */
export function parseTaskRecord(text: string): TaskRecord | undefined {
  const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text.replace(/\r\n/g, '\n'))?.[1];
  if (header === undefined) return undefined;
  if (!parsedHeaders.has(header)) {
    const record = parseTaskRecordUncached(text);
    parsedHeaders.set(header, record); parsedHeaderBytes += Buffer.byteLength(header);
    while (parsedHeaders.size > 512 || parsedHeaderBytes > 8 * 1024 * 1024) {
      const first = parsedHeaders.keys().next().value!;
      parsedHeaderBytes -= Buffer.byteLength(first); parsedHeaders.delete(first);
    }
    return record ? structuredClone(record) : undefined;
  }
  const record = parsedHeaders.get(header);
  return record ? structuredClone(record) : undefined;
}
function parseTaskRecordUncached(text: string): TaskRecord | undefined {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text.replace(/\r\n/g, '\n'));
  if (!match) return undefined;
  let data: unknown;
  try {
    data = YAML.parse(match[1] as string);
  } catch {
    return undefined;
  }
  if (!isObject(data) || data.agentctl !== 1) return undefined;
  const { task, agent, effort } = data;
  if (typeof task !== 'string' || !(agent === 'unknown' || (AGENT_NAMES as readonly unknown[]).includes(agent))) return undefined;
  const record: TaskRecord = {
    task,
    window: typeof data.window === 'string' ? data.window : task.toLowerCase(),
    session: typeof data.session === 'string' ? data.session : 'agentctl',
    agent: agent as RecordAgent,
    model: typeof data.model === 'string' ? data.model : 'default',
    effort: effort === 'unknown' || (EFFORTS as readonly unknown[]).includes(effort) ? (effort as RecordEffort) : 'high',
    ...(data.perf && typeof data.perf === 'object' ? { perf: data.perf as PerfSpec } : {}),
    ...(typeof data.placement_reason === 'string' ? { placementReason: data.placement_reason } : {}),
    ...(typeof data.reuse_worktree === 'string' ? { reuseWorktree: data.reuse_worktree } : {}),
    ...(typeof data.remote_cwd === 'string' ? { remoteCwd: data.remote_cwd } : {}),
    repos: Array.isArray(data.repos) ? (data.repos as ResolvedRepo[]) : [],
    links: Array.isArray(data.links) ? (data.links as Link[]) : [],
    env: isObject(data.env) ? (data.env as Record<string, string>) : {},
    report: typeof data.report === 'string' ? data.report : '',
    started: typeof data.started === 'string' ? data.started : '',
    requested: { agent: 'claude', model: 'default', effort: 'high' },
  };
  if (typeof data.host === 'string') record.host = data.host;
  if (typeof data.remote_report === 'string') record.remoteReport = data.remote_report;
  if (typeof data.remote_dir === 'string') record.remoteDir = data.remote_dir;
  record.requested = parseOrder(data.requested) ?? {
    agent: record.agent === 'unknown' ? 'claude' : record.agent,
    model: record.model,
    effort: record.effort === 'unknown' ? 'high' : record.effort,
  };
  if (isObject(data.observed) && typeof data.observed.model === 'string' && typeof data.observed.effort === 'string' && typeof data.observed.cliVersion === 'string') record.observed = data.observed as TaskRecord['observed'];
  if (typeof data.observed_warning === 'string') record.observedWarning = data.observed_warning;
  if (typeof data.model_class === 'string') record.modelClass = data.model_class;
  if (data.matrix_rewritten === true) record.matrixRewritten = true;
  if (typeof data.banned_rewritten === 'string') record.bannedRewritten = data.banned_rewritten;
  if (typeof data.speed === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(data.speed)) record.speed = data.speed;
  for (const [key, field] of [['delivery_output_baseline', 'deliveryOutputBaseline'], ['delivery_id', 'deliveryId'], ['delivery_started_at', 'deliveryStartedAt'], ['delivery_report_baseline', 'deliveryReportBaseline'], ['report_message_warning', 'reportMessageWarning'], ['report_confirmed', 'reportConfirmed'], ['pending_prompt', 'pendingPrompt'], ['prompt_sent_at', 'promptSentAt'], ['prompt_error', 'promptError'], ['delivery_field', 'deliveryField'], ['delivery_source', 'deliverySource'], ['delivery_enter_at', 'deliveryEnterAt']] as const) if (typeof data[key] === 'string') record[field] = data[key];
  if (['delivered', 'queued-in-agent', 'queued-in-agent-confirmed', 'not-delivered-in-field', 'stale'].includes(String(data.delivery_result))) record.deliveryResult = data.delivery_result as TaskRecord['deliveryResult'];
  for (const [key, field] of [['delivery_enters', 'deliveryEnters'], ['delivery_echo_baseline', 'deliveryEchoBaseline']] as const) if (typeof data[key] === 'number') record[field] = data[key];
  if (['launching', 'pending', 'sending', 'confirming', 'sent', 'needs-attention', 'needs-input'].includes(String(data.prompt_delivery))) record.promptDelivery = data.prompt_delivery as TaskRecord['promptDelivery'];
  if (data.prompt_kind === 'initial' || data.prompt_kind === 'followup') record.promptKind = data.prompt_kind;
  if (typeof data.delivery_was_busy === 'boolean') record.deliveryWasBusy = data.delivery_was_busy;
  if (typeof data.delivery_queue_sign === 'boolean') record.deliveryQueueSign = data.delivery_queue_sign;
  if (typeof data.attempt === 'number') record.attempt = data.attempt;
  if (typeof data.outputs_protocol === 'number') record.outputsProtocol = data.outputs_protocol;
  for (const [key, field] of [['attempt_id', 'attemptId'], ['attempt_started', 'attemptStarted'], ['attempt_report_baseline', 'attemptReportBaseline'], ['turn_ended_at', 'turnEndedAt'], ['summary_delivered', 'summaryDelivered']] as const) if (typeof data[key] === 'string') record[field] = data[key];
  if (typeof data.window_id === 'string' && /^@\d+$/.test(data.window_id)) record.windowId = data.window_id;
  if (typeof data.launch_at === 'string') record.launchAt = data.launch_at;
  if (data.launch_retried === true) record.launchRetried = true;
  if (data.switched_by === 'flag' || data.switched_by === 'limit') record.switchedBy = data.switched_by;
  if (typeof data.review_of === 'string') record.reviewOf = data.review_of;
  if (data.review_mode === 'readonly-on-author') record.reviewMode = data.review_mode;
  if (typeof data.review_freshness === 'string') record.reviewFreshness = data.review_freshness;
  if (isObject(data.review)) record.review = data.review as ReviewSettings;
  if (isObject(data.auto_review)) record.autoReview = data.auto_review as unknown as AutoReviewSource;
  const owner = chatOwner(data.owner);
  if (owner) record.owner = owner;
  if (typeof data.cohort === 'string' && data.cohort !== '') record.cohort = data.cohort;
  if (Array.isArray(data.report_alt) && data.report_alt.every((x: unknown) => typeof x === 'string')) record.reportAlt = data.report_alt as string[];
  if (typeof data.agent_cli_version === 'string') record.agentCliVersion = data.agent_cli_version;
  if (typeof data.report_candidate === 'string') record.reportCandidate = data.report_candidate;
  if (typeof data.report_complete_hash === 'string') record.reportCompleteHash = data.report_complete_hash;
  if (typeof data.report_source === 'string' && data.report_source !== '') record.reportSource = data.report_source;
  if (typeof data.report_copied === 'string') record.reportCopied = data.report_copied;
  if (typeof data.report_source_mtime === 'string') record.reportSourceMtime = data.report_source_mtime;
  if (typeof data.pulled === 'string') record.pulled = data.pulled;
  if (typeof data.adopted === 'string') record.adopted = data.adopted;
  if (data.keep_cache === true) record.keepCache = true;
  if (data.integration === true) record.integration = true;
  if (data.pin === true) record.pin = true;
  if (data.weight === 'heavy' || data.weight === 'normal') record.weight = data.weight;
  if (data.remote_control === true) record.remoteControl = true;
  if (typeof data.superseded_by === 'string') record.supersededBy = data.superseded_by;
  if (typeof data.continues === 'string') record.continues = data.continues;
  if (typeof data.hidden === 'boolean') record.hidden = data.hidden;
  if (data.closed === true) record.closed = true;
  if (typeof data.closed_at === 'string') record.closedAt = data.closed_at;
  if (data.cancelled === true) record.cancelled = true;
  if (typeof data.cancelled_at === 'string') record.cancelledAt = data.cancelled_at;
  if (typeof data.cancel_reason === 'string') record.cancelReason = data.cancel_reason;
  if (data.cancel_source === 'cli' || data.cancel_source === 'board' || data.cancel_source === 'mcp') record.cancelSource = data.cancel_source;
  return record;
}

function parseOrder(v: unknown): Order | undefined {
  if (!isObject(v)) return undefined;
  const { agent, model, effort } = v;
  if (!(AGENT_NAMES as readonly unknown[]).includes(agent) || typeof model !== 'string') return undefined;
  if (!(EFFORTS as readonly unknown[]).includes(effort)) return undefined;
  return { agent: agent as AgentName, model, effort: effort as Effort };
}

/** Where `agentctl archive` moves the state of closed tasks: next to the state folder (`~/.agentctl/archive`). */
export function archiveDir(config: GlobalConfig): string {
  return path.join(path.dirname(config.stateDir), 'archive');
}

function recordsIn(dir: string): TaskRecord[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const records: TaskRecord[] = [];
  for (const name of entries.sort()) {
    const record = readRecordFile(path.join(dir, name, 'TASK.md'));
    if (record) records.push(record);
  }
  return records;
}

/** All tasks agentctl knows about (state folders holding an agentctl-written TASK.md), closed ones included. */
export function listTaskRecords(config: GlobalConfig): TaskRecord[] {
  return recordsIn(config.stateDir);
}

/** Tasks whose state folder sits in the archive (moved there by `agentctl archive`, or by hand). They are closed, whatever their TASK.md says. */
export function listArchivedRecords(config: GlobalConfig): TaskRecord[] {
  return recordsIn(archiveDir(config));
}

/** One scan of both record stores. */
export interface RecordScan {
  current: TaskRecord[];
  archived: TaskRecord[];
  all: TaskRecord[];
}

interface CachedRecordFile {
  version: string | undefined;
  record: TaskRecord | undefined;
}

/** Parsed TASK.md files per scanned directory; an unchanged file (same reusable high-resolution file version) is not read again. */
const recordScanCache = new Map<string, Map<string, CachedRecordFile>>();
const activeRecordIndexes = new Map<string, Set<TaskRecordIndex>>();

/** A committed local write is visible before the filesystem watch notification arrives. */
export function invalidateTaskRecord(file: string): void {
  const directory = path.dirname(file), root = path.dirname(directory);
  parsedHeaders.delete(file);
  recordScanCache.get(root)?.delete(file);
  for (const index of activeRecordIndexes.get(root) ?? []) index.markChanged(path.basename(directory));
}

// Yield during synchronous board reads. Watch's asynchronous reads keep a bounded number of files open.
const SCAN_CHUNK = 25;
const ASYNC_SCAN_CONCURRENCY = 96;

async function readTaskDirectory(dir: string): Promise<string[]> {
  try { return await fs.promises.readdir(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function scanNames<T>(names: readonly string[], scan: (name: string) => Promise<T>): Promise<T[]> {
  const results = new Array<T>(names.length);
  let next = 0;
  const worker = async () => {
    for (let index = next++; index < names.length; index = next++) results[index] = await scan(names[index]!);
  };
  await Promise.all(Array.from({length: Math.min(ASYNC_SCAN_CONCURRENCY, names.length)}, worker));
  return results;
}

export async function scanRecordsIn(dir: string, asyncIO: boolean): Promise<TaskRecord[]> {
  let files = recordScanCache.get(dir);
  if (!files) {
    files = new Map();
    recordScanCache.set(dir, files);
  }
  let names: string[];
  if (asyncIO) names = (await readTaskDirectory(dir)).sort();
  else {
    try { names = fs.readdirSync(dir).sort(); }
    catch { names = []; }
  }
  const prefix = `${dir}${path.sep}`;
  const seen = new Set<string>();
  const records: TaskRecord[] = [];
  const scan = async (name: string) => {
    const file = path.join(dir, name, 'TASK.md');
    seen.add(file);
    let st: fs.BigIntStats | undefined;
    try {
      st = asyncIO ? await fs.promises.lstat(file, { bigint: true }) : fs.lstatSync(file, { bigint: true });
    } catch {
      files.delete(file);
    }
    if (st) {
      const version = fileVersion(st);
      const key = `task:${file}`;
      const hit = files.get(file) ?? pollCacheGet<{ version: string; record: TaskRecord }>(key, version);
      if (version !== undefined && hit?.version === version) {
        return hit.record;
      } else {
        let record: TaskRecord | undefined;
        try {
          record = asyncIO ? await readRecordFileAsync(file, st) : readRecordFile(file);
        } catch {
          record = undefined;
        }
        files.set(file, { version, record });
        if (record) pollCacheSet(key, version, { version, record });
        return record;
      }
    }
  };
  if (asyncIO) {
    for (const record of await scanNames(names, scan)) if (record) records.push(record);
  } else {
    for (let i = 0; i < names.length; i += SCAN_CHUNK) {
      for (const name of names.slice(i, i + SCAN_CHUNK)) {
        const record = await scan(name);
        if (record) records.push(record);
      }
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  for (const key of files.keys()) if (key.startsWith(prefix) && !seen.has(key)) files.delete(key);
  return records;
}

/**
 * PRODSHAPE0303: only macOS (FSEvents) and Windows watch a tree natively. On Linux Node emulates `recursive: true` by walking the whole
 * tree synchronously with readdirSync and one inotify watch per entry: 17-55 s of a blocked event loop in the first prodshape tick.
 */
export const NATIVE_RECURSIVE_WATCH = process.platform === 'darwin' || process.platform === 'win32';

/** A watcher-owned active-task index. Periodic reconciliation covers platforms that drop watch events. */
export class TaskRecordIndex {
  /**
   * Without a native recursive watch the index watches the root (task folders added or removed) and each task folder on its own, one level
   * deep and never recursively: a TASK.md change still marks only its task, and no tree under a task folder is walked.
   */
  private readonly recursiveWatch: boolean;
  constructor(recursiveWatch = NATIVE_RECURSIVE_WATCH) { this.recursiveWatch = recursiveWatch; }
  private readonly records = new Map<string, TaskRecord>();
  private readonly folders = new Map<string, fs.FSWatcher>();
  private readonly changed = new Set<string>();
  private root?: string;
  private watcher?: fs.FSWatcher;
  private rootVersion?: string;
  private reconcileAt = 0;
  private pending: Promise<TaskRecord[]> | undefined;
  private generation = 0;

  current(config: GlobalConfig, now: number, root = config.stateDir): Promise<TaskRecord[]> {
    if (this.root !== root) {
      this.close();
      this.root = root;
      let indexes = activeRecordIndexes.get(root);
      if (!indexes) activeRecordIndexes.set(root, indexes = new Set());
      indexes.add(this);
    }
    if (this.pending) return this.pending;
    if (!this.watcher) {
      try {
        this.watcher = fs.watch(root, {recursive: this.recursiveWatch, persistent: false}, (_event, file) => {
          if (!file) { this.reconcileAt = 0; return; }
          // Root-only watch: `file` is a task folder that appeared, vanished or was touched.
          const [window, leaf] = file.split(path.sep);
          if (window && (!leaf || leaf === 'TASK.md')) this.markChanged(window);
        });
        this.reconcileAt = 0;
        this.watcher.on('error', () => this.close());
      } catch { /* a missing state directory will be retried */ }
    }
    const generation = this.generation;
    const pending = this.refresh(root, now, generation).finally(() => { if (this.pending === pending) this.pending = undefined; });
    this.pending = pending;
    return pending;
  }

  markChanged(window: string): void { this.changed.add(window); }

  private async refresh(root: string, now: number, generation: number): Promise<TaskRecord[]> {
    const stat = await fs.promises.stat(root, {bigint: true}).catch(() => undefined);
    if (this.generation !== generation) return [];
    const version = stat && fileVersion(stat);
    if (now >= this.reconcileAt) {
      const all = await scanRecordsIn(root, true);
      if (this.generation !== generation) return [];
      this.reconcileAt = now + 60_000;
      this.records.clear();
      for (const record of all) this.records.set(record.window, record);
    } else if (version === undefined || version !== this.rootVersion) {
      // A new or moved state directory is visible even before the recursive watcher delivers its callback; an unknown (racy) version is a change.
      const names = new Set(await readTaskDirectory(root));
      if (this.generation !== generation) return [];
      for (const window of this.records.keys()) if (!names.has(window)) this.records.delete(window);
      for (const window of names) if (!this.records.has(window)) this.changed.add(window);
    }
    this.rootVersion = version;
    const changes = [...this.changed];
    this.changed.clear();
    const superseded = new Set<string>();
    const refreshRecord = async (window: string) => {
      const added = !this.records.has(window);
      const file = path.join(root, window, 'TASK.md');
      const stat = await fs.promises.lstat(file, {bigint: true}).catch(() => undefined);
      const version = stat && fileVersion(stat);
      const files = recordScanCache.get(root);
      const cached = files?.get(file);
      const record = !stat ? undefined : version !== undefined && cached?.version === version ? cached.record : await readRecordFileAsync(file, stat);
      if (this.generation !== generation) return;
      if (stat) files?.set(file, {version, record});
      else files?.delete(file);
      if (record) {
        this.records.set(window, record);
        if (added && record.continues) {
          const previous = windowName(record.continues);
          if (this.records.has(previous)) superseded.add(previous);
        }
      } else this.records.delete(window);
    };
    await scanNames(changes, refreshRecord);
    // A move can create a new folder before the old header's fs.watch event is delivered.
    for (const window of changes) superseded.delete(window);
    await scanNames([...superseded], refreshRecord);
    if (!this.recursiveWatch && this.watcher) await this.watchFolders(root, generation, changes);
    return [...this.records.values()];
  }

  /** PRODSHAPE0303: one non-recursive watch per task folder, added in chunks so a cold start of 1500 tasks never holds the event loop. */
  // A folder the root watch reported is watched before its TASK.md exists (`new` creates the folder first, the header after it).
  private async watchFolders(root: string, generation: number, touched: readonly string[]): Promise<void> {
    for (const [window, watcher] of this.folders) {
      if (!this.records.has(window) && !fs.existsSync(path.join(root, window))) { watcher.close(); this.folders.delete(window); }
    }
    let added = 0;
    for (const window of new Set([...this.records.keys(), ...touched])) {
      if (this.generation !== generation) return;
      if (this.folders.has(window)) continue;
      // Root files (watch-progress.json, snapshots) are reported too: only folders are task folders.
      if (!this.records.has(window) && !(await fs.promises.lstat(path.join(root, window)).catch(() => undefined))?.isDirectory()) continue;
      if (this.generation !== generation || this.folders.has(window)) continue;
      try {
        const watcher = fs.watch(path.join(root, window), {persistent: false}, (_event, file) => { if (!file || file === 'TASK.md') this.markChanged(window); });
        watcher.on('error', () => { watcher.close(); if (this.folders.get(window) === watcher) this.folders.delete(window); this.reconcileAt = 0; });
        this.folders.set(window, watcher);
      } catch (error) {
        // A vanished or non-folder entry needs no watch; anything else falls back to the next full scan.
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) this.reconcileAt = 0;
      }
      if (++added % 200 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  }

  close(): void {
    if (this.root) {
      const indexes = activeRecordIndexes.get(this.root);
      indexes?.delete(this);
      if (!indexes?.size) activeRecordIndexes.delete(this.root);
    }
    this.watcher?.close();
    this.watcher = undefined;
    for (const watcher of this.folders.values()) watcher.close();
    this.folders.clear();
    this.root = undefined;
    this.pending = undefined;
    this.generation++;
    this.reconcileAt = 0;
    this.rootVersion = undefined;
    this.records.clear();
    this.changed.clear();
  }
}

/**
 * The records of both stores with an in-process cache: unchanged TASK.md files are not read or parsed again. The board calls
 * this on every refresh and hands the one list to every consumer; one-shot commands keep listTaskRecords/listArchivedRecords.
 * Callers must not mutate the returned records: they are the cache (collectStatus works on copies).
 */
export async function snapshotRecords(config: GlobalConfig, asyncIO = false): Promise<RecordScan> {
  const [current, archived] = await Promise.all([scanRecordsIn(config.stateDir, asyncIO), scanRecordsIn(archiveDir(config), asyncIO)]);
  return { current, archived, all: [...current, ...archived] };
}

/** RETAIN0291: the live inventory of watch – the state folder only, never the archive folder. */
export async function currentRecords(config: GlobalConfig, asyncIO = false): Promise<{ current: TaskRecord[]; archived: TaskRecord[] }> {
  return { current: await scanRecordsIn(config.stateDir, asyncIO), archived: [] };
}

/** Bounded full-ID lookup for queue authors: current canonical folder, then its archive folder. */
export function readTaskRecordById(config: GlobalConfig, task: string): TaskRecord | undefined {
  if (!TASK_ID.test(task.toUpperCase())) return undefined;
  const window = windowName(task);
  const current = readTaskRecord(config, window);
  if (current) return current;
  try { return readRecordFile(path.join(archiveDir(config), window, 'TASK.md')); }
  catch { return undefined; }
}

/** A task by its ID (any case), current first, else in the archive: one lookup for everything that needs "the record of that task". */
export function findRecordAnywhere(config: GlobalConfig, task: string): TaskRecord | undefined {
  const wanted = task.toLowerCase();
  return readTaskRecordById(config, task) ?? listTaskRecords(config).find((r) => r.task.toLowerCase() === wanted) ?? listArchivedRecords(config).find((r) => r.task.toLowerCase() === wanted);
}

/** Set one key in the YAML header of an existing TASK.md; the body (prompt, follow-ups) and the other keys stay as they are. */
export async function setHeaderField(runner: Runner, file: string, key: string, value: string | number | boolean | null): Promise<boolean> {
  return setHeaderFields(runner, file, { [key]: value });
}

/** Set several keys of the header in one write; `null` removes the key. */
export async function setHeaderFields(runner: Runner, file: string, fields: Record<string, string | number | boolean | null | NonNullable<TaskRecord['observed']>>): Promise<boolean> {
  let entered = false;
  const change = async () => {
  entered = true;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  const match = /^---\n([\s\S]*?)\n---(?=\n|$)/.exec(text.replace(/\r\n/g, '\n'));
  if (!match) return false;
  const doc = YAML.parseDocument(match[1] as string);
  for (const [key, value] of Object.entries(fields)) {
    if (value === null) doc.delete(key);
    else doc.set(key, value);
  }
  const rest = text.replace(/\r\n/g, '\n').slice(match[0].length);
  try { await runner.writeFile(file, `---\n${doc.toString().trimEnd()}\n---${rest}`); }
  catch (error) { noteStateWriteFailure(file, error); throw error; }
  if (!runner.dryRun) invalidateTaskRecord(file);
  return true;
  };
  try { return runner.dryRun ? await change() : await withStateWriteLock(taskLock(file), change); } catch (error) { if (!entered) noteStateWriteFailure(file, error); throw error; }
}

/** Names of the files that are agentctl state, not agent output: moved out of the cache by the migration. */
const LEGACY_STATE_FILES = ['TASK.md', 'setup.log'];

/**
 * Older versions kept TASK.md and setup.log in `<cache>/<task>/`, where an agent tidying its directory could delete them.
 * Move them to `<state_dir>/<task>/`. A folder is only touched when its TASK.md was written by agentctl.
 * Returns one message per migrated task; never overwrites existing state.
 */
export function migrateLegacyState(config: GlobalConfig): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(config.cache);
  } catch {
    return [];
  }
  const messages: string[] = [];
  for (const name of entries.sort()) {
    const legacyDir = path.join(config.cache, name);
    let text: string;
    try {
      text = fs.readFileSync(path.join(legacyDir, 'TASK.md'), 'utf8');
    } catch {
      continue;
    }
    if (!parseTaskRecord(text)) continue;
    const target = path.join(config.stateDir, name);
    if (fs.existsSync(path.join(target, 'TASK.md'))) {
      messages.push(`migration: ${name}: ${path.join(target, 'TASK.md')} already exists, left ${path.join(legacyDir, 'TASK.md')} in place (remove it by hand if it is stale)`);
      continue;
    }
    fs.mkdirSync(target, { recursive: true });
    const moved: string[] = [];
    for (const file of LEGACY_STATE_FILES) {
      const from = path.join(legacyDir, file);
      const to = path.join(target, file);
      if (!fs.existsSync(from) || fs.existsSync(to)) continue;
      const copied = withFileLockSync(taskLock(to), () => {
        if (!fs.existsSync(from) || fs.existsSync(to)) return false;
        atomicWriteFile(to, fs.readFileSync(from)); fs.rmSync(from);
        return true;
      });
      if (copied) moved.push(file);
    }
    messages.push(`migration: moved ${moved.join(' and ')} of ${name} from ${legacyDir} to ${target} (agentctl state now lives outside the agents' directories)`);
  }
  return messages;
}

export interface AdoptInput {
  task: string;
  window: string;
  report: string;
  agent?: AgentName;
  model?: string;
  effort?: Effort;
  worktree?: string;
  session: string;
}

/** Rebuild a task record from what is still known: the report path, window and optionally worktree, agent, model, effort. */
export function recordForAdopt(input: AdoptInput, nowMs: number): TaskRecord {
  const agent: RecordAgent = input.agent ?? 'unknown';
  const effort: RecordEffort = input.effort ?? 'unknown';
  const model = input.model ?? 'unknown';
  return {
    task: input.task,
    window: input.window,
    session: input.session,
    agent,
    model,
    effort,
    repos: input.worktree ? [{ path: input.worktree, worktree: input.worktree }] : [],
    links: [],
    env: {},
    report: input.report,
    // Unknown: status then counts any existing report as ready.
    started: '',
    requested: { agent: input.agent ?? 'claude', model: input.model ?? 'default', effort: input.effort ?? 'high' },
    adopted: new Date(nowMs).toISOString(),
  };
}
