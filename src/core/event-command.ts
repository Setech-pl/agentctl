import { pollJson } from './poll-cache.ts';
import { readTaskSessions, sessionsFile } from './usage.ts';
import { DEFAULT_PROVIDERS } from './providers/types.ts';
import { provider, alternatives, PROVIDER_IDS } from './providers/registry.ts';
import { holdLimitedTask } from './limited.ts';
import { collectStatus } from './status.ts';
import { journalOutputs } from './outputs.ts';
import { reviewTick } from './review.ts';
import { inspectReport } from './report-state.ts';
import fs from 'node:fs';
import path from 'node:path';
import { Alerts } from './alert.ts';
import type { AgentName } from './config.ts';
import type { Context } from './context.ts';
import { extractQuestion, parseClaudeEvent, parseCodexEvent } from './events.ts';
import type { AgentEvent, ClaudeKind } from './events.ts';
import { classifyScreen } from './state.ts';
import type { EventKind } from './state.ts';
import { listTaskRecords, taskDir, setHeaderField, taskFile } from './taskstore.ts';
import type { TaskRecord } from './taskstore.ts';
import { recordEvent } from './history.ts';
import { rememberSession, sessionOfStatusLine } from './usage-tap.ts';
import { recordJournal } from './journal.ts';
import { readVerdict } from './verdict.ts';
import { syncReport } from './report-detect.ts';
import { isObject } from './util.ts';
import { nativeSessionFile } from './native-state.ts';

/** Wait for a dialog to be drawn: Claude runs the Notification hook a moment before the screen shows the options. */
const SCREEN_RETRY_MS = 500;

/** The last thing an agent reported about a task: `<state_dir>/<task>/event.json`. The state of the task is taken from it, together with the screen. */
export interface StoredEvent {
  outcome: EventKind;
  /** ISO time. */
  at: string;
  type: string;
  text: string;
}

export function eventFile(ctx: Context, window: string): string {
  return path.join(taskDir(ctx.config, window), 'event.json');
}

export function eventsLogPath(ctx: Context): string {
  return path.join(ctx.config.stateDir, 'events.log');
}

/** The stored event of a task; one from before the task (re)started does not count. */
export function readStoredEvent(config: Context['config'], record: Pick<TaskRecord, 'window' | 'started' | 'attemptStarted'>): StoredEvent | undefined {
  try {
    const data: unknown = pollJson(path.join(taskDir(config, record.window), 'event.json'));
    if (!isObject(data) || typeof data.at !== 'string') return undefined;
    const outcome = data.outcome;
    if (outcome !== 'error' && outcome !== 'needs-input' && outcome !== 'turn-complete' && outcome !== 'limited' && outcome !== 'overloaded') return undefined;
    const startedMs = Date.parse(record.attemptStarted ?? record.started);
    if (!Number.isNaN(startedMs) && Date.parse(data.at) < startedMs) return undefined;
    return { outcome, at: data.at, type: typeof data.type === 'string' ? data.type : '', text: typeof data.text === 'string' ? data.text : '' };
  } catch {
    return undefined;
  }
}

/** "NC-42: raport gotowy – Werdykt: PASS" */
export function reportReadyText(task: string, verdict: string | undefined): string {
  return verdict ? `${task}: raport gotowy – ${verdict}` : `${task}: raport gotowy`;
}

const otherAgent = (a: string, ids: readonly AgentName[]): string => (PROVIDER_IDS as readonly string[]).includes(a) ? alternatives({ providers: [...ids] }, a as AgentName).join(', ') : 'drugiego dostawcę';

export function limitText(record: { task: string; agent: string; pin?: boolean | undefined }, ids: readonly AgentName[] = DEFAULT_PROVIDERS): string {
  const base = `${record.task}: ${record.agent} wyczerpał limit użycia`;
  if (record.pin) return `${base} (zadanie przypięte – pin: true – move go nie przeniesie)`;
  if (ids.length > 2) return `${base} – agentctl move ${record.task} --agent <${ids.filter(id => id !== record.agent).join('|')}> przeniesie zadanie (${otherAgent(record.agent, ids)})`;
  return `${base} – agentctl move ${record.task} przeniesie zadanie na ${otherAgent(record.agent, ids)}`;
}

/** The session the event came from belongs to the task: `usage` counts its tokens for it. */
async function noteSession(ctx: Context, record: TaskRecord, input: EventInput): Promise<void> {
  try {
    const session = provider(input.agent).events.session({ kind: input.kind, payload: input.payload });
    if (session && (input.agent === 'claude' || input.agent === 'glm') && input.kind === 'session-start') {
      // SessionStart may precede transcript creation. Save the resume ID now, but leave transcript selection
      // to the existing prompt/statusLine receipts so an early missing file cannot pin delivery evidence as absent.
      const known = readTaskSessions(ctx.config, record.window);
      if (!(known[input.agent] ?? []).some(entry => entry.id === session.id)) {
        (known[input.agent] ??= []).push(session);
        await ctx.runner.writeFile(sessionsFile(ctx.config, record.window), `${JSON.stringify(known, null, 2)}\n`);
      }
    } else if (session) await rememberSession(ctx.runner, ctx.config, record.window, input.agent, session, input.attempt ?? '');
  } catch {
    // counting tokens must not break an event
  }
}

/** `<state_dir>/<task>/session-end.json`: the reason of the last Claude SessionEnd hook (clear, logout, prompt_input_exit, other). */
export const sessionEndFile = (config: Context['config'], window: string): string => path.join(taskDir(config, window), 'session-end.json');

/** The SessionEnd of this attempt, if one came: the status of a dead window says why the session ended. */
export function readSessionEnd(config: Context['config'], record: Pick<TaskRecord, 'window' | 'started' | 'attemptStarted'>): { at: string; reason: string } | undefined {
  try {
    const data: unknown = JSON.parse(fs.readFileSync(sessionEndFile(config, record.window), 'utf8'));
    if (!isObject(data) || typeof data.at !== 'string' || typeof data.reason !== 'string') return undefined;
    return Date.parse(data.at) < Date.parse(record.attemptStarted ?? record.started) ? undefined : { at: data.at, reason: data.reason };
  } catch { return undefined; }
}

/**
 * ACTL-0275 A: SessionStart and UserPromptSubmit carry session_id and transcript_path: the session file the status reads
 * instead of the screen (native-state.ts). Claude hooks and trusted Codex hooks alike; an empty transcript path is kept out.
 */
async function pinNativeSession(ctx: Context, record: TaskRecord, input: EventInput, now: number): Promise<void> {
  const data = isObject(input.payload) ? input.payload : {};
  const hook = input.kind ?? (typeof data.hook_event_name === 'string' ? data.hook_event_name : '');
  if (!['session-start', 'user-prompt-submit', 'SessionStart', 'UserPromptSubmit'].includes(hook)) return;
  if (typeof data.session_id !== 'string' || data.session_id === '') return;
  const transcript = typeof data.transcript_path === 'string' && data.transcript_path !== '' ? data.transcript_path : undefined;
  await ctx.runner.writeFile(nativeSessionFile(ctx.config, record.window), JSON.stringify({ sessionId: data.session_id, ...(transcript ? { transcript } : {}), at: new Date(now).toISOString(), source: hook }));
}

export interface EventInput {
  attempt?: string | undefined;
  task: string;
  agent: AgentName;
  /** Claude: which hook (the JSON on stdin is `payload`). Codex: absent (the JSON argument is `payload`). */
  kind?: ClaudeKind | undefined;
  payload: unknown;
  /** The notify command the user had in Codex's config: run with the same JSON after ours. */
  forward?: string[] | undefined;
  /** The raw JSON text, given to the forwarded command as it came. */
  rawPayload?: string | undefined;
}

export interface EventResult {
  task: string;
  event: AgentEvent | undefined;
  /** What was announced: the state and the text; undefined when nothing was. */
  announced?: { state: string; text: string; result: 'sent' | 'duplicate' } | undefined;
  note?: string;
}

function logLine(now: number, task: string, agent: string, type: string, rest: string): string {
  return `${new Date(now).toISOString()}  ${task}  ${agent}  ${type}${rest ? `  ${rest}` : ''}\n`;
}

function findRecord(ctx: Context, task: string): TaskRecord | undefined {
  const wanted = task.toLowerCase();
  return listTaskRecords(ctx.config).find((r) => r.task.toLowerCase() === wanted || r.window === wanted);
}

/** The question on the task's screen, if a dialog is open; waits a moment once when the dialog is not drawn yet. */
async function questionOnScreen(ctx: Context, record: TaskRecord): Promise<string | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const screen = await ctx.tmux.capture(record.window, undefined, undefined, record.windowId);
    const question = screen.code === 0 ? extractQuestion(screen.stdout) : undefined;
    if (question) return question;
    if (attempt === 0) await ctx.runner.sleep(SCREEN_RETRY_MS);
  }
  return undefined;
}

/** The agent's own background work (shells, monitors) is running: the screen says so while the turn that just ended left it behind. */
async function backgroundOnScreen(ctx: Context, record: TaskRecord): Promise<boolean> {
  const screen = await ctx.tmux.capture(record.window, undefined, undefined, record.windowId);
  if (screen.code !== 0) return false;
  return ['working', 'background'].includes(classifyScreen(screen.stdout, ctx.config.agents[record.agent === 'unknown' ? 'claude' : record.agent]));
}

/** The full last message of the agent (Claude: last_assistant_message, Codex: last-assistant-message), for the search of the report path. */
function reportReady(ctx: Context, record: TaskRecord): boolean {
  return inspectReport(ctx.config, record, ctx.runner.now(), true).ready;
}

/**
 * `agentctl event`: an agent says something happened. Logs it to `<state_dir>/events.log`, updates the state of the task
 * (event.json) and sends the notification right away. Never throws for a bad payload or an unknown task: a hook must not break the agent.
 */
export async function handleEvent(ctx: Context, alerts: Alerts, input: EventInput): Promise<EventResult> {
  const { runner } = ctx;
  const now = runner.now();
  const event = provider(input.agent).events.parse({ kind: input.kind, payload: input.payload });
  const record = findRecord(ctx, input.task);
  try {
    if (!event) {
      const kinds = provider(input.agent).events.kinds.join('|');
      await runner.appendFile(eventsLogPath(ctx), logLine(now, input.task, input.agent, 'invalid', kinds ? `${input.agent} events need --kind ${kinds}` : 'event not understood'));
      return { task: input.task, event, note: 'no --kind' };
    }
    if (!record) {
      await runner.appendFile(eventsLogPath(ctx), logLine(now, input.task, input.agent, event.type, 'unknown task, ignored'));
      return { task: input.task, event, note: 'unknown task' };
    }
    if (input.attempt && input.attempt !== record.attemptId) return { task: input.task, event, note: 'stale attempt, ignored' };
    // Separate evidence avoids a TASK.md lock in synchronous UserPromptSubmit hooks.
    // In particular, never wait for the sender's prompt-delivery lock here.
    const accepted = provider(input.agent).events.acknowledgesPrompt?.({ kind: input.kind, payload: input.payload, prompt: record.pendingPrompt ?? '' });
    if (record.deliveryId && record.deliveryStartedAt && now >= Date.parse(record.deliveryStartedAt) && accepted) {
      await runner.writeFile(path.join(taskDir(ctx.config, record.window), 'delivery-evidence.json'), JSON.stringify({ deliveryId: record.deliveryId, at: new Date(now).toISOString(), type: event.type, accepted: true }));
    }
    let announced: EventResult['announced'];
    let detail = '';
    if (event.outcome !== 'ignored') {
      const stored: StoredEvent = { outcome: event.outcome === 'idle' ? 'turn-complete' : event.outcome, at: new Date(now).toISOString(), type: event.type, text: event.text };
      await runner.writeFile(eventFile(ctx, record.window), `${JSON.stringify(stored, null, 2)}\n`);
    }
    const target = { task: record.task, window: record.window };
    await noteSession(ctx, record, input);
    await pinNativeSession(ctx, record, input, now).catch(() => undefined);
    if (event.type.startsWith('session-end:')) await runner.writeFile(sessionEndFile(ctx.config, record.window), JSON.stringify({ at: new Date(now).toISOString(), reason: event.text || 'other' })).catch(() => undefined);
    let state: string | undefined;
    let text = '';
    if (event.outcome === 'needs-input') {
      // A PermissionRequest hook names the tool and its input: no screen read is needed to say what is asked.
      const structured = /^(?:hook:)?permission-request:|^hook:PermissionRequest:/i.test(event.type) && event.text !== '';
      const question = structured ? event.text : await questionOnScreen(ctx, record);
      state = 'needs-input';
      text = question ? `${record.task}: ${question}` : event.text ? `${record.task}: ${event.text}` : `${record.task} zadaje pytanie i czeka na odpowiedź`;
    } else if (event.outcome === 'turn-complete') {
      record.turnEndedAt = new Date(now).toISOString();
      await setHeaderField(runner, taskFile(ctx.config, record.window), 'turn_ended_at', record.turnEndedAt);
      if (await backgroundOnScreen(ctx, record)) {
        // The agent ends its turn every few minutes while its shells and monitors run: that is not "waiting for you". The
        // watcher announces the report or the wait once the background work is gone.
        detail = '[not announced: background work is still running]';
      } else {
        // The agent may have written the report somewhere else than the spec says: record a configured candidate without copying it.
        await syncReport(ctx, record).catch(() => undefined);
        if (reportReady(ctx, record)) {
          state = 'report-ready';
          text = reportReadyText(record.task, readVerdict(record.report, ctx.config.notify.verdictPattern, record.reviewOf != null));
          await recordEvent(ctx, record, 'report');
          await journalOutputs(ctx, record);
          await reviewTick(ctx);
        } else if (ctx.config.notify.turnEnd) {
          state = 'waiting';
          text = `${record.task}: skończył turę i czeka na Ciebie${event.text ? ` – ${event.text}` : ''}`;
        }
      }
    } else if (event.outcome === 'overloaded') {
      state = 'overloaded';
      text = `${record.task}: dostawca przeciążony (overloaded)`;
    } else if (event.outcome === 'limited') {
      const row = (await collectStatus(ctx, { progress: false })).find(row => row.task === record.task && row.state === 'limited');
      if (row && record.agent !== 'unknown' && !row.closed && !row.cancelled && row.window === 'alive' && row.report !== 'yes' && !row.finished) await holdLimitedTask(ctx, record.agent, row);
    }
    if (state && text) {
      const result = await alerts.send(target, state, text, 'event');
      announced = { state, text, result };
      if (result === 'sent') {
        const kind = state === 'report-ready' ? 'report-ready' : state === 'needs-input' ? 'needs-input' : state === 'overloaded' ? 'overloaded' : undefined;
        const verdict = state === 'report-ready' ? readVerdict(record.report, ctx.config.notify.verdictPattern, record.reviewOf != null) : undefined;
        if (kind) await recordJournal(ctx, { kind, task: record.task, text, ...(verdict ? { verdict } : {}) });
      }
      detail = `[${result === 'sent' ? 'notified' : 'duplicate, not notified'}: ${text}]`;
    }
    await runner.appendFile(eventsLogPath(ctx), logLine(now, record.task, input.agent, event.type, detail || (event.text ? `"${event.text}"` : '')));
    return { task: record.task, event, announced };
  } finally {
    if (input.forward && input.forward.length > 0 && input.rawPayload !== undefined) {
      const [cmd, ...args] = input.forward as [string, ...string[]];
      await runner.exec(cmd, [...args, input.rawPayload], { timeoutMs: 10_000 }).catch(() => undefined);
    }
  }
}
