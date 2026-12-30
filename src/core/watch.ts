import { wallNoteChanged } from './wall-dedupe.ts';
import { type CwdOps, currentDir, enterStableDir } from './stable-cwd.ts';
import { reconcileHostYield } from './host-yield.ts';
import { answerBenignDialogs } from './benign-dialogs.ts';
import { remoteAttachHint } from './host-runtime.ts';
import { applyReportDeliveries } from './report-delivery.ts';
import { attentionTick } from './attention.ts';
import { tmuxLoss, tmuxServerLossTick } from './tmux-loss.ts';
import { maintainWall, OWNER_IDENTITY, postMessage } from './wall.ts';
import { perfHolderTick } from './perf-holder.ts';
import { watchIntegrationGc } from './integration-gc.ts';
import { autoClosePulled } from './pulled-auto-close.ts';
import { acceptedWriteApplier, applyAcceptedWrites } from './queue.ts';
import { McpWriteLoop } from './mcp-requests.ts';
import { ConsultHeld, consultTick, noteConsultHeld } from './consult.ts';
import { applyInstanceLabel } from './instance.ts';
import { beginTitle } from './title.ts';
import { packageVersion } from './version.ts';
import { recordMachineLoad } from './machine.ts';
import { checkLaunchHealth, LaunchHealthMemory } from './launch-health.ts';
import { limitedTick } from './limited.ts';
import { drainPromptQueue, queueFile, readPromptQueue } from './prompt-queue.ts';
import { mcpWriteNotice } from './mcp-notify.ts';
import { reviewTick } from './review.ts';
import { journalOutputs } from './outputs.ts';
import { deliverPendingPrompt } from './prompt-delivery.ts';
import { overloadTick } from './overload.ts';
import { collectDisk, diskTick, refreshHostHealth, type DiskReport } from './disk.ts';
import { autoGcIdle, hostAutoGc } from './auto-gc.ts';
import { WATCH_STEP_TIMEOUT_MS, WatchStalled, WatchSteps, type WatchStepObserver } from './watch-steps.ts';
import { SHEDDABLE_STAGES as SHED_LIST, WatchLoad, saveWatchLoad } from './watch-load.ts';
import { watchDegradedAlarm } from './watch-alarm.ts';
import { withLocationMemo } from './links.ts';
import { RealRunner } from './runner.ts';
import { WATCH_SIZE_TIMEOUT_S, watchMaintenance } from './watch-maintenance.ts';
import { sampleRemoteHosts } from './host-sampler.ts';
import { withCommandStage } from './command-stage.ts';
import { readWatchSnapshot, watchSnapshotPath, watchProgressPath, watchStallIncidentPath } from './watch-snapshot.ts';
import { atomicWriteFile, readStateWriteFailure, stateWriteFailure } from './atomic-file.ts';
import { taskLock, withFileLock } from './file-lock.ts';
import { fenceLegacyLimits } from './config-compat.ts';
import type { BudgetClock } from './response-budget.ts';
import { withoutResponseBudget } from './response-budget.ts';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigStore, configStatePath, noteConfigState } from './config-store.ts';
import type { ConfigRefresh } from './config-store.ts';
import { loadGlobalConfig } from './config.ts';
import type { GlobalConfig } from './config.ts';
import { announceLimitConfigChange, holdDiffText, limitEditLock } from './limits.ts';
import { maintainLimitRequests } from './limit-requests.ts';
import { findResumable, resumeText } from './resume.ts';
import { recordJournal, recordJournalChanges, recordJournalOnce } from './journal.ts';
import type { JournalEntry, JournalKind } from './journal.ts';
import type { Context } from './context.ts';
import { Alerts } from './alert.ts';
import { awayTick } from './away.ts';
import { phoneTick } from './phone-send.ts';
import type { Notifier } from './notify.ts';
import { reportReadyText } from './event-command.ts';
import type { SelfArgv } from './events.ts';
import { inspectReport } from './report-state.ts';
import { secretRedactor } from './secret-redaction.ts';
import { randomUUID } from 'node:crypto';
import { readVerdict } from './verdict.ts';
import { collectStatus, statusCollectStats } from './status.ts';
import type { StatusCollectStats, StatusRow } from './status.ts';
import type { TaskState } from './state.ts';
import { decorateName } from './icons.ts';
import { CollisionMemory, collisionTick } from './collisions.ts';
import { cohortTick } from './cohort.ts';
import { announceBlocked, QueueMemory, queueTick } from './queue.ts';
import { usageTick } from './usage-limits.ts';
import { refreshUsageSnapshot } from './usage-snapshot.ts';
import { archiveDir, findRecordAnywhere, readTaskRecord, setHeaderField, TaskRecordIndex, taskFile, type RecordScan, type TaskRecord } from './taskstore.ts';
import { syncWatchReport } from './report-detect.ts';
import { recordEvent } from './history.ts';
import { errorMessage, formatDuration } from './util.ts';
import { ensureWindow } from './windows.ts';
import type { EnsureResult } from './windows.ts';

export const WATCH_WINDOW = 'watch';

interface Seen {
  state: TaskState;
  /** ms timestamp at which the task entered `state`. */
  since: number;
  /** The "waiting too long" notification was already sent for this stay in `waiting`. */
  waitingNotified: boolean;
}

export interface WatchEvent {
  task: string;
  from: TaskState | null;
  to: TaskState;
  /** Text of the notification; undefined when this transition is only logged. */
  notification?: string;
  reason: 'transition' | 'waiting-too-long' | 'baseline';
  /** The agent's own event announced this transition already: logged, not notified again. */
  duplicate?: boolean;
}

/**
 * STATUSSCALE0341: the budget of one status pass that has the last rows to fall back on: half the interval, at most half a stage budget, so
 * snapshot preparation still fits into the publication cycle (interval * 750 ms).
 */
export function statusPassBudget(intervalS: number): number {
  return Math.max(1000, Math.min(WATCH_STEP_TIMEOUT_MS / 2, intervalS * 500));
}

/** What the watcher remembers between ticks. */
/** DISPATCH0339: the parts of the "task delivery and reports" pass, in order. */
const DELIVERY_PHASES = ['delivery', 'prompt queues', 'report outputs'] as const;
type DeliveryPhase = (typeof DELIVERY_PHASES)[number];

export class WatchMemory {
  readonly tasks = new Map<string, Seen>();
  /** VANISHSPAM0346: task -> the attempt whose gone window was already announced (cleared when the window is seen again). */
  readonly goneNotified = new Map<string, string>();
  started = false;
  readonly steps: WatchSteps;
  /** WATCHOVERLOAD0328: stage timeouts and memory pressure; sheds optional stages while overloaded (never dispatch: QUEUESTARVE0337). */
  readonly load = new WatchLoad();
  constructor(observe?: WatchStepObserver) {
    this.steps = new WatchSteps(observe);
    this.steps.onSkip = (name, reason, at, budget) => this.load.noteSkip(name, reason, at, budget);
  }
  statusSweep?: { config: GlobalConfig; rows: StatusRow[] } | undefined;
  statusSample?: Promise<StatusRow[]> | undefined;
  statusStats?: StatusCollectStats | undefined;
  /** STATUSSCALE0341: the task the next status pass starts at, after a pass its budget cut. */
  statusCursor?: string | undefined;
  diskSample?: Promise<DiskReport> | undefined;
  diskReading?: {config: GlobalConfig; report: DiskReport};
  snapshot?: Record<string, unknown>;
  snapshotHeartbeatWrite?: Promise<void>;
  sizeSample?: Promise<void> | undefined;
  integrationAt = -Infinity;
  /** RETAIN0291: last automatic archive of old closed tasks. */
  archiveAt = -Infinity;
  lastTickAt?: number;
  /** Windows that got a state icon from this watcher (plain name -> tmux window ID, if known): they get their plain names back. */
  readonly decorated = new Map<string, string>();
  /** Queued tasks this watcher is in the middle of starting. */
  readonly queue = new QueueMemory();
  admission?: Promise<void>;
  /** DISPATCH0339: a second queue run asked for while one is still running; it follows that run (one at a time, never dropped). */
  admissionFollowUp = false;
  /** DISPATCH0339: where the last budget cut stopped the pass of "task delivery and reports"; the next tick resumes there. */
  deliveryCursor?: { phase: DeliveryPhase; key: string };
  readonly maintenance = new Set<Promise<void>>();
  readonly stopHostSamples = new AbortController();
  readonly launchHealth = new LaunchHealthMemory();
  readonly archive = new TaskRecordIndex();
  rows?: StatusRow[];
  closedRows: WeakMap<TaskRecord, { version: string; row: StatusRow }> = new WeakMap();
  closedConfig: GlobalConfig | undefined;
  /** The pairs of colliding tasks already announced, and when git was last asked. */
  readonly collisions = new CollisionMemory();
  readonly recoveredWrites = new Set<string>();
  readonly transitionJournal = new TransitionJournal();
  readonly journaledReports = new WeakMap<TaskRecord, string>();

  async inventory(ctx: Context): Promise<RecordScan> {
    const {config, runner} = ctx;
    const [current, archived] = await Promise.all([
      this.launchHealth.records.current(config, runner.now()), this.archive.current(config, runner.now(), archiveDir(config)),
    ]);
    return {current, archived, all: [...current, ...archived]};
  }
}

/** Revalidate the last complete task state under its normal lock. Watch then derives fresh updates from the current task. */
async function recoverTaskWrites(ctx: Context, memory: WatchMemory, signal: AbortSignal): Promise<void> {
  if (ctx.runner.dryRun) return;
  const retryable = async (file: string) => /^(ENOSPC:|write error: Partial result: response budget exhausted)/.test((await readStateWriteFailure(file))?.reason ?? '');
  const records = await memory.launchHealth.records.current(ctx.config, ctx.runner.now());
  const recover = async (record: typeof records[number]) => {
    if (signal.aborted) return;
    const file = taskFile(ctx.config, record.window);
    if (!await retryable(file) || signal.aborted) return;
    await withFileLock(taskLock(file), async () => {
      if (signal.aborted || !await retryable(file)) return;
      atomicWriteFile(file, fs.readFileSync(file));
      memory.recoveredWrites.add(record.task);
    }, 100).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOSPC') ctx.out(`state recovery ${record.task}: ${errorMessage(error)}`);
    });
  };
  for (let i = 0; i < records.length && !signal.aborted; i += 96) {
    await Promise.all(records.slice(i, i + 96).map(recover));
  }
}

/** P55: the one desktop notification of a trust wait points at the board, where the row is on top and Enter opens the dialog. */
export const NOTIFY_ON_TRUST = (r: StatusRow): string => `${r.task} czeka na zaufanie folderu (trust) – board: wiersz na górze, Enter otwiera dialog`;

const NOTIFY_ON: Partial<Record<TaskState, (row: StatusRow) => string>> = {
  'host-unreachable': r => `${r.task}: host ${r.host} niedostępny – watch ponawia połączenie; okno pozostaje na hoście`,
  'needs-attention': r => `${r.task}: ${r.hint ?? 'prompt delivery needs attention'}`,
  'report-ready': (r) => reportReadyText(r.task, undefined),
  'needs-trust': NOTIFY_ON_TRUST,
  'needs-input': (r) => (r.question ? `${r.task}: ${r.question}` : `${r.task} zadaje pytanie i czeka na odpowiedź`),
  overloaded: r => `${r.task}: dostawca przeciążony (overloaded)`,
  // Limited notifications use a durable provider episode. Hooks only record evidence and hold admission.
  dead: (r) => `${r.task}: okno zniknęło bez raportu${r.tmuxLost && r.hint ? ` – ${r.hint}` : ''}`,
  orphan: (r) => `${r.task}: okno bez pliku stanu (orphan) – agentctl adopt ${r.task} --report <ścieżka>`,
};

/** VANISHSPAM0346: the attempt a gone window belongs to; a gone window is announced once per attempt. */
const goneAttempt = (row: StatusRow): string => row.attemptId ?? row.started;
/** A row that shows the task's real window (its tmux ID): not a remote row kept as it was while an absence is confirmed. */
const windowSeen = (row: StatusRow): boolean => row.window === 'alive' && !!row.windowId;

/**
 * Compare the current rows with what was seen on the previous tick and return the events.
 * One event per transition: entering report-ready, needs-trust, needs-input, orphan or dead, and staying in `waiting`
 * for longer than `waitingAfterMs` (once per stay). The first tick only records the baseline.
 */
export function detectTransitions(memory: WatchMemory, rows: StatusRow[], nowMs: number, waitingAfterMs: number): WatchEvent[] {
  const events: WatchEvent[] = [];
  const baseline = !memory.started;
  memory.started = true;
  for (const row of rows) {
    const prev = memory.tasks.get(row.task);
    if (windowSeen(row)) memory.goneNotified.delete(row.task);
    if (!prev || prev.state !== row.state) {
      memory.tasks.set(row.task, { state: row.state, since: nowMs, waitingNotified: false });
      const announced = row.state === 'dead' && memory.goneNotified.get(row.task) === goneAttempt(row);
      if (row.state === 'dead') memory.goneNotified.set(row.task, goneAttempt(row));
      const text = announced ? undefined : NOTIFY_ON[row.state]?.(row);
      if (baseline) events.push({ task: row.task, from: null, to: row.state, reason: 'baseline' });
      else events.push({ task: row.task, from: prev?.state ?? null, to: row.state, reason: 'transition', ...(text ? { notification: text } : {}) });
      continue;
    }
    if (row.state === 'waiting' && !prev.waitingNotified && nowMs - prev.since >= waitingAfterMs) {
      prev.waitingNotified = true;
      events.push({ task: row.task, from: 'waiting', to: 'waiting', reason: 'waiting-too-long', notification: `${row.task} czeka na Ciebie` });
    }
  }
  return events;
}

/** The history gets a record when a report is ready (`history.jsonl`); the same report is recorded once. */
async function recordReport(ctx: Context, task: string): Promise<void> {
  const record = findRecordAnywhere(ctx.config, task);
  if (record) { await recordEvent(ctx, record, 'report'); await journalOutputs(ctx, record); }
}

const JOURNALED: Partial<Record<TaskState, JournalKind>> = { 'host-unreachable': 'host-unreachable', 'needs-attention': 'needs-attention', overloaded: 'overloaded', 'report-ready': 'report-ready', 'needs-trust': 'needs-trust', 'needs-input': 'needs-input', limited: 'limited', dead: 'dead', orphan: 'orphan' };

type PendingTransition = Omit<JournalEntry, 'at' | 'changeId'> & { changeId: string };
interface TransitionCheckpoint {
  states: Record<string, TaskState>;
  pending: PendingTransition[];
  /** VANISHSPAM0346: task -> the attempt whose gone window is journalled (or was gone already at the baseline). */
  gone?: Record<string, string>;
}

/** Capture observed states before publication. The journal stage can be skipped, fail or restart independently. */
class TransitionJournal {
  private file: string | undefined;
  private checkpoint: TransitionCheckpoint | undefined;
  private update = Promise.resolve();

  private serialize(action: () => Promise<void>): Promise<void> {
    const update = this.update.then(action);
    this.update = update.catch(() => undefined);
    return update;
  }

  capture(ctx: Context, rows: StatusRow[]): Promise<void> {
    return this.serialize(() => this.captureRows(ctx, rows));
  }

  private async captureRows(ctx: Context, rows: StatusRow[]): Promise<void> {
    if (ctx.runner.dryRun) return;
    const file = path.join(ctx.config.stateDir, 'watch-transitions.json');
    if (this.file !== file) {
      this.file = file;
      this.checkpoint = undefined;
      try { this.checkpoint = JSON.parse(await fs.promises.readFile(file, 'utf8')); }
      catch {
        try {
          const old = JSON.parse(await fs.promises.readFile(watchSnapshotPath(ctx.config), 'utf8'));
          if (old.version === 1 && Array.isArray(old.rows)) this.checkpoint = { states: this.states(old.rows), pending: [] };
        } catch { /* First watch. Record the baseline without emitting events. */ }
      }
    }
    const states = this.states(rows);
    const previous = this.checkpoint;
    const wasGone = previous?.gone ?? {};
    const gone: Record<string, string> = {};
    for (const row of rows) {
      if (row.closed || row.cancelled) continue;
      if (row.state === 'dead') gone[row.task] = goneAttempt(row);
      else if (!windowSeen(row) && wasGone[row.task] !== undefined) gone[row.task] = wasGone[row.task]!;
    }
    if (previous && JSON.stringify(previous.states) === JSON.stringify(states) && JSON.stringify(wasGone) === JSON.stringify(gone) && await fs.promises.access(file).then(() => true, () => false)) return;
    const entries: PendingTransition[] = [];
    if (previous) for (const row of rows) {
      if (row.closed || row.cancelled) continue;
      const from = Object.hasOwn(previous.states, row.task) ? previous.states[row.task] : undefined;
      if (from === row.state) continue;
      // VANISHSPAM0346: the gone window of this attempt is journalled already; only a window seen again lets a new absence count.
      const announced = row.state === 'dead' && wasGone[row.task] === goneAttempt(row);
      const kind = from === 'host-unreachable' ? 'host-recovered' : announced ? undefined : JOURNALED[row.state];
      if (!kind || row.tmuxLost || (kind === 'dead' && row.launchExit)) continue;
      let verdict: string | undefined, reportAttempt: string | undefined;
      if (kind === 'report-ready') {
        const record = readTaskRecord(ctx.config, row.windowName);
        if (record) {
          const report = inspectReport(ctx.config, record, ctx.runner.now(), !record.attemptId);
          if (!report.ready || (record.attemptId && !report.sentinel && !report.structured)) continue;
          reportAttempt = record.attemptId ? `attempt:${record.attemptId}` : `started:${record.started}`;
        }
        verdict = readVerdict(row.reportPath, ctx.config.notify.verdictPattern, row.reviewOf != null);
      }
      entries.push({
        changeId: randomUUID(), kind, task: row.task,
        text: [kind === 'report-ready' ? reportReadyText(row.task, verdict) : announced ? `${row.task}: host ${row.host} osiągalny; okno nadal nie istnieje (zgłoszone wcześniej)` : NOTIFY_ON[row.state]?.(row) ?? row.state,
          kind === 'needs-trust' && row.host ? remoteAttachHint(ctx.config, { host: row.host, window: row.windowName }) : undefined].filter(Boolean).join(' · '),
        ...(row.cohort ? { cohort: row.cohort } : {}), ...(row.owner ? { owner: row.owner } : {}),
        ...(verdict ? { verdict } : {}), ...(reportAttempt ? { reportAttempt } : {}),
      });
    }
    const safe = entries.length ? secretRedactor([ctx.config, process.env, entries], new Set(Object.keys(states)))(entries) : entries;
    await this.save(ctx, file, { states, pending: [...(previous?.pending ?? []), ...safe], ...(Object.keys(gone).length ? { gone } : {}) });
  }

  flush(ctx: Context): Promise<void> {
    return this.serialize(async () => {
      const file = this.file, checkpoint = this.checkpoint, pending = checkpoint?.pending.slice(0, 100);
      if (!file || !checkpoint || !pending?.length || !await recordJournalChanges(ctx, pending)) return;
      const delivered = new Set(pending.map(entry => entry.changeId));
      await this.save(ctx, file, { ...checkpoint, pending: checkpoint.pending.filter(entry => !delivered.has(entry.changeId)) });
    });
  }

  private states(rows: StatusRow[]): Record<string, TaskState> {
    return Object.fromEntries(rows.filter(row => !row.closed && !row.cancelled).map(row => [row.task, row.state]));
  }

  private async save(ctx: Context, file: string, checkpoint: TransitionCheckpoint): Promise<void> {
    await ctx.runner.writeFile(file, JSON.stringify(checkpoint));
    this.checkpoint = checkpoint;
  }
}

export function watchLogPath(ctx: Context): string {
  return path.join(ctx.config.cache, 'agentctl-watch.log');
}

const logLine = (nowMs: number, e: WatchEvent): string => {
  const what =
    e.reason === 'waiting-too-long' ? 'waiting too long' : e.reason === 'baseline' ? `baseline ${e.to}` : `${e.from ?? 'new'} -> ${e.to}`;
  return `${new Date(nowMs).toISOString()}  ${e.task}  ${what}${e.notification ? `  [${e.duplicate ? 'already announced by the agent\'s event' : 'notified'}: ${e.notification}]` : ''}\n`;
};

/**
 * Put the state icon of each live window in front of its name ("⚙ nc-42"). Only windows whose name is not already right are renamed.
 * Does nothing when `watch.window_icons` is off. Returns the tasks that were renamed.
 */
export async function decorateWindows(ctx: Context, memory: WatchMemory, rows: StatusRow[]): Promise<string[]> {
  const icons = ctx.config.watch.windowIcons;
  if (!icons) return [];
  const { tmux } = ctx;
  const infos = await tmux.windows();
  const renamed: string[] = [];
  for (const row of rows) {
    if (row.window !== 'alive' || row.state === 'host-unreachable') continue;
    const info = tmux.resolve(row.windowName, infos, row.windowId ?? undefined);
    if (!info) continue;
    const wanted = decorateName(row.windowName, icons[row.state]);
    if (info.name === wanted) continue;
    const r = await (row.host ? ctx.hosts.tmux(row.host) : tmux).renameWindow(info.id !== '' ? info.id : tmux.target(info.name), wanted);
    if (r.code !== 0) continue;
    memory.decorated.set(row.windowName, info.id);
    renamed.push(row.task);
  }
  return renamed;
}

/** Give the windows this watcher decorated their plain names back. Returns how many were renamed. */
export async function restoreWindowNames(ctx: Context, memory: WatchMemory): Promise<number> {
  if (memory.decorated.size === 0) return 0;
  const { tmux } = ctx;
  const infos = await tmux.windows();
  let restored = 0;
  for (const [plain, id] of memory.decorated) {
    const info = tmux.resolve(plain, infos, id || undefined);
    if (!info || info.name === plain) continue;
    if ((await (readTaskRecord(ctx.config, plain)?.host ? ctx.hosts.tmux(readTaskRecord(ctx.config, plain)!.host!) : tmux).renameWindow(info.id !== '' ? info.id : tmux.target(info.name), plain)).code === 0) restored++;
  }
  memory.decorated.clear();
  return restored;
}

/** Discover configured candidates for open tasks without overriding their screen/event state. */
async function syncWaitingReports(ctx: Context, rows: StatusRow[], records: ReadonlyMap<string, TaskRecord>, signal?: AbortSignal): Promise<boolean> {
  let copied = false;
  for (const row of rows) {
    if (signal?.aborted) break;
    if (row.report === 'yes' || row.closed || row.cancelled || row.archived) continue;
    const record = records.get(row.windowName);
    if (record && await syncWatchReport(ctx, record, row.reportCandidate)) copied = true;
  }
  return copied;
}

export interface TickOptions {
  /** This very agentctl as a command line: the click action of a notification runs `attach` with it. */
  self?: SelfArgv | undefined;
  /** Ctrl-C: ends the waits of the queued tasks that are being started. */
  signal?: AbortSignal | undefined;
  stepClock?: BudgetClock;
  backgroundStarts?: boolean;
  safeMode?: boolean;
  /** WRITEQ0298: the watch process applies accepted MCP writes on its own loop (McpWriteLoop); the tick does not. */
  writeLoop?: boolean;
}

/**
 * One poll: collect states, detect transitions, notify and log. Returns the events. A transition that the agent's own event
 * announced a moment ago (see `agentctl event`) is logged but not notified again.
 */
export function watchTick(ctx: Context, memory: WatchMemory, notifier: Notifier, options: TickOptions = {}): Promise<WatchEvent[]> {
  // TICKBLOCK0322: every stage of this tick (and the work it leaves running) shares one path resolution per path.
  return withLocationMemo(() => watchTickStages(ctx, memory, notifier, options));
}

/** WATCHOVERLOAD0328: the overload of this watch as the snapshot carries it (readers and `watch --health` show it). */
export function withOverload(snapshot: Record<string, unknown>, memory: WatchMemory, now: number): Record<string, unknown> {
  const state = memory.load.summary(now);
  const { overload: _previous, ...rest } = snapshot;
  return state ? { ...rest, overload: { since: state.since, reason: state.reason, shed: state.shed } } : rest;
}

async function noteLoad(ctx: Context, memory: WatchMemory): Promise<void> {
  const now = ctx.runner.now();
  if (!ctx.runner.dryRun) memory.load.samplePressure(now);
  const change = memory.load.beginTick(now);
  const log = async (text: string) => {
    ctx.out(text);
    if (!ctx.runner.dryRun) await ctx.runner.appendFile(watchLogPath(ctx), `${new Date(now).toISOString()}  ${text}\n`).catch(() => undefined);
  };
  if (change === 'entered') await log(`watch: przeciążenie (${memory.load.reason}); etapy dodatkowe (${[...SHED_LIST].join(', ')}) rzadziej; kolejka i starty działają dalej`);
  if (change === 'left') await log('watch: przeciążenie minęło; wszystkie etapy w każdym cyklu');
  if (!ctx.runner.dryRun && (change || memory.load.since !== undefined)) await saveWatchLoad(ctx.config, memory.load.summary(now)).catch(error => ctx.out(`watch load: ${errorMessage(error)}`));
}

async function watchTickStages(ctx: Context, memory: WatchMemory, notifier: Notifier, options: TickOptions): Promise<WatchEvent[]> {
  const isolated = options.backgroundStarts && ctx.runner instanceof RealRunner;
  await noteLoad(ctx, memory);
  const stages = new Map<string, { run: (signal: AbortSignal) => Promise<unknown>; needs: string[]; budget?: number }>();
  const executions = new Map<string, Promise<void>>();
  const stage = (name: string, run: (signal: AbortSignal) => Promise<unknown>, ...needs: string[]) => { stages.set(name, {run, needs}); };
  const execute = (name: string): Promise<void> => {
    const existing = executions.get(name);
    if (existing) return existing;
    const item = stages.get(name);
    if (!item || options.signal?.aborted) return Promise.resolve();
    const running = (async () => {
      for (const dependency of item.needs) await execute(dependency);
      await withoutResponseBudget(() => memory.steps.run(ctx, watchLogPath(ctx), name, item.run, options.stepClock, item.budget));
    })();
    executions.set(name, running);
    return running;
  };
  let observed: StatusRow[] | undefined, processed: StatusRow[] | undefined;
  const allRows = () => processed ?? observed;
  const activeRows = () => allRows()?.filter(r => !r.closed && !r.cancelled);
  const inventory = () => memory.inventory(ctx);
  // STATUSSCALE0341 (release gate 0.27.20: status collection 17.9 s at load1 41; prod 22.12: "dane sprzed 101 min – pominięty etap: status
  // collection"): once there are published rows, a status pass has a budget of its own, well inside the stage's and the publication's.
  // What it does not reach keeps its last row and the next pass resumes there, so the stage publishes fresh rows in every tick instead of
  // being skipped while one sweep of every task runs past the budget.
  const passBudget = statusPassBudget(ctx.config.watch.interval);
  const collect = async () => {
    const previous = memory.rows;
    if (isolated) {
      const partial = previous ? {budgetMs: passBudget, previous, cursor: memory.statusCursor} : undefined;
      return memory.statusSample ??= watchMaintenance(ctx, {kind: 'status', ...(partial ? {partial} : {})}, 90_000, options.signal)
        .then(sample => { memory.statusStats = sample.stats; memory.statusCursor = sample.stats?.cursor; return sample.rows; })
        .finally(() => { memory.statusSample = undefined; });
    }
    if (memory.closedConfig !== ctx.config) {
      memory.closedConfig = ctx.config;
      memory.closedRows = new WeakMap();
    }
    // Wall time, like the child's budget: the stage's step clock stays the stage's own (a pass never carries before STATUS_CHUNK reads).
    const budget = new AbortController();
    const timer = previous ? setTimeout(() => budget.abort(), passBudget) : undefined;
    timer?.unref?.();
    try {
      const rows = await collectStatus(ctx, {progress: false, archived: false, verifyWatchLoss: true, remoteCachedOnly: true, records: {current: (await statusInventory()).current, archived: []}, watchClosedRows: memory.closedRows,
        ...(previous ? {partial: {signal: budget.signal, previous, cursor: memory.statusCursor}} : {})});
      if (previous) memory.statusCursor = statusCollectStats()?.cursor;
      return rows;
    } finally { clearTimeout(timer); }
  };
  // Start both stores together. The recovery stage joins the same in-flight current-store scan.
  const inventoryReady = isolated ? undefined : inventory();
  void inventoryReady?.catch(() => undefined);
  // The synchronous path applies accepted writes first; its status must read the post-write index.
  let initialInventory = options.backgroundStarts === true;
  const statusInventory = async () => {
    if (!initialInventory) return inventory();
    initialInventory = false;
    return inventoryReady ?? inventory();
  };
  let diskSample: ReturnType<typeof collectDisk> | undefined;
  const disk = async () => {
    if (!isolated) return diskSample ??= (async () => collectDisk(ctx, undefined, {records: (await inventory()).all, asyncPaths: options.backgroundStarts === true}))();
    const config = ctx.config;
    if (memory.diskReading?.config === config && ctx.runner.now() - Date.parse(memory.diskReading.report.freeMeasuredAt ?? '') < 60_000) {
      return memory.diskReading.report;
    }
    return memory.diskSample ??= watchMaintenance(ctx, {kind: 'disk'}, WATCH_STEP_TIMEOUT_MS - 1000, options.signal)
      .then(report => {
        if (ctx.config === config) memory.diskReading = {config, report};
        return report;
      }).finally(() => { memory.diskSample = undefined; });
  };
  const measure = () => memory.sizeSample ??= watchMaintenance(ctx, {kind: 'sizes'}, (WATCH_SIZE_TIMEOUT_S + 10) * 1000, options.signal)
    .then(() => {}).finally(() => { memory.sizeSample = undefined; });
  const startLog = async (text: string): Promise<void> => {
    await ctx.runner.appendFile(watchLogPath(ctx), `${new Date(ctx.runner.now()).toISOString()}  ${text}\n`);
    ctx.out(text);
  };
  stage('state write recovery', signal => recoverTaskWrites(ctx, memory, signal));
  if (!options.writeLoop) stage('accepted MCP writes', () => applyAcceptedWrites(ctx, notifier, { ...options, log: startLog }));
  stage('launch health', signal => checkLaunchHealth(ctx, memory.launchHealth, notifier, options.self, signal));
  // Admission observes slots and named dependencies. Full status and report processing are optional for it.
  stage('host yield', () => reconcileHostYield(ctx));
  // QUEUESTARVE0337: dispatch runs every tick, also while overloaded, within the stage budget (its signal); only notices are shed.
  stage('queue', signal => queueTick(ctx, memory.queue, notifier, { self: options.self, signal: options.signal, budget: signal, degraded: memory.load.since !== undefined, log: startLog, acceptedWrites: false }),
    ...options.writeLoop ? [] : ['accepted MCP writes']);
  stage('WALL maintenance', () => maintainWall(ctx));
  // RETAIN0291: closed tasks older than watch.archive_after_h leave the state folder once an hour, so every tick reads only live work.
  stage('retention', async () => {
    const hours = ctx.config.watch.archiveAfterH ?? 24;
    const now = ctx.runner.now();
    if (hours <= 0 || now - memory.archiveAt < 60 * 60_000) return;
    memory.archiveAt = now;
    const {archiveClosed} = await import('./archive.ts');
    const result = await archiveClosed(ctx, {olderThanMs: hours * 3_600_000});
    if (result.moved.length) await ctx.runner.appendFile(watchLogPath(ctx), `${new Date(now).toISOString()}  retention: archived ${result.moved.length} task(s) closed more than ${hours} h ago\n`);
  });
  stage('limit requests', () => maintainLimitRequests(ctx));
  const tickAt = ctx.runner.now();
  if (memory.lastTickAt === undefined) {
    try {
      const previous = JSON.parse(fs.readFileSync(watchSnapshotPath(ctx.config), 'utf8'));
      if (previous.version === 1 && typeof previous.at === 'number') {
        memory.lastTickAt = previous.at;
        if (tickAt - previous.at > Math.max(300_000, 10 * ctx.config.watch.interval * 1000)) {
          for (const row of (previous.rows ?? []) as StatusRow[]) memory.tasks.set(row.task, {state: row.state, since: previous.at, waitingNotified: false});
          memory.started = true;
        }
      }
    } catch { /* first watch, no durable baseline */ }
  }
  const gap = memory.lastTickAt === undefined ? 0 : tickAt - memory.lastTickAt;
  memory.lastTickAt = tickAt;
  // WATCHSTALL0318: remote reads (window listing, screens, report/transcript mirrors) run here, bounded per host and never awaited by
  // status collection or the snapshot; status collection reads the last host sample. Registered first so a sequential tick samples first.
  stage('remote host samples', async signal => {
    const shutdown = options.signal ? AbortSignal.any([options.signal, memory.stopHostSamples.signal]) : memory.stopHostSamples.signal;
    await sampleRemoteHosts(ctx, (await inventory()).current, undefined, signal, shutdown);
  });
  // A closed or cancelled task is off the list: no transitions, no notifications (closing a task with no report is not a vanished window).
  stage('status collection', async signal => {
    const config = ctx.config;
    if (memory.statusSweep?.config === config) {
      observed = memory.statusSweep.rows;
      memory.rows = observed;
      await memory.transitionJournal.capture(ctx, observed);
      memory.statusSweep = undefined;
      return;
    }
    // A slow sweep may finish between ticks. Keep its result for the next tick instead of
    // discarding it and repeatedly starting the same work. WatchSteps keeps one sweep in flight.
    const rows = await collect();
    if (ctx.config !== config || options.signal?.aborted) throw new Error('watch configuration or run changed during status collection');
    await memory.transitionJournal.capture(ctx, rows);
    if (signal.aborted) memory.statusSweep = { config, rows };
    else memory.rows = observed = rows;
  });
  // DISPATCH0339: prompt delivery, prompt queues and report outputs run in every tick. Without this tick's status rows (status collection
  // cut or still running) they work from the last complete rows; a budget that runs out stops the pass at its next item, and the next
  // tick resumes the pass there (memory.deliveryCursor) instead of starting again at the first task.
  stage('task delivery and reports', async signal => {
    const fresh = observed;
    const base = fresh ?? memory.rows;
    if (!base && !isolated) return;
    let allRows = base ?? [];
    if (fresh && await autoClosePulled(ctx, allRows)) allRows = await collect();
    const inventory = await memory.launchHealth.records.current(ctx.config, ctx.runner.now());
    const records = new Map(inventory.map(record => [record.window, record]));
    const resume = memory.deliveryCursor;
    memory.deliveryCursor = undefined;
    // The items of `phase` this tick: all of them, or (resuming) those from the item the last cut stopped at.
    const pass = <T>(phase: DeliveryPhase, items: T[], key: (item: T) => string): T[] => {
      if (!resume || resume.phase !== phase) return items;
      const at = items.findIndex(item => key(item) === resume.key);
      return at < 0 ? items : items.slice(at);
    };
    const runs = (phase: DeliveryPhase) => !resume || DELIVERY_PHASES.indexOf(phase) >= DELIVERY_PHASES.indexOf(resume.phase);
    const cut = (phase: DeliveryPhase, key: string) => { memory.deliveryCursor = { phase, key }; };
    let changed = false;
    if (runs('delivery')) for (const row of pass('delivery', allRows, row => row.windowName)) {
      if (signal.aborted) return cut('delivery', row.windowName);
      const record = !row.closed && !row.cancelled && !row.archived ? records.get(row.windowName) : undefined;
      if (row.tmuxLost || row.launchExit || row.state === 'host-unreachable') continue;
      let delivery = record?.promptDelivery;
      if (record?.host && delivery === 'launching' && row.window === 'alive') {
        await setHeaderField(ctx.runner, taskFile(ctx.config, record.window), 'prompt_delivery', 'pending');
        delivery = 'pending';
      }
      if (record && ['pending', 'sending', 'confirming', 'needs-attention', 'needs-input'].includes(delivery ?? '')) {
        if (delivery === 'pending' && row.window !== 'alive') continue;
        const result = await deliverPendingPrompt(ctx, row.windowName);
        // The baseline tick has no transition notifier yet; later deadlines use NOTIFY_ON below.
        if (result === 'needs-attention' && delivery !== 'needs-attention' && !memory.started) {
          const updated = readTaskRecord(ctx.config, row.windowName);
          const text = `${row.task}: ${updated?.promptError}`;
          await new Alerts(ctx, notifier, { self: options.self }).send({ task: row.task, window: row.windowName }, 'needs-attention', text, 'watch');
        }
        if (result !== 'pending') changed = true;
      }
    }
    if (signal.aborted) return cut('prompt queues', '');
    // A fresh sweep after a delivery only when this tick has its own rows: the fallback rows are the last complete ones, kept as they are.
    if (changed && fresh) allRows = await collect();
    const byWindow = new Map(allRows.map(row => [row.windowName, row.state]));
    const current = changed ? await memory.launchHealth.records.current(ctx.config, ctx.runner.now()) : inventory;
    if (runs('prompt queues')) for (const record of pass('prompt queues', current, record => record.window)) {
      if (signal.aborted) return cut('prompt queues', record.window);
      if (record.closed || record.cancelled || record.host && ctx.hosts.connection(record.host).unreachable) continue;
      // Avoid opening the shared start lock for inactive FIFOs. Drain revalidates under the lock.
      const pending = record.pendingPrompt && record.promptDelivery !== 'sent';
      if (pending || fs.existsSync(queueFile(ctx, record.window)) && readPromptQueue(ctx, record.window).length) {
        await drainPromptQueue(ctx, record.window, byWindow.get(record.window));
      }
    }
    if (signal.aborted) return cut('report outputs', '');
    if (!base) return;
    // A waiting agent may have written its report somewhere else than the spec says: record a candidate without changing the execution state.
    if (fresh && !isolated && !signal.aborted && await syncWaitingReports(ctx, allRows, records, signal)) allRows = await collect();
    const ready = new Set(allRows.filter(row => row.state === 'report-ready').map(row => row.task));
    const byTask = new Map(allRows.map(row => [row.task, row]));
    for (const record of pass('report outputs', current, record => record.window)) {
      if (signal.aborted) return cut('report outputs', record.window);
      const row = byTask.get(record.task);
      const signature = row?.reportSignature;
      if (!signature || row.report !== 'yes' || !(ready.has(record.task) || record.closed || record.cancelled) || memory.journaledReports.get(record) === signature) continue;
      await journalOutputs(ctx, record);
      if (row.outputs_pending !== true && !signal.aborted) memory.journaledReports.set(record, signature);
    }
    if (!signal.aborted && fresh) {
      await memory.transitionJournal.capture(ctx, allRows);
      memory.rows = processed = allRows;
    }
  }, 'status collection');
  if (isolated) stage('report discovery', async signal => {
    const windows = activeRows()?.filter(row => !row.archived && row.report !== 'yes').map(row => row.windowName);
    if (windows?.length) await watchMaintenance(ctx, {kind: 'reports', windows}, WATCH_STEP_TIMEOUT_MS - 1000, signal);
  }, 'status collection');
  for (const [name, run] of [
    ['limited recovery', (rows: StatusRow[]) => limitedTick(ctx, rows, notifier)],
    ['overload recovery', (rows: StatusRow[]) => overloadTick(ctx, rows, notifier)],
    ['window decorations', (rows: StatusRow[]) => decorateWindows(ctx, memory, rows)],
  ] as const) stage(name, async () => { const rows = activeRows(); if (rows) await run(rows); }, 'task delivery and reports');
  // DIALOG0278-BENIGN: a tip dialog ("Teach auto mode … 3. Don't show again") is answered and logged, not left in needs-input.
  // PERF0279: a perf holder waiting for the owner longer than perf.holder_wait_max is said once.
  stage('perf holders', async () => { const rows = activeRows(); if (rows) for (const l of await perfHolderTick(ctx, rows, notifier, (task, state) => { const seen = memory.tasks.get(task); return seen?.state === state ? seen.since : undefined; })) await startLog(l); }, 'transitions');
  stage('benign dialogs', async () => { const rows = activeRows(); if (rows) for (const l of await answerBenignDialogs(ctx, rows)) await startLog(l); }, 'status collection');
  stage('away', async () => {
    const awayChange = await awayTick(ctx);
    if (awayChange) await startLog(`away ${awayChange} (away.auto_idle)`);
  });
  stage('reviews', async () => reviewTick(ctx, await inventory()));
  // WATCHSTALL0278: a consultation waiting for the owner's repair finishes the stage (said once); only other failures fail it.
  stage('consultations', () => consultTick(ctx).catch(error => {
    if (error instanceof ConsultHeld) return noteConsultHeld(ctx, error, startLog);
    throw error;
  }));
  stage('blocked queue', () => processed ? announceBlocked(ctx, notifier, processed, {self: options.self, log: startLog}) : Promise.resolve(), 'task delivery and reports');
  stage('cohorts', async () => { if (processed) await cohortTick(ctx, notifier, processed, startLog, (await inventory()).current); }, 'task delivery and reports');
  stage('collisions', signal => withCommandStage(WATCH_STEP_TIMEOUT_MS, signal, () => collisionTick(ctx, memory.collisions, notifier, startLog)));
  // WATCHHOST0279: host sampling depends on no other stage (status collection, task inventory, disk), so a slow local stage never stops it.
  stage('host sampling', () => refreshHostHealth(ctx));
  stage('machine load', () => recordMachineLoad(ctx));
  stage('disk alerts', async signal => {
    if (isolated) {
      const report = disk();
      void report.catch(() => undefined);
      return diskTick(ctx, notifier, startLog, undefined, () => report, signal, measure);
    }
    await diskTick(ctx, notifier, startLog, (await inventory()).all, disk, signal);
  });
  stage('report deliveries', () => applyReportDeliveries(ctx));
  stage('MCP notices', () => mcpWriteNotice(ctx, async text => { await notifier.notify('agentctl', text); }));
  stage('usage', async () => {
    const records = (await inventory()).all;
    const sent = await usageTick(ctx, notifier, startLog, records);
    // ACTL-0275 B: the usage read fast path. The token aggregation yields to the event loop and runs at most once at a time; the
    // stage does not wait for it, so a slow first aggregation over hundreds of archived tasks never holds up the tick.
    void refreshUsageSnapshot(ctx, records, memory.rows).catch(error => startLog(`usage snapshot: ${error instanceof Error ? error.message : String(error)}`));
    return sent;
  });
  stage('phone', async () => { for (const line of await phoneTick(ctx)) await startLog(line); });
  stage('attention', async () => { const rows = allRows(); if (rows) await attentionTick(ctx, rows, notifier); }, 'task delivery and reports');
  const events: WatchEvent[] = [];
  stage('journal transitions', () => memory.transitionJournal.flush(ctx), 'status collection', 'task delivery and reports');
  stage('transitions', async signal => {
    const rows = activeRows();
    if (!rows) return;
    const now = ctx.runner.now();
    for (const row of rows) {
      if (signal.aborted) return;
      if (!row.tmuxLost) continue;
      const record = readTaskRecord(ctx.config, row.windowName);
      if (!record || await ctx.localTmux.paneExists(record.window, record.windowId)) continue;
      await tmuxLoss(ctx, record, false, false, row.hint?.includes('serwer/sesja tmux działa'));
    }
    await tmuxServerLossTick(ctx, rows, {
      notify: text => notifier.notify('agentctl', text).then(() => undefined),
      post: (subject, body) => postMessage(ctx, OWNER_IDENTITY, {kind: 'info', channel: 'agentctl', to: 'owner', subject, body}).then(() => undefined),
    });
    events.push(...detectTransitions(memory, rows, now, ctx.config.watch.waitingAfter * 1000));
    const alerts = new Alerts(ctx, notifier, { self: options.self });
    const byTask = new Map(rows.map(row => [row.task, row]));
    const baseline = [];
    for (const e of events) {
      if (signal.aborted) break;
      if (e.reason === 'baseline') { baseline.push(logLine(now, e)); continue; }
      const row = byTask.get(e.task);
      if (e.notification && row) {
        if (e.to === 'report-ready' && e.reason === 'transition') e.notification = reportReadyText(e.task, readVerdict(row.reportPath, ctx.config.notify.verdictPattern, row.reviewOf != null));
        if (e.to === 'report-ready' && e.reason === 'transition') await recordReport(ctx, row.task);
        // The ledger key of a reminder differs from the state names, so it is never taken for the end-of-turn event.
        const key = e.reason === 'waiting-too-long' ? 'waiting-too-long' : e.to;
        if ((await alerts.send({ task: row.task, window: row.windowName }, key, e.notification, 'watch')) === 'duplicate') e.duplicate = true;
      }
      await ctx.runner.appendFile(watchLogPath(ctx), logLine(now, e));
      ctx.out(logLine(now, e).trimEnd());
    }
    if (baseline.length) await ctx.runner.appendFile(watchLogPath(ctx), baseline.join(''));
    if (!signal.aborted && gap > Math.max(300_000, 10 * ctx.config.watch.interval * 1000)) {
      const changes = events.filter(e => e.reason === 'transition').map(e => `${e.task}: ${e.from ?? 'new'} → ${e.to}`);
      await recordJournal(ctx, {kind: 'watch-resumed', text: `WATCH WZNOWIONY po przerwie ${formatDuration(gap)}; ${changes.join('; ') || 'bez zmian stanu zadań'}`});
    }
  }, 'task delivery and reports');
  let publishSnapshot: (() => Promise<void>) | undefined;
  const snapshotCycle = new AbortController();
  if (!ctx.runner.dryRun) {
    const {buildMcpSnapshot, publishMcpSnapshot, publishDegradedMcpSnapshot, degradedMcpSnapshot, writeWatchSnapshot} = await import('./mcp-tools.ts');
    const snapshot = watchSnapshotPath(ctx.config);
    const snapshotFailed = stateWriteFailure(snapshot)?.reason.startsWith('ENOSPC:');
    let published = false;
    let prepared: Record<string, unknown> | undefined;
    publishSnapshot = async () => {
      if (options.signal?.aborted) return;
      await memory.snapshotHeartbeatWrite;
      const previous = memory.snapshot ?? await readWatchSnapshot(ctx.config);
      const built = prepared ?? degradedMcpSnapshot(previous, ctx.runner.now(), allRows() ? 'snapshot preparation' : 'status collection',
        memory.diskReading?.report, {rows: allRows(), safeMode: options.safeMode});
      if (!built) return;
      const next = withOverload(built, memory, ctx.runner.now());
      await ctx.runner.writeFile(snapshot, JSON.stringify(next));
      memory.snapshot = next;
      published = Boolean(prepared);
      if (published && snapshotFailed) memory.recoveredWrites.add('snapshot watch');
    };
    stage('snapshot preparation', async signal => {
      const rows = allRows();
      if (!rows) return;
      const publishSignal = AbortSignal.any([signal, snapshotCycle.signal]);
      if (publishSignal.aborted) return;
      if (isolated || options.safeMode) {
        const config = ctx.config;
        const sample = memory.diskReading?.config === config ? memory.diskReading.report
          : {volumes: [], worktreeBytes: null, level: 'unknown' as const, measuredAt: new Date(ctx.runner.now()).toISOString()};
        const snapshot = isolated
          ? await watchMaintenance(ctx, {kind: 'snapshot', rows, disk: sample, safeMode: options.safeMode === true, statusStats: memory.statusStats}, WATCH_STEP_TIMEOUT_MS, publishSignal)
            .catch(error => { if (!publishSignal.aborted) throw error; })
          : await buildMcpSnapshot(ctx, rows, undefined, sample, options.safeMode);
        if (!snapshot || ctx.config !== config || publishSignal.aborted) return;
        if (options.backgroundStarts) prepared = snapshot as Record<string, unknown>;
        else await writeWatchSnapshot(ctx, snapshot);
      } else if (options.backgroundStarts) {
        const snapshot = await buildMcpSnapshot(ctx, rows, undefined, await disk());
        if (!publishSignal.aborted) prepared = snapshot as Record<string, unknown>;
      } else await publishMcpSnapshot(ctx, rows, undefined, publishSignal, await disk());
      if (!options.backgroundStarts) published = !publishSignal.aborted;
    }, options.backgroundStarts ? 'status collection' : 'task delivery and reports');
    stage('degraded snapshot', async signal => {
      if (published || stateWriteFailure(snapshot)) return;
      // Recovery can publish without redoing a slow disk inventory. A prior complete snapshot retains its age and rows.
      if (!signal.aborted) await publishDegradedMcpSnapshot(ctx, undefined, allRows() ? 'snapshot preparation' : 'status collection');
    }, 'snapshot preparation');
    stage('state write recovery event', async () => {
      if (published && snapshotFailed) memory.recoveredWrites.add('snapshot watch');
      if (!published || !memory.recoveredWrites.size) return;
      await recordJournal(ctx, { kind: 'state-write-recovered', text: `zapis stanu wznowiony: ${[...memory.recoveredWrites].join(', ')}` });
      memory.recoveredWrites.clear();
    }, 'snapshot preparation', 'state write recovery');
  }
  stage('integration GC proposals', async signal => {
    if (!isolated) return watchIntegrationGc(ctx, signal, await inventory());
    const now = ctx.runner.now();
    if (now - memory.integrationAt < 5 * 60_000) return;
    memory.integrationAt = now;
    await watchMaintenance(ctx, {kind: 'integration'}, 120_000, AbortSignal.any([signal, ...(options.signal ? [options.signal] : [])]));
  });
  if (isolated) stages.get('integration GC proposals')!.budget = 121_000;
  if (options.safeMode) {
    const keep = new Set(['state write recovery', 'retention', 'accepted MCP writes', 'queue', 'launch health', 'remote host samples', 'status collection',
      'task delivery and reports', 'report discovery', 'report deliveries', 'journal transitions', 'transitions', 'snapshot preparation',
      'degraded snapshot', 'state write recovery event']);
    for (const name of stages.keys()) if (!keep.has(name)) stages.delete(name);
  }
  // WATCHOVERLOAD0328: an overloaded watch runs the optional stages less often (backing off while they keep timing out).
  if (!options.safeMode) for (const name of [...stages.keys()]) if (memory.load.shed(name)) stages.delete(name);
  const priority = memory.steps.priority(stages);
  if (options.backgroundStarts) {
    const nextTurn = new Promise<void>(resolve => setImmediate(resolve));
    // DISPATCH0339: a queue run still going (a slow tick) gets one follow-up run of this tick's dispatch, not a skip.
    const admit = (): Promise<void> => execute('queue').catch(error => ctx.out(errorMessage(error)));
    const track = (work: Promise<void>): void => {
      const tracked: Promise<void> = work.finally(() => { if (memory.admission === tracked) memory.admission = undefined; });
      memory.admission = tracked;
    };
    if (!memory.admission) track(nextTurn.then(admit));
    else {
      memory.steps.busy('accepted MCP writes');
      if (!memory.admissionFollowUp) {
        memory.admissionFollowUp = true;
        track(memory.admission.then(() => { memory.admissionFollowUp = false; return admit(); }));
      }
    }
    if (!options.safeMode && !isolated) void disk().catch(() => undefined);
    const foreground = new Set(['status collection', 'snapshot preparation', 'degraded snapshot', 'state write recovery event']);
    // STATUSJSON0288: the short interval-based publication budget only protects readers that already have a complete snapshot to retain
    // (a degraded heartbeat keeps its rows, queue and capacity). Without one, the first sweep gets the full step budget: a heartbeat
    // with no rows or capacity makes MCP status fall back to text without tasks, and a loaded host never finishes inside interval * 750 ms.
    const complete = (() => {
      let known = memory.snapshot;
      if (!known) try { known = JSON.parse(fs.readFileSync(watchSnapshotPath(ctx.config), 'utf8')); } catch { /* no snapshot yet */ }
      // SNAPSTARVE0288B: a retained snapshot older than max(3 * interval, 10 s) means the short budget keeps cutting the sweep and only
      // re-publishes the old copy, so the cycle gets the full step budget until a fresh complete snapshot exists.
      const age = ctx.runner.now() - Number(known?.at);
      const fresh = Number.isFinite(age) && age <= Math.max(3 * ctx.config.watch.interval * 1000, 10_000);
      return fresh && Boolean(known?.capacity) && Array.isArray(known?.queue) && Array.isArray(known?.rows);
    })();
    const snapshot = memory.steps.run(ctx, watchLogPath(ctx), 'snapshot publication cycle', async signal => {
      signal.addEventListener('abort', () => snapshotCycle.abort(), {once: true});
      await execute('snapshot preparation');
    }, options.stepClock, complete ? Math.min(WATCH_STEP_TIMEOUT_MS, ctx.config.watch.interval * 750) : WATCH_STEP_TIMEOUT_MS);
    for (const name of new Set([...(priority ? [priority] : []), ...stages.keys()])) {
      if (name === 'accepted MCP writes' || name === 'queue' || foreground.has(name)) continue;
      const work = nextTurn.then(() => execute(name)).catch(error => ctx.out(errorMessage(error))).finally(() => memory.maintenance.delete(work));
      memory.maintenance.add(work);
    }
    await snapshot;
    snapshotCycle.abort();
    if (publishSnapshot) await memory.steps.run(ctx, watchLogPath(ctx), 'snapshot write', publishSnapshot, options.stepClock,
      Math.min(5_000, ctx.config.watch.interval * 250));
    if (memory.recoveredWrites.size) {
      const work = execute('state write recovery event').finally(() => memory.maintenance.delete(work));
      memory.maintenance.add(work);
    }
  } else {
    if (priority) await execute(priority);
    for (const name of stages.keys()) await execute(name);
  }
  await memory.steps.flush(ctx);
  return events;
}

export interface WatchOptions {
  /** WATCHCWD0279: pin the working directory to AGENTCTL_HOME at start and every tick (the CLI passes the real process; tests a fake). */
  pinCwd?: CwdOps;
  titleOutput?: { write(text: string): unknown };
  insideTmux?: boolean;
  /** Where the configuration is read again from; default: config.yaml next to the one this run started with. */
  configStore?: ConfigStore;
  /** Makes the notifier again when the `notify` section changed. */
  remakeNotifier?: () => Promise<Notifier>;
  /** Ctrl-C. */
  signal?: AbortSignal;
  /** Stop after this many ticks (tests). */
  maxTicks?: number;
  /** Run queue admission independently of status even when collecting per-tick diagnostics. */
  backgroundStarts?: boolean;
  safeMode?: boolean;
  /** This very agentctl as a command line, for the click action of notifications. */
  self?: SelfArgv | undefined;
  /** A supervisor relaunches the watch process after a stuck stage. */
  onStall?: () => never;
  onTick?: (tick: number, memory: WatchMemory, elapsedMs: number) => Promise<void> | void;
  observeStep?: WatchStepObserver;
}

export const WATCH_RESTART_CODE = 75;
export class WatchRestart extends Error {}

/**
 * Read config.yaml again if its text changed. A file that loads comes into force at once (the next tick sees it: a raised limit starts the
 * waiting tasks, a new `mcp.allow` is known to the server on its next call); a file that does not load leaves the previous settings in force
 * and is reported once in the log, and `status` and `doctor` say so.
 */
export async function reloadConfig(ctx: Context, store: ConfigStore, by = 'watch', guardLegacyLimits = false): Promise<ConfigRefresh> {
  const before = ctx.config;
  const log = async (text: string): Promise<void> => {
    await ctx.runner.appendFile(watchLogPath(ctx), `${new Date(ctx.runner.now()).toISOString()}  ${text}\n`);
    ctx.out(text);
  };
  const refresh = async () => {
    const outcome = store.refresh(ctx.runner.now());
    if (outcome.config !== before) ctx.setConfig(outcome.config);
    if (guardLegacyLimits && !outcome.config.reloadWarning) await fenceLegacyLimits(ctx);
    await announceLimitConfigChange(ctx, before, outcome.config).catch(error => log(`config: ${errorMessage(error)}`));
    return outcome;
  };
  const r = ctx.runner.dryRun ? await refresh() : await withFileLock(limitEditLock(before.path), refresh);
  if (r.error) await log(`config: ${r.error}`);
  else if (r.changed) {
    await log(`config: reloaded (${r.keys.join(', ')})`);
    // QH: a changed usage.queue_hold (set_limits, limits set or a hand edit) is in force from this tick and said once.
    const hold = holdDiffText(before.usage.queueHold, r.config.usage.queueHold);
    if (hold) await recordJournalOnce(ctx, { kind: 'limits-changed', text: hold });
  }
  if (r.error || r.changed || before.reloadWarning) noteConfigState(configStatePath(r.config), by, ctx.runner.now(), r.error ?? r.config.reloadWarning);
  return r;
}

/** One notification "N zadań do wznowienia" when the watcher starts and tasks can be resumed (`agentctl resume`). Returns how many. */
export async function announceResumable(ctx: Context, notifier: Notifier, rows?: StatusRow[], records?: ReadonlyMap<string, TaskRecord>): Promise<number> {
  const n = (await findResumable(ctx, {rows, records, automaticOnly: true})).length;
  if (n === 0) return 0;
  const text = resumeText(n);
  await ctx.runner.appendFile(watchLogPath(ctx), `${new Date(ctx.runner.now()).toISOString()}  resume: ${text}\n`);
  ctx.out(`resume: ${text}`);
  await notifier.notify('agentctl', text).catch(() => undefined);
  return n;
}

/** Foreground loop: tick every `watch.interval` seconds until aborted. */
export async function runWatch(ctx: Context, notifier: Notifier, opts: WatchOptions = {}): Promise<void> {
  const insideTmux = opts.insideTmux ?? Boolean(process.env.TMUX);
  if (insideTmux) await applyInstanceLabel(ctx).catch(() => undefined);
  const titleOut = opts.titleOutput ?? (process.stdout.isTTY && !ctx.runner.dryRun ? process.stdout : undefined);
  const restoreTitle = titleOut ? await beginTitle(ctx, titleOut, packageVersion(), 'watch', insideTmux) : undefined;
  try { await watchLoop(ctx, notifier, opts); }
  finally { await restoreTitle?.(); }
}

/**
 * WRITEQ0298: while status collection runs past the publication interval, the snapshot is published again as degraded ("status
 * collection", its data age kept in `at`) from the write loop's poll, so readers never see a silent watch because a sweep is slow.
 * Recheck the collection after the read. A complete publication waits for a degraded write already in progress.
 */
export async function collectionHeartbeat(ctx: Context, memory: WatchMemory, safeMode: boolean): Promise<void> {
  // WATCHOVERLOAD0328: any late publication of a live watch is republished as degraded, not only one behind status collection: an
  // overloaded watch whose snapshot preparation or write keeps timing out still shows a health checker that it is alive.
  const writing = () => memory.steps.runningSince('snapshot write') !== undefined;
  if (writing()) return;
  const every = Math.max(3 * ctx.config.watch.interval * 1000, 10_000);
  const known = memory.snapshot;
  const previous = known ?? await readWatchSnapshot(ctx.config);
  const now = ctx.runner.now();
  const published = Math.max(Number(previous?.at) || 0, Number(previous?.degraded_at) || 0);
  if (now - published < every || writing() || memory.snapshot !== known) return;
  const {degradedMcpSnapshot, writeWatchSnapshot} = await import('./mcp-tools.ts');
  if (writing() || memory.snapshot !== known) return;
  const step = memory.steps.runningSince('status collection') !== undefined ? 'status collection'
    : memory.load.since !== undefined ? 'overload' : 'snapshot preparation';
  const degraded = degradedMcpSnapshot(previous, now, step, memory.diskReading?.report, {rows: memory.rows, safeMode});
  if (!degraded) return;
  const next = withOverload(degraded, memory, now);
  const write = writeWatchSnapshot(ctx, next).then(() => { memory.snapshot = next; });
  memory.snapshotHeartbeatWrite = write.catch(() => undefined);
  try { await write; } finally { delete memory.snapshotHeartbeatWrite; }
}

async function watchLoop(ctx: Context, notifier: Notifier, opts: WatchOptions): Promise<void> {
  let memory = new WatchMemory(opts.observeStep);
  const startedAt = ctx.runner.now(), version = packageVersion();
  const store = opts.configStore ?? new ConfigStore(() => loadGlobalConfig(path.dirname(ctx.config.path)), ctx.config);
  let current = notifier;
  const { interval, waitingAfter } = ctx.config.watch;
  ctx.out(`Watching every ${interval}s (waiting notice after ${waitingAfter}s), log: ${watchLogPath(ctx)}. Ctrl-C stops.`);
  // A change of the file is seen at once (and logged); the check at every tick is the safety net for a watcher that missed it.
  const reload = () => memory.steps.run(ctx, watchLogPath(ctx), 'config reload', applyReload);
  let fileWatcher: fs.FSWatcher | undefined;
  try {
    fileWatcher = fs.watch(path.dirname(ctx.config.path), (_event, name) => {
      if (name === path.basename(ctx.config.path)) void reload();
    });
    fileWatcher.on('error', () => undefined);
  } catch {
    // no file watching here: the tick checks
  }
  const applyReload = async (): Promise<void> => {
    const before = ctx.config.notify;
    const r = await reloadConfig(ctx, store, 'watch', true);
    if (r.changed && JSON.stringify(before) !== JSON.stringify(ctx.config.notify) && opts.remakeNotifier) current = await opts.remakeNotifier();
  };
  let stalled = false;
  let incident: string[] = [];
  try {
    const saved = JSON.parse(fs.readFileSync(watchStallIncidentPath(ctx.config), 'utf8'));
    if (Array.isArray(saved?.stages)) incident = saved.stages.filter((name: unknown): name is string => typeof name === 'string');
  } catch { /* no incident in progress */ }
  const saveIncident = (stages: string[]): void => {
    incident = stages;
    if (ctx.runner.dryRun) return;
    try { atomicWriteFile(watchStallIncidentPath(ctx.config), JSON.stringify({version: 1, stages, at: ctx.runner.now()})); }
    catch (error) { ctx.out(`watch stall incident: ${errorMessage(error)}`); }
  };
  let snapshotHeartbeat: Promise<void> | undefined;
  // WRITEQ0298: accepted MCP writes and the heartbeat run on their own loop, never behind the tick, status collection or maintenance.
  const writes = !ctx.runner.dryRun && (opts.backgroundStarts ?? (opts.maxTicks === undefined && !opts.onTick)) ? new McpWriteLoop(ctx,
    {get clickable() { return current.clickable; }, notify: (title, message, click) => current.notify(title, message, click)},
    acceptedWriteApplier(ctx, {notify: (title, message, click) => current.notify(title, message, click)}, opts.self), {
      log: line => ctx.runner.appendFile(watchLogPath(ctx), `${new Date(ctx.runner.now()).toISOString()}  ${line}\n`).then(() => ctx.out(line)),
      pulse: () => {
        snapshotHeartbeat ??= collectionHeartbeat(ctx, memory, opts.safeMode === true)
          .catch(error => ctx.out(`watch snapshot heartbeat: ${errorMessage(error)}`))
          .finally(() => { snapshotHeartbeat = undefined; });
        return memory.steps.pulse(ctx);
      },
    }) : undefined;
  writes?.start();
  const unhost = hostAutoGc({ inventory: () => memory.inventory(ctx), disabled: opts.safeMode === true, ...(opts.signal ? { signal: opts.signal } : {}), log: line => ctx.runner.appendFile(watchLogPath(ctx), `${new Date(ctx.runner.now()).toISOString()}  ${line}\n`) });
  try {
    let startupAnnounced = false;
    const backgroundStarts = !ctx.runner.dryRun && (opts.backgroundStarts ?? (opts.maxTicks === undefined && !opts.onTick));
    let tickStarted = performance.now();
    for (let tick = 0; !opts.signal?.aborted && (opts.maxTicks === undefined || tick < opts.maxTicks); tick++) {
      if (tick > 0) await ctx.runner.sleep(Math.max(0, ctx.config.watch.interval * 1000 - (backgroundStarts ? performance.now() - tickStarted : 0)), opts.signal);
      if (opts.signal?.aborted) break;
      tickStarted = performance.now();
      if (opts.pinCwd) {
        try {
          const moved = enterStableDir(ctx.config, opts.pinCwd);
          if (moved) await ctx.runner.appendFile(watchLogPath(ctx), `${new Date(ctx.runner.now()).toISOString()} ${moved}\n`).catch(() => undefined);
        } catch (error) { ctx.out(`watch cwd: ${errorMessage(error)}`); }
      }
      if (backgroundStarts) void reload();
      else await reload();
      await watchTick(ctx, memory, current, { self: opts.self, signal: opts.signal, backgroundStarts, safeMode: opts.safeMode === true, writeLoop: writes !== undefined });
      if (!opts.safeMode && !startupAnnounced && memory.rows) {
        startupAnnounced = true;
        const rows = memory.rows;
        void memory.steps.run(ctx, watchLogPath(ctx), 'startup inventory', async () => {
          const records = await memory.launchHealth.records.current(ctx.config, ctx.runner.now());
          await announceResumable(ctx, current, rows, new Map(records.map(record => [record.window, record])));
        });
      }
      if (!ctx.runner.dryRun && !opts.signal?.aborted) {
        const progress = memory.steps.run(ctx, watchLogPath(ctx), 'watch progress', () => ctx.runner.writeFile(watchProgressPath(ctx.config),
          JSON.stringify({version, pid: process.pid, tick: tick + 1, startedAt, at: ctx.runner.now(), cwd: currentDir(opts.pinCwd), safeMode: opts.safeMode === true})));
        if (!backgroundStarts) await progress;
      }
      // WATCHOVERLOAD0328: a live watch that is overloaded or publishes only old data tells the owner once per incident.
      if (!opts.signal?.aborted) await watchDegradedAlarm(ctx, memory.load, {
        notify: text => current.notify('agentctl', text).then(() => undefined),
        post: (subject, body) => postMessage(ctx, OWNER_IDENTITY, {kind: 'info', channel: 'agentctl', to: 'owner', subject, body}).then(() => undefined),
      }).catch(error => ctx.out(`watch degraded alarm: ${errorMessage(error)}`));
      await opts.onTick?.(tick + 1, memory, performance.now() - tickStarted);
      // WATCHSTALL0278: an incident lasts until each of its stages completes; restarts within it (this loop's or the supervisor's
      // process restart) do not tell the owner again.
      const over = incident.filter(name => memory.steps.succeeded(name));
      if (over.length) saveIncident(incident.filter(name => !over.includes(name)));
      memory.steps.resumed(ctx);
      const blocking = new Set(['status collection', 'accepted MCP writes', 'queue', 'task delivery and reports', 'report deliveries', 'snapshot write']);
      const stalled = memory.steps.stalled(ctx.runner.now()).filter(name => !backgroundStarts || blocking.has(name));
      if (stalled.length && !opts.safeMode) {
        const text = `Watch wznawia pętlę po 10 min bez ukończenia etapów: ${stalled.join(', ')}`;
        ctx.out(text);
        if (stalled.some(name => !incident.includes(name))) {
          saveIncident([...new Set([...incident, ...stalled])]);
          await recordJournal(ctx, {kind: 'watch-stage-restarted', owner: 'owner', text});
          // WALLNOISE0279: the same stalled stages again (a stage that stalls, recovers and stalls) stay in the journal only.
          const stages = [...new Set([...incident])].sort().join(',');
          if (wallNoteChanged(ctx, 'watch-stage-restarted', stages)) await postMessage(ctx, OWNER_IDENTITY, {kind: 'info', channel: 'agentctl', to: 'owner', subject: 'Watch wznowił pętlę etapów', body: text}).catch(error => ctx.out(errorMessage(error)));
        } else {
          await ctx.runner.appendFile(watchLogPath(ctx), `${new Date(ctx.runner.now()).toISOString()}  ${text} (same incident, owner already told)\n`);
        }
        if (opts.onStall) opts.onStall();
        await memory.admission;
        await memory.queue.idle();
        memory.launchHealth.close();
        memory.archive.close();
        await memory.launchHealth.idle();
        memory = new WatchMemory(opts.observeStep);
      }
    }
  } catch (error) {
    stalled = error instanceof WatchStalled;
    throw error;
  } finally {
    memory.stopHostSamples.abort();
    fileWatcher?.close();
    unhost();
    // A request already running finishes; the pending ones stay for the next watcher.
    await writes?.stop();
    await snapshotHeartbeat;
    // A stopped watcher lets an automatic GC run finish the item it is deleting; the run itself stops at the next item.
    await autoGcIdle();
    memory.launchHealth.close();
    memory.archive.close();
    // A start in progress is not abandoned half way: the window and the prompt are its result.
    if (!stalled && !(memory.steps.stalled(ctx.runner.now()).length && opts.onStall)) {
      await memory.admission;
      await memory.queue.idle();
      await Promise.allSettled(memory.maintenance);
      const restored = await restoreWindowNames(ctx, memory);
      if (restored > 0) ctx.out(`Window names restored (${restored}).`);
    }
  }
}

/**
 * `watch --tmux`: make sure window "watch" exists in the agentctl session, running `commandLine`.
 * Returns what happened; never starts a second watcher.
 */
export function ensureWatchWindow(ctx: Context, commandLine: string, cwd: string): Promise<EnsureResult> {
  return ensureWindow(ctx, WATCH_WINDOW, commandLine, cwd);
}
