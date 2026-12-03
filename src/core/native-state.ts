import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { GlobalConfig } from './config.ts';
import type { TaskRecord } from './taskstore.ts';
import { taskDir } from './taskstore.ts';
import { readTaskSessions } from './usage.ts';
import { agentHomes, UsageReader } from './usage-sources.ts';
import { isObject } from './util.ts';

/*
 * ACTL-0275 A: a task's state from the agents' own files instead of its screen (prototype: spike/ACTL-0267/sessions/parse.ts).
 * - Claude Code keeps one `~/.claude/sessions/<pid>.json` per live process (status idle|busy|shell, sessionId, tmux
 *   "session:@window.%pane") and a transcript `~/.claude/projects/<cwd>/<session>.jsonl`: a turn starts with a `user` record that
 *   has `promptSource` and ends with `system/turn_duration`; an unanswered AskUserQuestion tool_use is a question.
 * - Codex keeps a rollout `~/.codex/sessions/YYYY/MM/DD/rollout-*-<thread>.jsonl`: task_started / task_complete / turn_aborted
 *   bracket a turn and an unanswered request_user_input call is a question.
 * Files are read from the end (64 KB, growing to 1 MB until a turn boundary shows up) and parsed again only when they grew.
 * The status collection uses this to skip `tmux capture-pane` for windows whose state the files settle (status.ts); the screen
 * stays the fallback for everything the files cannot tell (dialogs, limits, background shells, the first turn of a Codex task).
 */

export type NativePhase = 'starting' | 'working' | 'needs-input' | 'turn-done' | 'interrupted' | 'unknown';

export interface NativeState {
  provider: 'claude' | 'codex';
  phase: NativePhase;
  sessionId?: string;
  turnId?: string;
  turnStartedAt?: number;
  turnEndedAt?: number;
  waiting?: { kind: 'question' | 'approval'; text: string };
  lastAssistant?: string;
  /** The turn began before the part of the file that was read. */
  truncated: boolean;
}

const obj = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const time = (v: unknown): number | undefined => {
  const t = typeof v === 'string' ? Date.parse(v) : typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : NaN;
  return Number.isFinite(t) ? t : undefined;
};

/** The last `maxBytes` of a file as complete lines (a first partial line is dropped). Session files reach hundreds of MB. */
export function tailLines(file: string, maxBytes: number): { lines: string[]; truncated: boolean; size: number } {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return { lines: lines.filter(Boolean), truncated: start > 0, size };
  } finally {
    fs.closeSync(fd);
  }
}

function records(lines: string[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const l of lines) { try { out.push(obj(JSON.parse(l))); } catch { /* torn last line while the agent writes */ } }
  return out;
}

const textOf = (content: unknown): string => Array.isArray(content) ? content.map((c) => (obj(c).type === 'text' ? String(obj(c).text ?? '') : '')).filter(Boolean).join('\n') : typeof content === 'string' ? content : '';

/** Claude Code transcript lines. */
export function parseClaudeTranscript(lines: string[], truncated = false): NativeState {
  const st: NativeState = { provider: 'claude', phase: 'unknown', truncated };
  const pending = new Map<string, { name: string; text: string }>();
  let sawStart = false;
  for (const r of records(lines)) {
    st.sessionId ??= typeof r.sessionId === 'string' ? r.sessionId : undefined;
    const at = time(r.timestamp);
    if (r.type === 'user' && typeof r.promptSource === 'string') {
      sawStart = true;
      st.phase = 'working'; st.turnStartedAt = at; st.turnEndedAt = undefined; st.waiting = undefined; pending.clear();
      st.turnId = typeof r.promptId === 'string' ? r.promptId : typeof r.uuid === 'string' ? r.uuid : undefined;
      continue;
    }
    if (r.type === 'user') {
      for (const c of Array.isArray(obj(r.message).content) ? (obj(r.message).content as unknown[]) : []) if (obj(c).type === 'tool_result') pending.delete(String(obj(c).tool_use_id));
      if (st.phase === 'needs-input' && ![...pending.values()].some((p) => p.name === 'AskUserQuestion')) { st.phase = 'working'; st.waiting = undefined; }
      continue;
    }
    if (r.type === 'assistant') {
      const m = obj(r.message);
      const text = textOf(m.content);
      if (text) st.lastAssistant = text;
      for (const c of Array.isArray(m.content) ? (m.content as unknown[]) : []) {
        const b = obj(c);
        if (b.type !== 'tool_use') continue;
        const questions = obj(b.input).questions;
        pending.set(String(b.id), { name: String(b.name), text: Array.isArray(questions) ? String(obj(questions[0]).question ?? '') : '' });
      }
      const ask = [...pending.values()].find((p) => p.name === 'AskUserQuestion');
      if (ask) { st.phase = 'needs-input'; st.waiting = { kind: 'question', text: ask.text }; }
      else if (st.phase !== 'turn-done') st.phase = 'working';
      continue;
    }
    if (r.type === 'system' && r.subtype === 'turn_duration') {
      st.phase = 'turn-done'; st.turnEndedAt = at; st.waiting = undefined;
      if (st.turnStartedAt === undefined && at !== undefined) st.turnStartedAt = at - num(r.durationMs);
      st.turnId ??= at !== undefined ? `end:${at}` : undefined;
    }
  }
  if (!sawStart && st.phase === 'unknown' && !truncated) st.phase = 'starting';
  return st;
}

/** Codex rollout lines. */
export function parseCodexRollout(lines: string[], truncated = false): NativeState {
  const st: NativeState = { provider: 'codex', phase: truncated ? 'unknown' : 'starting', truncated };
  const asks = new Map<string, string>();
  for (const r of records(lines)) {
    const p = obj(r.payload);
    if (r.type === 'session_meta') { st.sessionId = String(p.id ?? p.session_id ?? ''); continue; }
    if (r.type === 'response_item') {
      if (p.type === 'function_call' && /(?:^|[.:/])request_user_input(?:_async)?$/.test(String(p.name))) {
        let q = '';
        try { q = String(obj((obj(JSON.parse(String(p.arguments ?? '{}'))).questions as unknown[] | undefined)?.[0]).question ?? ''); } catch { /* arguments still being written */ }
        asks.set(String(p.call_id), q); st.phase = 'needs-input'; st.waiting = { kind: 'question', text: q };
      } else if (p.type === 'function_call_output' && asks.delete(String(p.call_id)) && asks.size === 0 && st.phase === 'needs-input') { st.phase = 'working'; st.waiting = undefined; }
      else if (p.type === 'message' && p.role === 'assistant') { const t = Array.isArray(p.content) ? (p.content as unknown[]).map((c) => String(obj(c).text ?? '')).join('') : ''; if (t) st.lastAssistant = t; }
      continue;
    }
    if (r.type !== 'event_msg') continue;
    if (p.type === 'task_started') { st.phase = 'working'; st.turnId = String(p.turn_id ?? r.timestamp ?? ''); st.turnStartedAt = time(p.started_at) ?? time(r.timestamp); st.turnEndedAt = undefined; st.waiting = undefined; asks.clear(); }
    else if (p.type === 'task_complete') { st.phase = 'turn-done'; st.turnEndedAt = time(p.completed_at) ?? time(r.timestamp); st.waiting = undefined; if (typeof p.last_agent_message === 'string') st.lastAssistant = p.last_agent_message; }
    else if (p.type === 'turn_aborted') { st.phase = 'interrupted'; st.turnEndedAt = time(r.timestamp); }
  }
  return st;
}

/** A turn boundary is in the lines: no need to read further back. */
const BOUNDARY = { claude: /"promptSource"|"subtype":"turn_duration"/, codex: /"type":"(?:task_started|task_complete|turn_aborted|session_meta)"/ };
export const TAIL_START = 64 * 1024;
export const TAIL_MAX = 1024 * 1024;

const parsed = new Map<string, { size: number; mtimeMs: number; state: NativeState }>();
/** Parsed tails, keyed by file and its size+mtime: an unchanged file is not read again. */
export function readSessionFile(provider: 'claude' | 'codex', file: string): NativeState | undefined {
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch { return undefined; }
  const hit = parsed.get(file);
  if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.state;
  let state: NativeState | undefined;
  try {
    for (let bytes = TAIL_START; ; bytes *= 4) {
      const tail = tailLines(file, bytes);
      if (!tail.truncated || bytes >= TAIL_MAX || tail.lines.some((l) => BOUNDARY[provider].test(l))) {
        state = provider === 'claude' ? parseClaudeTranscript(tail.lines, tail.truncated) : parseCodexRollout(tail.lines, tail.truncated);
        break;
      }
    }
  } catch { return undefined; }
  if (parsed.size > 2000) parsed.delete(parsed.keys().next().value!);
  parsed.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, state });
  return state;
}

// ---- the Claude session registry

export interface ClaudeLive { pid: number; sessionId: string; status: string; statusUpdatedAt: number; windowId?: string; paneId?: string }

/** `~/.claude/sessions/<pid>.json`, keyed by tmux window id ("@12"); entries of dead processes are left out. */
export function readClaudeRegistry(dir: string, alive: (pid: number) => boolean = pidAlive): Map<string, ClaudeLive> {
  const out = new Map<string, ClaudeLive>();
  let names: string[];
  try { names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)); } catch { return out; }
  for (const n of names) {
    let d: Record<string, unknown>;
    try { d = obj(JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'))); } catch { continue; }
    const pid = num(d.pid) || Number(n.slice(0, -5));
    if (!alive(pid)) continue;
    const tmux = typeof d.tmux === 'string' ? /(@\d+)(?:\.(%\d+))?$/.exec(d.tmux) : null;
    const live: ClaudeLive = { pid, sessionId: String(d.sessionId ?? ''), status: String(d.status ?? 'unknown'), statusUpdatedAt: num(d.statusUpdatedAt), ...(tmux?.[1] ? { windowId: tmux[1] } : {}), ...(tmux?.[2] ? { paneId: tmux[2] } : {}) };
    out.set(live.windowId ?? `pid:${pid}`, live);
  }
  return out;
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export const claudeRegistryDir = (config: GlobalConfig, record?: Pick<TaskRecord, 'env'>): string => path.join(record?.env.CLAUDE_CONFIG_DIR ?? agentHomes(config).claude ?? path.join(os.homedir(), '.claude'), 'sessions');

// ---- one task

/** The session a hook pinned (SessionStart / UserPromptSubmit): `<state_dir>/<task>/native-session.json`. */
export const nativeSessionFile = (config: GlobalConfig, window: string): string => path.join(taskDir(config, window), 'native-session.json');

export interface PinnedSession { sessionId: string; transcript?: string; at: string; source: string }

export function readPinnedSession(config: GlobalConfig, window: string): PinnedSession | undefined {
  try {
    const d = obj(JSON.parse(fs.readFileSync(nativeSessionFile(config, window), 'utf8')));
    return typeof d.sessionId === 'string' && typeof d.at === 'string' ? { sessionId: d.sessionId, ...(typeof d.transcript === 'string' ? { transcript: d.transcript } : {}), at: d.at, source: String(d.source ?? '') } : undefined;
  } catch { return undefined; }
}

const rollouts = new Map<string, string>();
/** The session file of a task: the pinned Claude transcript (hook, else the statusLine tap), the Codex rollout of its thread. */
export function sessionFileOf(config: GlobalConfig, record: TaskRecord): string | undefined {
  if (record.agent === 'claude') {
    const pinned = readPinnedSession(config, record.window);
    const startedMs = Date.parse(record.attemptStarted ?? record.started);
    if (pinned?.transcript && !(Date.parse(pinned.at) < startedMs)) return pinned.transcript;
    return readTaskSessions(config, record.window).claude.filter((s) => s.transcript).at(-1)?.transcript;
  }
  if (record.agent === 'codex') {
    const id = readTaskSessions(config, record.window).codex.at(-1)?.id;
    if (!id) return undefined;
    const known = rollouts.get(id);
    if (known && fs.existsSync(known)) return known;
    const home = record.env.CODEX_HOME ?? agentHomes(config).codex;
    const since = Date.parse(record.started);
    const file = new UsageReader(undefined).codexSessions(home, Number.isNaN(since) ? 0 : since - 86_400_000, Date.now()).reverse().find((f) => f.endsWith(`${id}.jsonl`));
    if (file) { if (rollouts.size > 2000) rollouts.delete(rollouts.keys().next().value!); rollouts.set(id, file); }
    return file;
  }
  return undefined;
}

/** How long a Codex rollout may stay silent in a running turn before the screen is asked (an approval dialog writes nothing). */
export const CODEX_QUIET_MS = 30_000;

export interface NativeVerdict {
  /** working or turn-done when the files settle it; undefined: ask the screen. */
  phase?: 'working' | 'turn-done';
  /** Changes whenever the turn or the registry status changes: a screen captured under another key is not reused. */
  key: string;
  why: string;
  state?: NativeState;
}

/**
 * What the files say about a live task window. Claude: the registry entry of the window must be live and agree with the
 * transcript (busy/shell with a running turn, idle with an ended one); Codex: the rollout of its thread, written within
 * CODEX_QUIET_MS while a turn runs. A pending question, an interrupted turn or a disagreement leave it to the screen.
 */
export function nativeVerdict(config: GlobalConfig, record: TaskRecord, registry: ReadonlyMap<string, ClaudeLive>, now: number): NativeVerdict {
  if (record.agent !== 'claude' && record.agent !== 'codex') return { key: '', why: 'provider without session files' };
  const file = sessionFileOf(config, record);
  if (!file) return { key: '', why: 'no session file pinned yet' };
  const state = readSessionFile(record.agent, file);
  if (!state) return { key: '', why: 'session file unreadable' };
  const turn = state.turnId ?? String(state.turnStartedAt ?? '');
  if (record.agent === 'claude') {
    const live = record.windowId ? registry.get(record.windowId) : undefined;
    if (!live) return { key: '', why: 'no live registry entry for the window', state };
    if (state.sessionId && live.sessionId && state.sessionId !== live.sessionId) return { key: '', why: 'registry and transcript name other sessions', state };
    const key = `claude:${live.status}:${state.phase}:${turn}`;
    if ((live.status === 'busy' || live.status === 'shell') && state.phase === 'working') return { phase: 'working', key, why: `registry ${live.status}, transcript working`, state };
    if (live.status === 'idle' && state.phase === 'turn-done') return { phase: 'turn-done', key, why: 'registry idle, transcript turn-done', state };
    return { key, why: `registry ${live.status}, transcript ${state.phase}`, state };
  }
  const key = `codex:${state.phase}:${turn}`;
  if (state.phase === 'turn-done') return { phase: 'turn-done', key, why: 'rollout task_complete', state };
  if (state.phase === 'working') {
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch { /* rotated */ }
    if (now - mtime <= CODEX_QUIET_MS) return { phase: 'working', key, why: 'rollout task_started, written recently', state };
    return { key: `${key}:quiet`, why: 'rollout quiet in a running turn (an approval dialog writes nothing)', state };
  }
  return { key, why: `rollout ${state.phase}`, state };
}
