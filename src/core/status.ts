import { HostUnreachable } from './host-runner.ts';
import { hostSampleIdentity, hostSampleNote } from './host-sampler.ts';
import { remoteAttachHint, syncRemoteOnce, REMOTE_SYNC_BUDGET_MS } from './host-runtime.ts';
import { quotaError, quotaReset } from './quota-error.ts';
import { transcriptQuotaError } from './transcript.ts';
import { PATTERN_FLAGS } from './config.ts';
import { tmuxLoss, WINDOW_GONE } from './tmux-loss.ts';
import { expectedStartClosure, inLaunchGrace, launchExitText, legacyLaunch, readLaunchExit, saveLaunchTail } from './start-failure.ts';
import type { LaunchExit } from './start-failure.ts';
import { pendingStarts } from './start-lock.ts';
import { readQueue } from './queue.ts';
import { provider, matchesProviderCommand, isProviderLauncher } from './providers/registry.ts';
import { atomicWriteFileAsync, stateWriteFailure } from './atomic-file.ts';
import { pollCacheGet, pollCacheSet } from './poll-cache.ts';
import { fileVersion } from './file-version.ts';
import { cachedRequest } from './response-budget.ts';
import { tryFileLock } from './file-lock.ts';
import { promptQueueView } from './prompt-queue.ts';
import { readOutputs, statusRefBatch, outputsPending } from './outputs.ts';
import type { OutputData, OutputVerdict } from './outputs.ts';
import path from 'node:path';
import { inspectReport, readReportFacts, type ReportState } from './report-state.ts';
import { sessionQuestion } from './codex-question.ts';
import { menuOptionLines } from './answer.ts';
import { findCandidates, shortPath } from './report-detect.ts';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { Context } from './context.ts';
import { formatModelEffort } from './equivalents.ts';
import { syncMirror } from './mirror.ts';
import type { MirrorResult } from './mirror.ts';
import { classifyScreen, taskState } from './state.ts';
import { deliveryEvidence, deliveryNote } from './prompt-delivery.ts';
import { readSessionEnd, readStoredEvent } from './event-command.ts';
import { claudeRegistryDir, nativeVerdict, readClaudeRegistry } from './native-state.ts';
import type { ClaudeLive, NativeVerdict } from './native-state.ts';
import { extractQuestion } from './events.ts';
import type { TaskState } from './state.ts';
import { taskProgress } from './progress.ts';
import type { Progress } from './progress.ts';
import { screenMetadata, lastContentLine } from './tmux.ts';
import { listArchivedRecords, listTaskRecords, setHeaderFields, taskFile } from './taskstore.ts';
import { allowedSpeeds, observeSpeed, recordSpeedReading, speedFromScreen, speedHint } from './speed.ts';
import type { TaskRecord } from './taskstore.ts';
import { attachCollisions } from './collisions.ts';
import type { Collide } from './collisions.ts';
import { BOARD_WINDOW, MANAGER_WINDOW } from './windows.ts';
import { WATCH_WINDOW } from './watch.ts';
import { formatDuration, formatLocalTime, shellQuote } from './util.ts';
import type { AgentName } from './config.ts';
import { taskTokenMap } from './usage.ts';
import type { TaskTokens } from './usage.ts';
import type { UsageReader } from './usage-sources.ts';
import { openReader } from './usage.ts';
import { formatTokens } from './usage-parse.ts';
import { reportSlotRelease, reportSlotReleaseAt, slotStateLabel } from './report-slot.ts';
import type { SlotRelease } from './report-slot.ts';

export interface StatusRow {
  owner?: string;
  host?: string;
  task: string;
  outputs?: OutputData['outputs'];
  outputs_valid?: boolean;
  outputs_partial?: boolean;
  outputs_pending?: boolean;
  outputs_errors?: string[];
  outputs_warnings?: string[];
  verdict?: OutputVerdict;
  decisionsCount?: number;
  actionsCount?: number;
  promptQueue?: ReturnType<typeof promptQueueView>;
  promptDelivery?: string;
  /** How the last message reached the agent: delivered / queued-in-agent / not-delivered-in-field. */
  deliveryResult?: string;

  attempt?: number;
  attemptId?: string;
  summaryDelivered?: string | null;
  /** Effective agent, model and effort: what is actually running. */
  agent: string;
  model: string;
  effort: string;
  /** "agent model/effort" as ordered in the spec, and as it runs. They differ after --agent or a limit switch. */
  requested: string;
  observed?: TaskRecord['observed'];
  /** SPEED0277-GUARD: the speed the agent runs at (codex: standard, fast, ultrafast) as last read from its footer or session log. */
  speed?: string;
  observedWarning?: string;
  effective: string;
  switchedBy: 'flag' | 'limit' | null;
  state: TaskState;
  /** A launched tmux window disappeared before completion; recovery is in hint. */
  tmuxLost?: boolean;
  launchExit?: LaunchExit;
  window: 'alive' | 'gone';
  /** The tmux window name of the task without any state icon, and tmux's ID of the window while it exists. */
  windowName: string;
  windowId: string | null;
  /** UTC, `YYYY-MM-DD HH:MM` (unchanged; this is what `status --json` and the mirror carry). */
  started: string;
  /** The same moment in local time, for the table. */
  startedLocal: string;
  /** Running time for live windows; for closed ones, time until the report was last written; "-" if unknown. */
  duration: string;
  /** The report file exists. */
  report: 'yes' | 'missing';
  reportPath: string;
  reportSignature?: string;
  /** When the report file last changed (ms); the queue treats a missing verdict as still being written within `report.settle_s` (P94). */
  reportMtime?: number;
  /** Where the agent wrote the report when that was not the `report:` path (the file at `reportPath` is a copy). */
  reportSource?: string;
  reportConfirmed?: string;
  /** ISO time of the last pull that took the current report; null when never pulled or the report changed since. */
  pulled: string | null;
  /** RRSLOT0331: the alive window holds no provider/host slot because its report is complete (idle, pulled or past the grace). */
  slotReleased?: SlotRelease;
  /** RRSLOT0331: when a complete report that still counts stops counting (ms). */
  slotReleaseAt?: number;
  lastLine: string;
  usage_hint?: string | null;
  usage_reset_at?: string | null;
  draft_input?: string | null;
  reportCandidate?: string;
  /** Commits over the base and changed files per worktree ("2c 7f"); null when the task has no readable worktree. */
  progress: Progress | null;
  /** Active tasks of the same repository that changed some of the same files (needs the progress of both): task and number of shared files. */
  collide: Collide[];
  /** What to do about this row (orphans: the adopt command, limited tasks: the move command); null otherwise. */
  hint: string | null;
  /** The question the agent waits on (state needs-input), from the screen or from its event; null otherwise. */
  question: string | null;
  /** The numbered options of the menu a needs-input/needs-trust frame shows ("1. Approve once", …); absent otherwise. */
  menuOptions?: string[];
  /** `pin: true` in the spec: the task is never moved to the other provider. */
  pin: boolean;
  integration?: boolean;
  placementReason?: string;
  limitEvidence?: {text: string; reset?: number};
  /** The task has no tmux window any more (or was moved to the other provider): it is done, whatever it left behind. Shown under "Finished" on the board. */
  finished: boolean;
  /** Hidden from board and status: by `agentctl hide`, or by itself (`auto`: no window and the report was pulled). The task and its worktree are untouched. */
  hidden: boolean;
  /** `closed`: `agentctl close` ran and the window is gone, or the state folder is in the archive. */
  hiddenBy: 'user' | 'auto' | 'closed' | 'cancelled' | null;
  /** The task was closed (`agentctl close`) and has no window: state `closed`, listed only by `status --all`. */
  closed: boolean;
  /** ISO time of the `close`; null when not closed (or an archived folder that does not say). */
  closedAt: string | null;
  /** The state folder sits in the archive (`agentctl archive`, or moved there by hand). */
  archived: boolean;
  /** `agentctl cancel` ran and the window is gone: state `cancelled`, listed only by `status --all`. Its report, if one was written, stays. */
  cancelled: boolean;
  /** ISO time of the `cancel` and the reason that was given; null when not cancelled (or none given). */
  cancelledAt: string | null;
  cancelReason: string | null;
  /** The cohort of the task (as first written); null when it has none. */
  cohort: string | null;
  /** The task that took over after `agentctl move` (this one is then `superseded`), and the task this one continues. */
  supersededBy: string | null;
  continues: string | null;
  /** The task whose work this one reviews (its decisions and actions are the reviewer's, not the author's). */
  reviewOf?: string | null;
  /** Tokens of the sessions of the task (input + output + cache writes), when asked for (`CollectOptions.tokens`) and a session log was found; null otherwise (n/d). */
  tokens?: TaskTokens | null;
}

/** The rows `status` and the board show: without the hidden ones unless `all`. */
export function shownRows<T extends Pick<StatusRow, 'hidden'>>(rows: T[], all: boolean): T[] {
  return all ? rows : rows.filter((r) => !r.hidden);
}

/** For a task whose agent is unknown: guess it from the screen (Codex draws "›" prompts and "OpenAI Codex"). */
export function guessAgent(screen: string): AgentName {
  if (/Welcome to Kimi Code!|Kimi Code updated|^\s*│\s*>/m.test(screen)) return 'kimi';
  return /OpenAI Codex|^\s*›/m.test(screen) ? 'codex' : 'claude';
}

export interface CollectOptions {
  /** Use one local tmux activity sample to reuse settled screens. */
  watchPanes?: boolean;
  /** Watch retains settled closed rows until their header or report changes. */
  watchClosedRows?: ClosedRowCache;
  /** Board refresh uses remote samples published by watch. */
  remoteCachedOnly?: boolean;
  /** WATCHHOST0279: how long one collection waits for the remote mirrors (report, receipts) before it goes on with the last copies. */
  remoteSyncBudgetMs?: number;
  /** Watch confirms missing local windows and defers loss events until the sweep completed. */
  verifyWatchLoss?: boolean;
  /** Ask git for the progress of each worktree (default). The watcher and the close plan have no use for it. */
  progress?: boolean;
  /** Read paths use persisted facts and never discover files or ask git to scan a worktree. */
  cachedOnly?: boolean;
  /** Also the tasks whose state folder was moved to the archive (`status --all`, the board). */
  archived?: boolean;
  /** Add the tokens of each task (reads the session logs of the agents, incrementally). */
  tokens?: boolean;
  /** Records the caller already scanned (snapshotRecords): collectStatus does not scan the stores again. */
  records?: { current: TaskRecord[]; archived: TaskRecord[] };
  /** The usage reader for the tokens (default: a fresh one for this call). */
  reader?: UsageReader;
  /**
   * Cheap rows for closed/cancelled/archived tasks: skip the prompt queue, the outputs of a ready report and the token
   * collection for them (the board shows only their count unless the section is expanded). Their state and report stay exact.
   */
  shallowClosed?: boolean;
  /** false: no rows for windows without a state file. A caller that passes a subset of `records` wants those records only: every other task's window would look like an orphan and be captured (P93b). */
  orphans?: boolean;
  /**
   * STATUSSCALE0341: a bounded pass. Live windows are read first, then the other tasks from `cursor` (where the last cut pass stopped)
   * round the list. Once `signal` has aborted, a task whose window is not live keeps its row from `previous` (the rows published last)
   * instead of being read again; tasks without a previous row and at least STATUS_CHUNK other tasks are still read, so a pass always
   * moves on and every row is read again within a few passes. statusCollectStats() says how many rows were carried and where to resume.
   */
  partial?: { signal: AbortSignal; previous: readonly StatusRow[]; cursor?: string | undefined };
}

/** The settled rows of closed tasks, by record (watch memory: a WeakMap) and report version. */
export interface ClosedRowCache {
  get(record: TaskRecord): { version: string; row: StatusRow } | undefined;
  set(record: TaskRecord, value: { version: string; row: StatusRow }): void;
}

/**
 * STATUSSCALE0341: the closed-row cache of the watch's status child, which lives for one pass. A WeakMap of its own records was empty in
 * every pass, so every closed task was read again in every tick. The row is kept in the poll cache (persisted between passes) under the
 * content of the record, so a changed header still reads the task again.
 */
export function persistentClosedRows(stateDir: string): ClosedRowCache {
  const key = (record: TaskRecord) => `closed-row:${stateDir}:${record.window}`;
  const version = (record: TaskRecord) => createHash('sha1').update(JSON.stringify(record)).digest('base64url');
  return {
    get: record => pollCacheGet<{ version: string; row: StatusRow }>(key(record), version(record)),
    set: (record, value) => pollCacheSet(key(record), version(record), value),
  };
}

const idleObservations = new Map<string, { working: boolean; idle: number; attempt: string; observedWork: boolean; workStopAt?: string }>();

/**
 * ACTL-0275 A: the last screen of a window, kept while the agent's own files (Claude registry + transcript, Codex rollout) say
 * nothing changed. A capture is reused only when the files settle the state (working or turn-done), the files' key (registry
 * status, phase, turn) is the one of that capture, the capture agreed with the files, no event arrived after it and it is younger
 * than NATIVE_SCREEN_MAX_AGE_MS. Otherwise the window is captured as before (the screen stays the last resort).
 */
const nativeScreens = new Map<string, { identity: string; key: string; at: number; screen: string }>();
export const NATIVE_SCREEN_MAX_AGE_MS = 60_000;

/** The cost of the last collection: wall time, captures made and captures the session files made unnecessary. */
export interface StatusCollectStats {
  at: number; pollMs: number; windows: number; captures: number; reused: number; registry: number;
  /** STATUSSCALE0341: rows of a cut pass kept from the previous rows, and the task the next pass starts at. */
  carried?: number; cursor?: string;
}
let lastStats: StatusCollectStats | undefined;
export const statusCollectStats = (): StatusCollectStats | undefined => lastStats;

/** "Claude session ended (logout)": the SessionEnd hook of this attempt, for a window that is gone. */
function sessionEndHint(config: Context['config'], record: TaskRecord): string | null {
  const end = readSessionEnd(config, record);
  return end ? `sesja Claude zakończona (SessionEnd: ${end.reason})` : null;
}

/** Native signals settle only tasks whose prompt is delivered and whose launch is over: those phases keep reading the screen. */
function nativeEligible(config: Context['config'], record: TaskRecord, now: number): boolean {
  if (config.watch.nativeState === false || record.host || (record.agent !== 'claude' && record.agent !== 'codex')) return false;
  if (record.promptDelivery !== undefined && record.promptDelivery !== 'sent') return false;
  return !(record.launchAt && inLaunchGrace(config, record, now));
}

/** The per-record loop yields to the event loop every this many records, so board ticks and key presses interleave. */
export const STATUS_CHUNK = 25;

export async function collectStatus(ctx: Context, opts: CollectOptions = {}): Promise<StatusRow[]> {
  // Nested planners inherit the MCP request contract too, without relying on facade-local wrappers.
  if (cachedRequest()) opts = { ...opts, cachedOnly: true };
  const { runner, tmux, config } = ctx;
  const collectStarted = Date.now();
  const scanned = opts.records ?? { current: listTaskRecords(config), archived: opts.archived ? listArchivedRecords(config) : [] };
  const openRemote = opts.remoteCachedOnly ? scanned.current.filter(record => record.host && !record.closed && !record.cancelled) : [];
  const sampledHosts = new Map([...new Set(openRemote.map(record => record.host!))].map(host => [host, ctx.hosts.sampledTasks(host)]));
  const sampledTasks = new Map(openRemote.map(record => {
    const sample = sampledHosts.get(record.host!)?.[record.window];
    return [record.window, sample?.identity === hostSampleIdentity(record) ? sample : undefined];
  }));
  const sampledWindows = [...sampledTasks.values()].flatMap(sample => sample?.window ? [sample.window] : []);
  const [local, remote, markers] = await Promise.all([
    ctx.localTmux.windows(), opts.remoteCachedOnly ? sampledWindows : ctx.hosts.windows(opts.cachedOnly, scanned.current),
    opts.watchPanes ? ctx.localTmux.paneMarkers() : undefined,
  ]);
  const infos = [...local, ...remote];
  const windowByName = new Map(infos.map(info => [info.plain, info]));
  const windowHosts = new Set(infos.map(info => info.host ?? ''));
  let verifiedWindows: ReturnType<typeof ctx.localTmux.windows> | undefined;
  const live = new Set(infos.filter(w => w.exitCode === undefined).map(w => w.plain));
  let queuedStarts: Set<string> | undefined;
  let startingTasks: Set<string> | undefined;
  const rows: StatusRow[] = [];
  const refBatch = statusRefBatch(runner, opts.watchPanes);
  const openReports: { record: TaskRecord; row: StatusRow }[] = [];
  const knownWindows = new Set<string>();
  // The records are copied: the loop annotates them (reportCandidate), and the caller's scan cache must stay pristine.
  const records = scanned.current.map((record) => ({ source: record, record: { ...record }, archived: false }));
  if (opts.archived) {
    // A folder in the archive counts as closed. A live window or a current state folder of the same name wins over it.
    const current = new Set(records.map((r) => r.record.window));
    for (const record of scanned.archived) if (!current.has(record.window) && !live.has(record.window)) records.push({ source: record, record: { ...record }, archived: true });
  }
  const historicalReportStats = new Map<TaskRecord, fs.BigIntStats>();
  if (opts.watchClosedRows) {
    const historical = records.filter(({record, archived}) => record.report && !live.has(record.window) && (archived || record.closed || record.cancelled));
    for (let i = 0; i < historical.length; i += 96) {
      await Promise.all(historical.slice(i, i + 96).map(async ({source, record}) => {
        try { historicalReportStats.set(source, await fs.promises.lstat(record.report, {bigint: true})); }
        catch { /* missing report */ }
      }));
    }
  }
  const tokenRecords: TaskRecord[] = [];
  const stats = { captures: 0, reused: 0, windows: 0 };
  // One read of the Claude session registry per collection (per CLAUDE_CONFIG_DIR), only when a Claude task needs it.
  const registries = new Map<string, Map<string, ClaudeLive>>();
  const registryOf = (record: TaskRecord) => { const dir = claudeRegistryDir(config, record); let r = registries.get(dir); if (!r) registries.set(dir, r = readClaudeRegistry(dir)); return r; };
  // WATCHHOST0279 (agentctl-698): remote mirrors were read one task after another inside the loop (each up to the SSH timeout), so a slow or
  // loaded host held status collection for minutes and watch skipped the stage tick after tick. They now run together, bounded by a budget;
  // a sync still running carries on in the background and the next collection reads its result.
  if (!opts.cachedOnly && !opts.remoteCachedOnly) {
    const remote = records.filter(({ record, archived }) => record.host && !archived && !record.closed && !record.cancelled).map(({ record }) => syncRemoteOnce(ctx, record));
    if (remote.length) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.allSettled(remote), new Promise(resolve => { timer = setTimeout(resolve, opts.remoteSyncBudgetMs ?? REMOTE_SYNC_BUDGET_MS); timer.unref?.(); })]);
      clearTimeout(timer);
    }
  }
  // Queue captures before classifying rows. Each lane holds at most one tmux capture (including its styled fallback).
  const lanes = Array.from({ length: 4 }, () => Promise.resolve());
  let nextLane = 0;
  const scheduleCapture = <T>(capture: () => Promise<T>): Promise<T> => {
    const lane = nextLane++ % lanes.length;
    const pending = lanes[lane]!.then(capture);
    lanes[lane] = pending.then(() => {}, () => {});
    return pending;
  };
  type SettledScreen = { text: string; settings: string; classification: ReturnType<typeof classifyScreen>; relaxed?: ReturnType<typeof classifyScreen> };
  const screenSettings = new Map<object, string>();
  const captureLocal = (record: TaskRecord) => {
    const marker = markers?.get(ctx.localTmux.resolve(record.window, local, record.windowId)?.id ?? '');
    const key = `pane:${config.stateDir}:${config.session}:${record.window}`;
    const version = marker && JSON.stringify([marker.marker, record.attemptId ?? record.started, record.deliveryStartedAt]);
    const saved = pollCacheGet<SettledScreen>(key, version);
    if (saved !== undefined) return { saved, key, version };
    const pending = scheduleCapture(() => ctx.localTmux.capture(record.window, undefined, infos, record.windowId, undefined, marker?.pane));
    // tmux's activity clock has one-second resolution. A capture from the same second cannot prove the screen has settled.
    return { pending, key, version: marker && marker.activity * 1000 + 1000 <= collectStarted ? version : undefined };
  };
  const captures = new Map(markers && records.filter(({record}) => !record.host && live.has(record.window))
    .map(({record}) => [record, captureLocal(record)] as const));
  let sinceYield = 0;
  // STATUSSCALE0341: the order of a bounded pass (live windows, then the rest from the cursor round the list); rows keep the record order.
  const partial = opts.partial;
  const previousRows = partial ? new Map(partial.previous.map(row => [row.windowName, row])) : undefined;
  let order = records.map((_, index) => index);
  if (partial) {
    const first = order.filter(index => !records[index]!.archived && live.has(records[index]!.record.window));
    const rest = order.filter(index => records[index]!.archived || !live.has(records[index]!.record.window));
    const cursor = partial.cursor;
    const start = cursor === undefined ? 0 : Math.max(0, rest.findIndex(index => records[index]!.record.window >= cursor));
    order = [...first, ...rest.slice(start), ...rest.slice(0, start)];
  }
  const firstLive = new Set(partial ? order.filter(index => !records[index]!.archived && live.has(records[index]!.record.window)) : []);
  const rank = new Map<StatusRow, number>();
  let rankedTo = 0, rankIndex = -1, readOthers = 0, carried = 0, resumeAt: string | undefined;
  const rankRows = () => { for (; rankedTo < rows.length; rankedTo++) rank.set(rows[rankedTo]!, rankIndex); };
  const observationWrites: Promise<void>[] = [];
  for (const index of order) {
    rankRows();
    rankIndex = index;
    const { source, record, archived } = records[index]!;
    // The synchronous sections of this loop are long with hundreds of archived tasks; yield so keys interleave.
    if (++sinceYield >= STATUS_CHUNK) {
      sinceYield = 0;
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (!archived) knownWindows.add(record.window);
    if (partial && !firstLive.has(index)) {
      const kept = previousRows!.get(record.window);
      if (kept && partial.signal.aborted && readOthers >= STATUS_CHUNK) {
        resumeAt ??= record.window;
        carried++;
        rows.push({ ...kept });
        continue;
      }
      readOthers++;
    }
    const remoteWatch = record.host && opts.remoteCachedOnly && !archived && !record.closed && !record.cancelled;
    const hostSample = remoteWatch ? sampledTasks.get(record.window) : undefined;
    // REMOTEGONE0341: a sample without the window says nothing about it while the absence is unconfirmed, or when it was taken before
    // the window was opened (launch_at is written right after tmux opened it).
    const unseen = hostSample && !hostSample.window && (hostSample.absentSince !== undefined || (record.launchAt !== undefined && Date.parse(record.launchAt) >= hostSample.at));
    const awaitingSample = remoteWatch && (!hostSample || !!unseen);
    let unreachable = !!record.host && !record.closed && !record.cancelled && !archived && ctx.hosts.connection(record.host).unreachable;
    // Lack of a listing for this attempt is not evidence that its window vanished.
    let alive = live.has(record.window) && !awaitingSample || unreachable || !!(awaitingSample && record.started);
    if (!alive && opts.verifyWatchLoss && !record.host && !archived && !record.closed && !record.cancelled && record.started) {
      verifiedWindows ??= ctx.localTmux.livePanes();
      const found = ctx.localTmux.resolve(record.window, await verifiedWindows, record.windowId);
      if (found && found.exitCode === undefined) {
        infos.push(found);
        windowByName.set(record.window, found);
        live.add(record.window);
        alive = true;
      }
    }
    // Re-queued records retain attempt history, but no window has been launched yet. The queue owns their display.
    if (!alive && !record.started && record.promptDelivery === 'launching' && !record.cancelled && !record.closed && !archived) {
      if (!record.launchAt && !record.repos.some(repo => fs.existsSync(repo.worktree))) continue;
      queuedStarts ??= new Set(readQueue(config).filter(e => e.status !== 'failed').map(e => e.task));
      if (queuedStarts.has(record.task)) continue;
    }
    // LAUNCHGAP0339 (release 0.27.20, live-phone LP-4): TASK.md says `launching` (STARTLOSS0334) before tmux opens the window. Until the
    // start writes launch_at, a missing window of a start whose live process still holds its reservation is a start in progress, not a
    // window that vanished: without this the row fell through to "dead", the watch said "okno zniknęło bez raportu" and the phone got it
    // ahead of the report. The starter owns the display meanwhile (as the queue does for a queued start).
    if (!alive && record.started && record.promptDelivery === 'launching' && !record.launchAt && !record.cancelled && !record.closed && !archived) {
      startingTasks ??= new Set(pendingStarts(config).map(start => start.task));
      if (startingTasks.has(record.task)) continue;
    }
    // Closed, cancelled or archived and not live: the board only counts them (unless a section is expanded), so the
    // prompt queue, the outputs and the tokens are not collected for them. Everything that decides the state stays.
    const shallow = opts.shallowClosed === true && !alive && (archived || record.closed === true || record.cancelled === true);
    const historical = opts.watchClosedRows && !alive && (archived || record.closed || record.cancelled) ? opts.watchClosedRows : undefined;
    if (opts.tokens && !shallow && !record.host) tokenRecords.push(record);
    const startedMs = Date.parse(record.started);
    let reportMtime: number | undefined;
    let reportVersion: string | undefined;
    try {
      if (record.report && historical) {
        const stat = historicalReportStats.get(source);
        reportVersion = stat ? fileVersion(stat) : 'missing';
        if (stat) reportMtime = Number(stat.mtimeNs) / 1e6;
      } else reportMtime = record.report ? fs.statSync(record.report).mtimeMs : undefined;
    } catch {
      reportMtime = undefined;
    }
    const cachedHistory = reportVersion !== undefined ? historical?.get(source) : undefined;
    if (cachedHistory && cachedHistory.version === reportVersion) {
      rows.push({ ...cachedHistory.row });
      continue;
    }
    // A leftover report from before this run does not count as "ready".
    let reportReady = false;
    let duration = '-';
    if (!Number.isNaN(startedMs)) {
      if (alive) duration = formatDuration(runner.now() - startedMs);
      else if (reportReady && reportMtime !== undefined) duration = formatDuration(reportMtime - startedMs);
    }
    let screenText = '';
    let screenRead = !alive;
    const sampled = captures.get(record);
    if (alive && !unreachable) {
      stats.windows++;
      const now = runner.now();
      const nativeKey = `${config.stateDir}:${record.window}`;
      const identity = `${record.attemptId ?? record.started}:${record.windowId ?? ''}`;
      let verdict: NativeVerdict | undefined;
      try { verdict = !sampled && !archived && nativeEligible(config, record, now) ? nativeVerdict(config, record, record.agent === 'claude' ? registryOf(record) : new Map(), now) : undefined; } catch { verdict = undefined; }
      const kept = verdict?.phase ? nativeScreens.get(nativeKey) : undefined;
      const eventAt = kept ? Date.parse(readStoredEvent(config, record)?.at ?? '') : NaN;
      if (sampled?.saved !== undefined) {
        screenText = sampled.saved.text; screenRead = true; stats.reused++;
      } else if (kept && kept.identity === identity && kept.key === verdict!.key && now - kept.at >= 0 && now - kept.at < NATIVE_SCREEN_MAX_AGE_MS && !(eventAt >= kept.at)) {
        screenText = kept.screen; screenRead = true; stats.reused++;
      } else {
        let screen;
        try {
          if (record.host && opts.remoteCachedOnly) screen = hostSample?.screen;
          else if (record.host && opts.cachedOnly) screen = ctx.hosts.cachedCapture(record.host, record.window);
          else screen = sampled?.pending ? await sampled.pending : await scheduleCapture(() => (record.host ? tmux : ctx.localTmux).capture(record.window, undefined, infos, record.windowId));
        }
        catch (error) { if (!(error instanceof HostUnreachable)) throw error; unreachable = true; screen = { code: 255, stdout: '', stderr: error.message }; }
        if (!record.host || !(opts.cachedOnly || opts.remoteCachedOnly)) stats.captures++;
        if (screen?.code === 0) { screenText = screen.stdout; screenRead = true; }
        // Keep the capture for the next polls only when the screen says what the files say.
        const agrees = verdict?.phase && screen?.code === 0 && classifyScreen(screenText, config.agents[record.agent as AgentName] ?? provider(record.agent as AgentName).defaultSettings()) === (verdict.phase === 'working' ? 'working' : 'idle');
        if (agrees) { if (nativeScreens.size > 2000) nativeScreens.delete(nativeScreens.keys().next().value!); nativeScreens.set(nativeKey, { identity, key: verdict!.key, at: now, screen: screenText }); }
        else nativeScreens.delete(nativeKey);
      }
    }
    const screenAgent = record.agent === 'unknown' ? guessAgent(screenText) : record.agent;
    const settings = config.agents[screenAgent] ?? provider(screenAgent).defaultSettings();
    let settingsKey = screenSettings.get(settings);
    if (sampled && settingsKey === undefined) {
      settingsKey = JSON.stringify(settings);
      screenSettings.set(settings, settingsKey);
    }
    const priorScreen = sampled?.saved?.settings === settingsKey ? sampled?.saved : undefined;
    let classification = priorScreen?.classification;
    const screenClass = () => classification ??= classifyScreen(screenText, settings);
    if (!record.host && !opts.cachedOnly && !cachedRequest()) await provider(screenAgent).events.poll?.(ctx, record);
    const stored = reportVersion === 'missing' ? undefined : readStoredEvent(config, record);
    const reportState: ReportState = reportVersion === 'missing' ? {ready: false, exists: false, reason: 'no report'} : inspectReport(config, { ...record, ...(stored?.outcome === 'turn-complete' ? { turnEndedAt: stored.at } : {}) }, runner.now(), !record.attemptId && (!alive || (config.reportSettleS === 0 && screenClass() === 'idle')));
    reportReady = reportState.ready;
    const completed = reportState.sentinel || reportState.structured;
    const relaxInput = completed && screenRead && settings.idleRequiresInput;
    const statusSettings = relaxInput ? { ...settings, idleRequiresInput: false } : settings;
    let relaxed = priorScreen?.relaxed;
    const statusClass = () => relaxInput ? relaxed ??= classifyScreen(screenText, statusSettings) : screenClass();
    // The candidate lives on the row, not on the record copy: one bounded discovery walk per task per collect (R3).
    let reportCandidate = record.reportCandidate;
    let candidatesCache: ReturnType<typeof findCandidates> | undefined;
    const candidates = () => (candidatesCache ??= record.host ? [] : findCandidates(ctx, record));
    if (!historical && !opts.cachedOnly && reportCandidate && reportCandidate !== record.report && !candidates().some(c => c.file === reportCandidate)) reportCandidate = undefined;
    if (reportState.exists && !reportReady && !reportCandidate) reportCandidate = record.report;
    if (reportReady && !alive && reportState.mtime !== undefined && !Number.isNaN(startedMs)) duration = formatDuration(reportState.mtime - startedMs);
    // mtimeMs has a fraction, the stored time only whole milliseconds: a pull in the same millisecond as the report still counts.
    const pulled = record.pulled && reportMtime !== undefined && Date.parse(record.pulled) >= Math.floor(reportMtime) ? record.pulled : null;
    // Cancelled wins over closed: the task was abandoned, not finished.
    const cancelled = record.cancelled === true && !alive;
    const closed = !cancelled && (archived || (record.closed === true && !alive));
    let hiddenBy: StatusRow['hiddenBy'] = cancelled ? 'cancelled' : closed ? 'closed' : record.hidden === true ? 'user' : record.hidden === undefined && config.board.autoHidePulledDead && !alive && pulled !== null ? 'auto' : null;
    const deliveryReport = reportReady && (record.promptDelivery === 'needs-attention' || (record.deliveryId && reportState.signature !== record.deliveryReportBaseline)) && (!alive || screenClass() === 'idle');
    const writeFailure = historical ? undefined : stateWriteFailure(path.join(config.stateDir, record.window, 'TASK.md'));
    const unconfirmed = record.promptDelivery === 'needs-attention' && !reportReady && !deliveryEvidence(ctx, record, screenText);
    // A startup dialog `new` stopped at (prompt_delivery: needs-input) is a question to the human, not a delivery failure.
    // REMOTE0278-LOST: a remote window that vanished (host reachable, window gone) asks nothing any more: it is dead, not needs-input.
    const startupDialog = record.promptDelivery === 'needs-input' && !reportReady && (alive || !record.host);
    const paneExit = awaitingSample ? undefined : windowByName.get(record.window)?.exitCode;
    const trackedLaunch = record.launchAt || record.launchRetried || (record.promptDelivery === 'launching' && record.windowId);
    const launchExit = !alive && !closed && !cancelled && trackedLaunch ? readLaunchExit(config, record) : undefined;
    const sessionPresent = windowHosts.has(record.host ?? '');
    const missingDuringLaunch = !alive && !awaitingSample && sessionPresent && record.launchAt && inLaunchGrace(config, record, runner.now()) && !expectedStartClosure(config, record);
    const launchDead = !alive && (launchExit !== undefined || paneExit !== undefined || missingDuringLaunch);
    if (alive && record.launchAt && !opts.cachedOnly && !unreachable && inLaunchGrace(config, record, runner.now())) await saveLaunchTail(ctx, record, screenText);
    const lossHint = record.host || launchDead || legacyLaunch(record) ? undefined : await tmuxLoss(ctx, record, alive, reportReady || cancelled || closed || archived || !!record.supersededBy, sessionPresent, opts.verifyWatchLoss || opts.cachedOnly);
    if (lossHint && hiddenBy === 'auto') hiddenBy = null;
    let state: TaskState = unreachable ? 'host-unreachable' : cancelled ? 'cancelled' : closed ? 'closed' : record.supersededBy ? 'superseded' : launchDead ? (reportReady ? 'report-ready' : 'dead') : lossHint ? (lossHint.startsWith(WINDOW_GONE) ? 'dead' : 'needs-attention') : writeFailure ? 'needs-attention' : deliveryReport ? 'report-ready' : startupDialog ? 'needs-input' : unconfirmed ? 'needs-attention' : taskState({ alive, screen: screenText, settings: statusSettings, screenState: alive ? statusClass() : undefined, reportReady: reportReady && (!alive || screenRead), event: stored?.outcome });
    const quota = alive && !unreachable && !reportReady && !cancelled && !closed ? ((screenClass() === 'limited' ? quotaError(screenText) : undefined) ?? (stored?.outcome === 'limited' ? stored.text : undefined) ?? (!record.host && !opts.cachedOnly && !cachedRequest() ? transcriptQuotaError(ctx, record)?.text : undefined)) : undefined;
    if (alive && completed && screenRead && statusClass() === 'idle' && !unreachable && !writeFailure && !record.supersededBy) state = 'report-ready';
    if (state === 'report-ready' && hiddenBy === 'auto') hiddenBy = null;
    if (quota && !['working', 'background', 'report-ready', 'closed', 'cancelled', 'superseded'].includes(state)) state = 'limited';
    // Passive wire failures fill an idle screen; legacy hook recovery keeps its existing precedence.
    if (state === 'waiting' && stored?.outcome === 'overloaded' && record.agent !== 'unknown' && provider(record.agent).events.payloadFrom === 'wire') state = 'overloaded';
    const observationKey = `${config.stateDir}:${record.window}`;
    if (idleObservations.size > 2000) idleObservations.delete(idleObservations.keys().next().value!);
    const identity = `${record.attemptId ?? record.started}:${record.deliveryStartedAt ?? ''}:${record.windowId ?? ''}`;
    const observationFile = path.join(config.stateDir, record.window, 'idle-observation.json');
    let release: (() => void) | undefined;
    try { if (!opts.cachedOnly && !runner.dryRun && alive && !archived) release = tryFileLock(`${observationFile}.lock`); } catch { /* read-only state: retain process-local observations */ }
    let prev = idleObservations.get(observationKey);
    let storedObservation: string | undefined;
    if (!historical) try {
      const key = `idle:${observationFile}`;
      const version = fileVersion(fs.statSync(observationFile, { bigint: true }));
      const cached = pollCacheGet<{ text: string; value: typeof prev }>(key, version);
      if (cached) {
        storedObservation = cached.text;
        if (cached.value) prev = { ...cached.value };
      } else {
        storedObservation = fs.readFileSync(observationFile, 'utf8');
        const value = JSON.parse(storedObservation);
        if (typeof value.attempt === 'string' && typeof value.idle === 'number' && typeof value.working === 'boolean' && typeof value.observedWork === 'boolean') {
          prev = { ...value };
          pollCacheSet(key, version, { text: storedObservation, value });
        }
      }
    } catch { /* first observation */ }
    const observation = prev?.attempt === identity ? prev : { working: true, idle: 0, attempt: identity, observedWork: false };
    if (!screenRead && state === 'waiting') state = 'working';
    if (state === 'working' || state === 'background') { observation.working = true; observation.idle = 0; observation.observedWork = true; observation.workStopAt = stored?.at ?? record.turnEndedAt; }
    else if (state === 'waiting' && observation.working) {
      observation.idle++;
      const stopAt = stored?.outcome === 'turn-complete' ? stored.at : !observation.observedWork ? record.turnEndedAt : undefined;
      const stop = !!stopAt && stopAt !== observation.workStopAt && Date.parse(stopAt) >= Date.parse(record.deliveryStartedAt ?? record.attemptStarted ?? record.started);
      if (!stop && observation.idle < config.watch.idleConfirmTicks) state = 'working';
      else observation.working = false;
    } else { observation.working = false; observation.idle = 0; }
    if (!historical && !opts.cachedOnly && !reportState.exists && (state === 'waiting' || !alive)) reportCandidate = candidates()[0]?.file;
    if (!historical) idleObservations.set(observationKey, observation);
    // STATUS0275-FSYNC: an unchanged observation is not written (and fsynced) again on every collection of every live window.
    // STATUSSCALE0341: the write (and its fsync) runs on the threadpool, in parallel with the other windows; the lock is held until it ends.
    if (release) {
      const unlock = release, text = JSON.stringify(observation);
      if (text === storedObservation) unlock();
      else observationWrites.push(atomicWriteFileAsync(observationFile, text).catch(() => { /* observation persistence is best effort */ }).finally(unlock));
    }
    // SPEED0277-GUARD: a task outside providers_config.<p>.allowed_speeds (codex: [standard]) needs attention and holds that provider's starts on its host.
    const allowedSpeed = alive && !unreachable && !historical && screenRead ? allowedSpeeds(config, record.agent) : undefined;
    const speed = allowedSpeed ? (opts.cachedOnly ? (record.agent === 'codex' ? speedFromScreen(screenText) : undefined) : observeSpeed(config, record, screenText, runner.now())) : undefined;
    const offSpeed = speed !== undefined && allowedSpeed !== undefined && !allowedSpeed.includes(speed);
    if (offSpeed && !['closed', 'cancelled', 'superseded', 'dead', 'report-ready', 'host-unreachable'].includes(state)) state = 'needs-attention';
    if (speed && allowedSpeed && !opts.cachedOnly && !runner.dryRun && !archived) {
      try { recordSpeedReading(config, record.host, record.task, speed, allowedSpeed, runner.now()); } catch { /* the launch guard reads the hold file; a failed write leaves the last state */ }
      if (speed !== record.speed) await setHeaderFields(runner, taskFile(config, record.window), { speed }).catch(() => false);
    }
    if (sampled) {
      const settled = state === 'report-ready' || (state === 'waiting' && (!record.promptDelivery || record.promptDelivery === 'sent'));
      if (!settled || !screenRead) pollCacheSet(sampled.key, undefined, undefined);
      else if ((!priorScreen || relaxed !== priorScreen.relaxed) && screenText.length <= 32_768) {
        pollCacheSet(sampled.key, sampled.version, { text: screenText, settings: settingsKey!, classification: screenClass(), relaxed });
      }
    }
    // Still being written (no report-end yet, or not settled): readOutputs says `outputs_pending` and judges nothing.
    const hasOutputs = !shallow && reportReady;
    const final = !!(record.closed || record.cancelled || archived || pulled);
    const batchRefs = hasOutputs && !final && !record.host && !runner.dryRun;
    const outputData = hasOutputs && !batchRefs ? await readOutputs(ctx, record, {
      final, cachedOnly: opts.cachedOnly || !!record.host && opts.remoteCachedOnly, reuseRemote: true,
    }) : undefined;
    let verdict: OutputVerdict | undefined;
    if (!shallow && reportReady) {
      try { verdict = readReportFacts(config, record).verdict; } catch { /* absent */ }
    }
    let progress: Progress | null = null;
    if (record.repos.length && opts.progress !== false) {
      const file = path.join(config.stateDir, record.window, 'progress.json');
      if (opts.cachedOnly) { try { progress = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* watch has not sampled yet */ } }
      else {
        progress = unreachable ? null : await taskProgress(record.host ? ctx.hosts.forHost(record.host) : runner, record.repos);
        if (!runner.dryRun && !archived) await runner.writeFile(file, JSON.stringify(progress)).catch(() => undefined);
      }
    }
    rows.push({
      ...(hasOutputs ? { verdict } : {}),
      ...(outputData ? { ...outputData, decisionsCount: outputData.outputs?.decisions.length ?? 0, actionsCount: outputData.outputs?.actions.length ?? 0 } : {}),
      task: record.task,
      ...(record.host ? { host: record.host } : {}),
      promptQueue: shallow ? [] : promptQueueView(ctx, record.window, record),
      promptDelivery: record.promptDelivery,
      ...(record.deliveryResult ? { deliveryResult: record.deliveryResult } : {}),
      attempt: record.attempt,
      attemptId: record.attemptId,
      summaryDelivered: record.summaryDelivered ?? null,
      agent: record.agent,
      model: record.model,
      effort: record.effort,
      requested: `${record.requested.agent} ${formatModelEffort(record.requested)}`,
      ...(record.observed ? { observed: record.observed } : {}),
      ...(speed ?? record.speed ? { speed: speed ?? record.speed } : {}),
      ...(record.observedWarning ? { observedWarning: record.observedWarning } : {}),
      effective: `${record.agent} ${record.model}/${record.effort}`,
      switchedBy: record.switchedBy ?? null,
      state,
      ...(launchExit ? {launchExit} : {}),
      ...(lossHint ? { tmuxLost: true } : {}),
      ...(reportCandidate && !reportReady ? { reportCandidate } : {}),
      ...screenMetadata(screenText),
      window: alive ? 'alive' : 'gone',
      windowName: record.window,
      windowId: alive && !awaitingSample ? (tmux.resolve(record.window, infos, record.windowId)?.id || null) : null,
      started: record.started ? record.started.replace('T', ' ').slice(0, 16) : '-',
      startedLocal: formatLocalTime(record.started),
      duration,
      report: reportReady ? 'yes' : 'missing',
      reportPath: record.report,
      reportSignature: reportState.signature,
      ...(reportState.mtime !== undefined ? { reportMtime: reportState.mtime } : {}),
      ...(record.reportSource ? { reportSource: record.reportSource } : {}),
      ...(record.reportConfirmed ? { reportConfirmed: record.reportConfirmed } : {}),
      pulled,
      ...slotFacts(config, { state, report: reportReady ? 'yes' : 'missing', pulled, reportMtime: reportState.mtime, window: alive ? 'alive' : 'gone', closed, cancelled }, runner.now()),
      lastLine: lastContentLine(screenText, settings.footerPatterns),
      progress,
      collide: [],
      hint: [offSpeed ? speedHint(speed!, allowedSpeed!) : null, unreachable ? `${ctx.hosts.connection(record.host!).detail}; retry at ${new Date(ctx.hosts.connection(record.host!).retryAt).toISOString()}` : null, record.host ? remoteAttachHint(config, record) : null, remoteWatch && !unreachable ? hostSampleNote(record.host!, hostSample?.at, runner.now(), hostSample?.absentSince) : null, lossHint,
        !alive && !historical && (record.agent === 'claude' || record.agent === 'glm') ? sessionEndHint(config, record) : null,
        launchExit ? launchExitText(launchExit) : paneExit !== undefined ? `kod wyjścia ${paneExit ?? 'n/d'}; watch zachowa ekran wyjścia` : null,
        reportCandidate && reportCandidate !== record.report && !reportState.exists ? `Raport poza ścieżką kanoniczną; użyj report_from ze ścieżką ${reportCandidate}` : null, writeFailure ? `State write failed: ${writeFailure.reason}; old TASK.md preserved` : startupDialog ? record.promptError : unconfirmed ? record.promptError : record.promptDelivery === 'confirming' || record.promptDelivery === 'sending' ? (deliveryNote(record) ?? 'dostarczenie niepotwierdzone – sprawdzam; watch confirms within delivery_confirm_s') : record.promptDelivery === 'pending' ? 'original prompt pending; watch sends it once after folder trust and empty ready input' : stateHint(record.task, state, record.pin === true, record.supersededBy), !record.reportConfirmed && record.reportSource && path.normalize(record.reportSource) !== path.normalize(record.report) ? `raport pochodzi z kopii ${record.reportSource} – sprawdź` : null, record.reviewFreshness].filter(Boolean).join('; ') || null,
      // Codex: the session log names a pending request_user_input question exactly (the text of the expanded view),
      // for a collapsed one and for a waiting one alike; the screen reader covers every other dialog.
      question: (record.agent === 'codex' && (state === 'needs-input' || (settings.asyncQuestionPattern && new RegExp(settings.asyncQuestionPattern, PATTERN_FLAGS).test(screenText))) ? sessionQuestion(config, record) : undefined) ?? (state === 'needs-input' ? ((startupDialog ? record.promptError : undefined) ?? extractQuestion(screenText) ?? (stored?.outcome === 'needs-input' && stored.text !== '' ? stored.text : null)) : null),
      ...((state === 'needs-input' || state === 'needs-trust') && alive ? { menuOptions: menuOptionLines(screenText) } : {}),
      pin: record.pin === true,
      integration: record.integration === true,
      ...(record.placementReason ? { placementReason: record.placementReason } : {}),
      ...(quota ? {usage_hint: quota, usage_reset_at: quotaReset(quota, runner.now()) ? new Date(quotaReset(quota, runner.now())!).toISOString() : null, limitEvidence: {text: quota, reset: quotaReset(quota, runner.now())}} : {}),
      finished: (!alive && !lossHint) || state === 'superseded',
      hidden: hiddenBy !== null,
      hiddenBy,
      closed,
      closedAt: closed ? (record.closedAt ?? null) : null,
      archived,
      cancelled,
      cancelledAt: cancelled ? (record.cancelledAt ?? null) : null,
      cancelReason: cancelled ? (record.cancelReason ?? null) : null,
      cohort: record.cohort ?? null,
      ...(record.owner || ctx.config.quotas ? {owner: record.owner ?? 'default'} : {}),
      supersededBy: record.supersededBy ?? null,
      continues: record.continues ?? null,
      reviewOf: record.reviewOf ?? null,
    });
    if (batchRefs) openReports.push({ record, row: rows.at(-1)! });
    if (historical && reportVersion !== undefined && (reportMtime === undefined || runner.now() - reportMtime >= config.reportSettleS * 1000)) {
      historical.set(source, {version: reportVersion, row: rows.at(-1)!});
    }
  }
  rankRows();
  if (partial) rows.sort((a, b) => rank.get(a)! - rank.get(b)!);
  const openOutputs = Promise.all(openReports.map(async ({ record, row }) => {
    const data = await readOutputs(ctx, record, { checkRef: refBatch.check });
    Object.assign(row, data, { decisionsCount: data.outputs?.decisions.length ?? 0, actionsCount: data.outputs?.actions.length ?? 0 });
  }));
  await Promise.all([openOutputs, refBatch.run(), ...observationWrites]);
  // Windows of the session that agentctl has no state file for: never skipped silently.
  for (const window of opts.orphans === false ? [] : [...live].sort()) {
    if (window === WATCH_WINDOW || window === BOARD_WINDOW || window === MANAGER_WINDOW || knownWindows.has(window)) continue;
    const screen = await tmux.capture(window, undefined, infos);
    const screenText = screen.code === 0 ? screen.stdout : '';
    const info = tmux.resolve(window, infos);
    const command = await ctx.runner.exec('tmux', ['display-message', '-p', '-t', info?.id || tmux.target(window), '#{pane_current_command}'], { readOnly: true });
    let providerCommand = matchesProviderCommand(command.stdout.trim(), 'pane');
    if (info?.role !== 'task' && !providerCommand && isProviderLauncher(command.stdout.trim())) {
      // tmux names a Node launcher rather than the provider: inspect only this pane's process.
      const pid = await ctx.runner.exec('tmux', ['display-message', '-p', '-t', info?.id || tmux.target(window), '#{pane_pid}'], { readOnly: true });
      if (/^\d+$/.test(pid.stdout.trim())) {
        const process = await ctx.runner.exec('ps', ['-p', pid.stdout.trim(), '-o', 'args='], { readOnly: true });
        providerCommand = process.code === 0 && matchesProviderCommand(process.stdout.trim(), 'args');
      }
    }
    if (info?.role !== 'task' && !providerCommand) continue;
    const agent = guessAgent(screenText);
    const task = window.toUpperCase();
    rows.push({
      task,
      agent: 'unknown',
      model: 'unknown',
      effort: 'unknown',
      requested: '-',
      effective: 'unknown',
      switchedBy: null,
      state: 'orphan',
      window: 'alive',
      windowName: window,
      windowId: tmux.resolve(window, infos)?.id || null,
      started: '-',
      startedLocal: '-',
      duration: '-',
      report: 'missing',
      reportPath: '',
      pulled: null,
      lastLine: lastContentLine(screenText, (config.agents[agent] ?? provider(agent).defaultSettings()).footerPatterns),
      progress: null,
      collide: [],
      hint: orphanHint(ctx, window),
      question: null,
      pin: false,
      finished: false,
      hidden: false,
      hiddenBy: null,
      closed: false,
      closedAt: null,
      archived: false,
      cancelled: false,
      cancelledAt: null,
      cancelReason: null,
      cohort: null,
      supersededBy: null,
      continues: null,
    });
  }
  if (opts.tokens) {
    const tokens = taskTokenMap(config, runner.now(), tokenRecords, opts.reader ?? openReader(config));
    for (const row of rows) row.tokens = tokens.get(row.task) ?? null;
  }
  attachCollisions(rows, config.collisions.ignore, config.collisions.enabled);
  lastStats = { at: runner.now(), pollMs: Date.now() - collectStarted, windows: stats.windows, captures: stats.captures, reused: stats.reused, registry: [...registries.values()].reduce((n, r) => n + r.size, 0),
    ...(partial ? { carried, ...(resumeAt !== undefined ? { cursor: resumeAt } : {}) } : {}) };
  return rows;
}

/** `status`: collect the rows and, when `mirror_dir` is configured, copy new reports and status.json there. */
export async function reportStatus(ctx: Context, opts: { archived?: boolean } = {}): Promise<{ rows: StatusRow[]; mirror: MirrorResult | undefined }> {
  const rows = await collectStatus(ctx, { archived: Boolean(opts.archived), tokens: true, cachedOnly: true, shallowClosed: true });
  return { rows, mirror: await syncMirror(ctx, rows.filter((r) => !r.archived)) };
}

/** Compact Markdown table of all tasks, to paste at the start of a planning chat. */
export function statusMarkdown(rows: StatusRow[]): string {
  const cell = (s: string): string => s.replace(/\|/g, '\\|');
  const pulled = (r: StatusRow): string => (r.report === 'missing' ? '-' : r.pulled ? `yes (${formatLocalTime(r.pulled)})` : 'no');
  const cohort = rows.some((r) => r.cohort !== null);
  const owner = rows.some(r => r.owner);
  const tokens = rows.some((r) => Boolean(r.tokens));
  const lines = [
    `| task | ${owner ? 'owner | ' : ''}${cohort ? 'cohort | ' : ''}agent/model/effort | state | time | ${tokens ? 'tokens | ' : ''}progress | report | pulled? |`,
    `|---|${owner ? '---|' : ''}${cohort ? '---|' : ''}---|---|---|${tokens ? '---|' : ''}---|---|---|`,
    ...rows.map((r) => `| ${cell(r.task)} | ${owner ? `${cell(r.owner ?? '-')} | ` : ''}${cohort ? `${cell(r.cohort ?? '-')} | ` : ''}${cell(`${r.agent}/${r.model}/${r.effort}`)} | ${slotStateLabel(r)} | ${r.duration} | ${tokens ? `${r.tokens ? formatTokens(r.tokens.fresh) : 'n/d'} | ` : ''}${r.progress?.text ?? '-'} | ${r.report}${r.reportSource ? ` (z ${cell(shortPath(r.reportSource))})` : ''} | ${pulled(r)} |`),
  ];
  return `${lines.join('\n')}\n`;
}

/** What to do about a task in this state, if anything. */
export function stateHint(task: string, state: TaskState, pinned: boolean, supersededBy?: string): string | null {
  if (state === 'limited') return pinned ? `${task} hit its usage limit and is pinned (pin: true): wait for the reset` : `usage limit reached: agentctl move ${task}`;
  if (state === 'superseded') return `moved to ${supersededBy ?? 'another task'}; close this window when you are done: agentctl close ${task}`;
  return null;
}

/** Command that restores the state file of an orphan window. */
export function orphanHint(ctx: Context, window: string): string {
  const task = window.toUpperCase();
  const report = `${ctx.config.cache}/${window}/${task}.md`;
  return `no state file in ${ctx.config.stateDir}/${window}: agentctl adopt ${task} --report ${shellQuote(report)}`;
}

function slotFacts(config: Context['config'], row: Parameters<typeof reportSlotRelease>[1], now: number): Pick<StatusRow, 'slotReleased' | 'slotReleaseAt'> {
  const released = reportSlotRelease(config, row, now);
  if (released) return { slotReleased: released };
  const at = reportSlotReleaseAt(config, row, now);
  return at !== undefined ? { slotReleaseAt: at } : {};
}
