import { waitingPerfReservation } from './queue.ts';
import { exclusivePerf } from './perf-spec.ts';
import { hostAvailability } from './host-availability.ts';
import { readHostsCache } from './hosts.ts';
import { chatQuotaWait } from './chat-quotas.ts';
import { checkHostLimit } from './host-limits.ts';
import { installRemoteHooks } from './host-task.ts';
import { protectScript, writeLaunchScript } from './launch-script.ts';
import { launchExitText, legacyLaunch, storeLaunchExit, trackLaunch } from './start-failure.ts';
import { validateLaunch, launchEnvironment } from './safety.ts';
import { assertCheckoutNotBorrowed, readonlyReviewEnvironment } from './readonly-review.ts';
import { provider, isActive, providerCommand } from './providers/registry.ts';
import { withStartLock, reserveStarts, releaseStarts } from './start-lock.ts';
import { queuePrompt, deliverPendingPrompt } from './prompt-delivery.ts';
import { waitForReady } from './ready.ts';
import { withCommandStage } from './command-stage.ts';
import { attemptFields } from './report-state.ts';
import fs from 'node:fs';
import { buildAgentArgv, buildResumeArgv, promptWithHeader, reportInstructions } from './agents.ts';
import { checkWindowLimit } from './checks.ts';
import type { LiveWindow } from './checks.ts';
import type { AgentName } from './config.ts';
import type { Context } from './context.ts';
import { planEventWiring } from './events.ts';
import type { SelfArgv } from './events.ts';
import { liveWindows } from './plan.ts';
import { matchKnownTask } from './resolve.ts';
import { collectStatus } from './status.ts';
import type { StatusRow } from './status.ts';
import { readTaskPrompt, readTaskRecord, setHeaderFields, snapshotRecords, taskDir, taskFile } from './taskstore.ts';
import type { TaskRecord } from './taskstore.ts';
import { readTaskSessions } from './usage.ts';
import { NO_SAVED_SESSION, deadSessionNote, markDeadSession, savedSessionPresence } from './session-check.ts';
import { assertAgentSpawnAllowed, openAgentWindow } from './window-guard.ts';
import { AgentctlError, plural } from './util.ts';
import { banReplacement } from './matrix.ts';
import { speedLaunchArgs } from './speed.ts';
import { agyLaunchArgs } from './providers/agy.ts';
import { promptExtras } from './prompt-extras.ts';

/*
 * `agentctl resume`: after a restart of the Mac (or a killed tmux server) the tasks that were at work have a worktree and no window.
 * Resuming makes the window again and starts the agent in "resume" mode - the conversation, not the prompt - with the model, effort, flags,
 * event hooks and usage tap the task was started with. A task whose report is ready is left alone unless `--all` says otherwise.
 */

export interface ResumeCandidate {
  perf?: boolean;
  owner?: string;
  host?: string;
  task: string;
  window: string;
  agent: AgentName;
  model: string;
  effort: string;
  worktree: string;
  /** A session of the task that the hooks or the usage tap recorded; absent: `--continue` / `--last` find the latest one in the worktree. */
  sessionId?: string;
  originalPrompt?: boolean;
  explicitOnly?: boolean;
  hasReport: boolean;
  /** The recorded model is banned: the order it had ("model/effort") and the glob; `model`/`effort` already name the replacement. */
  banned?: { from: string; glob: string };
  /** The recorded model is banned and the matrix has no allowed replacement: the task is not resumed. */
  bannedError?: string;
  /** CODEXSESSION0328: the recorded session no longer exists: a fresh start in the same worktree with the original task and a recovery note. */
  deadSession?: string;
}

/** Active tasks with a worktree and no window. Without `all`, the ones whose report is ready are left out. */
export async function findResumable(ctx: Context, opts: { all?: boolean; rows?: StatusRow[]; records?: ReadonlyMap<string, TaskRecord>; automaticOnly?: boolean; confirmRemote?: boolean } = {}): Promise<ResumeCandidate[]> {
  const collected = opts.rows ?? await collectStatus(ctx, { progress: false, archived: false, records: await snapshotRecords(ctx.config, true) });
  const rows = opts.confirmRemote ? await confirmRemoteAbsence(ctx, collected) : collected;
  const out: ResumeCandidate[] = [];
  // REMOTE0278-RESUME: one SSH call per host checks every remote worktree (0.27.7 ran one `test -d` per task, one after another,
  // and MCP resume ran out of its response budget with a few remote tasks); hosts are asked in parallel.
  const remoteDirs = new Map<string, Set<string>>();
  if (!opts.rows) {
    const wanted = new Map<string, string[]>();
    for (const row of rows) {
      if (row.window !== 'gone' || row.closed || row.cancelled) continue;
      const record = opts.records ? opts.records.get(row.windowName) : readTaskRecord(ctx.config, row.windowName);
      const worktree = record?.remoteCwd ?? record?.repos[0]?.worktree;
      if (record?.host && worktree && !ctx.hosts.connection(record.host).unreachable) wanted.set(record.host, [...(wanted.get(record.host) ?? []), worktree]);
    }
    await Promise.all([...wanted].map(async ([host, dirs]) => {
      const r = await ctx.hosts.forHost(host).exec('sh', ['-c', 'for d; do [ -d "$d" ] && printf "%s\\n" "$d"; done; exit 0', 'agentctl-resume', ...dirs], { readOnly: true }).catch(() => undefined);
      remoteDirs.set(host, new Set(r?.code === 0 ? r.stdout.split('\n').filter(Boolean) : []));
    }));
  }
  for (const row of rows) {
    if (row.window !== 'gone' || row.closed || row.cancelled || row.archived || row.hidden || row.supersededBy) continue;
    if (row.state === 'superseded' || row.state === 'orphan') continue;
    const record = opts.records ? opts.records.get(row.windowName) : readTaskRecord(ctx.config, row.windowName);
    if (!record || record.agent === 'unknown' || opts.automaticOnly && legacyLaunch(record)) continue;
    const worktree = record.remoteCwd ?? record.repos[0]?.worktree;
    if (!worktree) continue;
    if (record.host) {
      if (!record.remoteDir || !record.remoteReport || ctx.hosts.connection(record.host).unreachable) continue;
      if (!opts.rows && !remoteDirs.get(record.host)?.has(worktree)) continue;
    } else if (!record.repos.every(repo => fs.existsSync(repo.worktree))) continue;
    const hasReport = row.report === 'yes';
    if (hasReport && !opts.all) continue;
    const sessions = readTaskSessions(ctx.config, record.window);
    const recorded = (sessions[record.agent] ?? []).at(-1)?.id;
    // CODEXSESSION0328: a session the agent no longer has (gone after a reboot, or refused before) is never resumed again.
    const deadSession = recorded && await savedSessionPresence(ctx.config, record, recorded) === 'missing' ? recorded : undefined;
    const sessionId = deadSession ? undefined : recorded;
    const originalPrompt = Boolean(deadSession) || !sessionId && !row.tmuxLost && (Boolean(row.launchExit) || record.promptDelivery === 'launching' || Boolean(record.launchAt && record.pendingPrompt && record.promptKind !== 'followup'));
    // A task started on a model banned since (gpt-6.2-* under 0.27.5) resumes on the matrix cell of its class.
    const ban = banReplacement(ctx.config, record.agent, record.model, record.modelClass);
    const order = ban && !('error' in ban) ? { model: ban.model, effort: ban.effort, banned: { from: `${record.model}/${record.effort}`, glob: ban.glob } } : { model: record.model, effort: record.effort };
    out.push({ ...(exclusivePerf(record.perf) ? { perf: true } : {}), owner: record.owner, host: record.host, task: row.task, window: record.window, agent: record.agent, ...order, worktree, ...(sessionId ? { sessionId } : {}), ...(originalPrompt ? {originalPrompt} : {}), ...(legacyLaunch(record) ? {explicitOnly: true} : {}), ...(ban && 'error' in ban ? { bannedError: ban.error } : {}), ...(deadSession ? { deadSession } : {}), hasReport });
  }
  return out;
}

/**
 * VANISH0331: a remote row can still read "working" from the last host sample after its window ended. An explicit resume asks each such
 * host once, live: when the tmux server itself answers and the window is not in its list, the row is gone and resumable at once. A host
 * that does not answer leaves the row as it was (unknown is never "vanished").
 */
async function confirmRemoteAbsence(ctx: Context, rows: StatusRow[]): Promise<StatusRow[]> {
  const open = rows.filter(row => row.host && row.window === 'alive' && !row.closed && !row.cancelled && !row.archived && row.state !== 'host-unreachable');
  if (!open.length) return rows;
  const listings = new Map(await Promise.all([...new Set(open.map(row => row.host!))].map(async host => [host, await ctx.hosts.liveWindows(host)] as const)));
  return rows.map(row => {
    const listing = row.host && open.includes(row) ? listings.get(row.host) : undefined;
    // AMBIGUOUS0333: a window of that name the server listed but could not attribute (two of one name) is not proof of absence.
    if (!listing?.answered || listing.windows.some(info => info.plain === row.windowName) || listing.names.has(row.windowName)) return row;
    return { ...row, window: 'gone', windowId: null, finished: true, state: row.report === 'yes' ? 'report-ready' : 'dead' };
  });
}

export interface ResumePlan {
  items: ResumeCandidate[];
  skipped: { task: string; reason: string }[];
  summary: string[];
}

/** Which tasks would be resumed: those typed (each must be resumable), or all candidates; limits are respected. */
export async function planResume(ctx: Context, typed: string[], opts: { all?: boolean; record?: TaskRecord } = {}): Promise<ResumePlan> {
  const { config } = ctx;
  const rows = opts.record ? await collectStatus(ctx, {progress: false, records: {current: [opts.record], archived: []}, orphans: false}) : undefined;
  const candidates = await findResumable(ctx, { all: opts.all || typed.length > 0, rows, confirmRemote: !opts.record });
  let chosen = candidates.filter(candidate => !candidate.explicitOnly);
  if (typed.length > 0) {
    const targets = candidates.map((c) => ({ task: c.task, window: c.window, alive: false }));
    chosen = typed.map((input) => {
      const m = matchKnownTask(config, input, targets);
      if (m.kind === 'one') return candidates.find((c) => c.window === m.target.window) as ResumeCandidate;
      if (m.kind === 'many') throw new AgentctlError(`"${input}" fits more than one task: ${m.matches.map((x) => x.task).join(', ')}`, 'Use the full task ID.');
      throw new AgentctlError(`${input} cannot be resumed`, candidates.length > 0 ? `Resumable: ${candidates.map((c) => c.task).join(', ')}.` : 'No active task has a worktree and no window. "agentctl status" shows the tasks.');
    });
  }
  const skipped: ResumePlan['skipped'] = [];
  const items: ResumeCandidate[] = [];
  const occupied: LiveWindow[] = await liveWindows(ctx);
  for (const c of chosen) {
    if (!isActive(config, c.agent)) { skipped.push({ task: c.task, reason: `provider ${c.agent} is not enabled` }); continue; }
    if (c.bannedError) { skipped.push({ task: c.task, reason: c.bannedError }); continue; }
    if (occupied.some(w => w.window === c.window)) { skipped.push({ task: c.task, reason: 'task is already starting or running' }); continue; }
    const name = c.host ?? 'local';
    const available = hostAvailability(config, name, readHostsCache()?.hosts.find(h => h.name === name), ctx.runner.now());
    const perf = c.host && !c.perf ? waitingPerfReservation(config, c.host, ctx.runner.now()) : undefined;
    const problem = available ?? (perf ? `host ${name} limit reached: exclusive perf reservation (${perf})` : undefined) ?? checkHostLimit(config, c, occupied) ?? checkWindowLimit(c.agent, config.limits[c.agent], occupied, config.session) ?? chatQuotaWait(config, c, occupied);
    if (problem) {
      skipped.push({ task: c.task, reason: problem });
      continue;
    }
    occupied.push({ window: c.window, agent: c.agent, host: c.host, owner: c.owner, perf: c.perf });
    items.push(c);
  }
  const summary = [
    items.length === 0 ? 'Nothing to resume.' : `Resume ${items.length} task${items.length === 1 ? '' : 's'}:`,
    ...items.map((c) => `  ${c.task}  ${c.agent}/${c.model}/${c.effort}  ${c.deadSession ? `fresh start, original prompt (session ${c.deadSession.slice(0, 8)} is gone)` : c.sessionId ? `session ${c.sessionId.slice(0, 8)}` : c.originalPrompt ? 'original prompt' : provider(c.agent).resumeLabel()}  in ${c.worktree}${c.hasReport ? '  (has a report)' : ''}${c.banned ? `\n    rewritten: ${c.agent} ${c.banned.from} → ${c.model}/${c.effort} (banned)` : ''}`),
    ...skipped.map((s) => `  skipped ${s.task}: ${s.reason}`),
  ];
  return { items, skipped, summary };
}

export interface ResumeResult {
  task: string;
  command: string;
  /**
   * TMUXLOSS0328: what really happened. `running`: the agent is up and has its prompt; `pending`: the window and agent were started, the
   * agent is not confirmed yet (slow start) and watch delivers the prompt; `exited`: the window ended right after the start; `failed`: not
   * started. Only `running` and `pending` are resumed.
   */
  outcome: 'running' | 'pending' | 'exited' | 'failed';
  detail?: string;
}

export const resumedOk = (r: ResumeResult): boolean => r.outcome === 'running' || r.outcome === 'pending';

/** TMUXLOSS0328: one truthful line per outcome, instead of "Resumed: …" for tasks whose window ended or never started. */
export function resumeOutcomeText(results: ResumeResult[], skipped: { task: string; reason: string }[] = []): string[] {
  const of = (outcome: ResumeResult['outcome']) => results.filter(r => r.outcome === outcome);
  return [
    of('running').length ? `Resumed: ${of('running').map(r => r.task).join(', ')}` : undefined,
    of('pending').length ? `Started, agent not confirmed yet (watch delivers the prompt): ${of('pending').map(r => r.task).join(', ')}` : undefined,
    ...of('exited').map(r => `NOT resumed ${r.task}: the window ended right after the start${r.detail ? ` – ${r.detail}` : ''}`),
    ...of('failed').map(r => `NOT resumed ${r.task}: ${r.detail ?? 'start failed'}`),
    ...skipped.map(s => `skipped ${s.task}: ${s.reason}`),
  ].filter((line): line is string => line !== undefined);
}
interface ResumeOptions { self?: SelfArgv | undefined; launchRetry?: boolean; signal?: AbortSignal }

/** Reopen saved sessions or send the original task when a dead launch left no session. */
export async function resumeTasks(ctx: Context, plan: ResumePlan, opts: ResumeOptions = {}): Promise<ResumeResult[]> {
  if (ctx.runner.dryRun) return startResumed(ctx, plan, opts);
  const results: ResumeResult[] = [];
  let firstError: unknown;
  for (const item of plan.items) {
    let ids: string[] = [];
    try {
      // PROTECT0334: admission (waiting for start.lock, listing windows) and the launch have one 30 s command budget each. With one budget
      // for both, a start lock held by busy queue starts used it up and every command of the launch failed before it ran
      // ("Cannot protect event script", MERGE-TRAIN-NC-3, 15.12).
      ids = await withCommandStage(30_000, opts.signal, () => withStartLock(ctx, async () => {
        const record = readTaskRecord(ctx.config, item.window);
        if (!record || record.closed || record.cancelled || record.supersededBy || record.agent !== item.agent) return [];
        const occupied = await liveWindows(ctx);
        if (occupied.some(w => w.window === item.window) || checkHostLimit(ctx.config, item, occupied)
          || checkWindowLimit(item.agent, ctx.config.limits[item.agent], occupied, ctx.config.session)
          || chatQuotaWait(ctx.config, item, occupied)) return [];
        return reserveStarts(ctx, [item]);
      }));
      // Already started by another resume (or no slot by now): that start reports it.
      if (ids.length) results.push(...await withCommandStage(30_000, opts.signal, () => startResumed(ctx, {...plan, items: [item]}, opts)));
    } catch (error) {
      // TMUXLOSS0328: one failed task is reported as such; the others are still resumed.
      firstError ??= error;
      const hint = error instanceof AgentctlError && error.hint ? ` (${error.hint})` : '';
      results.push({ task: item.task, command: '', outcome: 'failed', detail: `${error instanceof Error ? error.message : String(error)}${hint}` });
    } finally { await releaseStarts(ctx, ids); }
  }
  // Nothing was started at all: the error itself is the answer (exit code, MCP error, launch-health journal).
  if (firstError !== undefined && results.every(result => result.outcome === 'failed')) throw firstError;
  return results;
}
async function startResumed(ctx: Context, plan: ResumePlan, opts: ResumeOptions): Promise<ResumeResult[]> {
  const { runner, config } = ctx;
  const results: ResumeResult[] = [];
  let sessionUp = await ctx.localTmux.hasSession();
  for (const c of plan.items) {
    const record = readTaskRecord(config, c.window) as TaskRecord;
    const tmux = c.host ? ctx.hosts.tmux(c.host) : ctx.localTmux;
    const execution = c.host ? ctx.hosts.forHost(c.host) : runner;
    // Before the attempt is written into the record: a refused resume leaves it as it was.
    const request = { task: c.task, report: record.report, reportAlt: record.reportAlt, host: c.host, repos: record.repos, reviewOf: record.reviewOf, reviewMode: record.reviewMode, autoReview: record.autoReview, origin: 'resume' as const };
    assertAgentSpawnAllowed(ctx, request);
    if (!c.host && !record.reviewMode) await assertCheckoutNotBorrowed(ctx, c.task);
    const order = { agent: c.agent, model: c.model, effort: c.effort as import('./config.ts').Effort, task: c.task };
    validateLaunch(config, order, record.env);
    if (c.banned) {
      await setHeaderFields(runner, taskFile(config, c.window), { model: c.model, effort: c.effort, banned_rewritten: c.banned.glob, matrix_rewritten: true });
      Object.assign(record, { model: c.model, effort: c.effort, bannedRewritten: c.banned.glob, matrixRewritten: true });
      ctx.info(`${c.task}: rewritten: ${c.agent} ${c.banned.from} → ${c.model}/${c.effort} (banned)`);
    }
    const previousAttempt = record.attemptId;
    const prompt = c.originalPrompt ? readTaskPrompt(config, c.window) : undefined;
    if (c.originalPrompt && !prompt && !record.pendingPrompt) throw new AgentctlError(`${c.task}: original prompt is unavailable`);
    const pending = record.promptKind !== 'followup' && (c.originalPrompt || (c.sessionId && !record.deliveryStartedAt)) ? record.pendingPrompt : undefined;
    const attempt = attemptFields(record, runner.now());
    Object.assign(record, attempt);
    await withStartLock(ctx, () => setHeaderFields(runner, taskFile(config, c.window), { attempt: attempt.attempt, attempt_id: attempt.attemptId, attempt_started: attempt.attemptStarted, attempt_report_baseline: attempt.attemptReportBaseline, observed: null, observed_warning: null, turn_ended_at: null, report_candidate: null, pulled: null, summary_delivered: null, report_complete_hash: null, launch_at: null, launch_retried: opts.launchRetry ? true : null }));
    const wiring = !c.host && config.notify.events && opts.self ? planEventWiring({ attempt: record.attemptId, agent: c.agent, task: c.task, window: c.window, config, self: opts.self, env: record.env, worktree: c.worktree }) : undefined;
    for (const file of wiring?.files ?? []) {
      await runner.writeFile(file.path, file.content);
      if (file.path.endsWith('.sh')) await protectScript(runner, file.path, 'event script');
    }
    const remoteArgs = c.host ? await installRemoteHooks(ctx, { host: c.host, remoteDir: record.remoteDir, agent: c.agent, task: c.task }, record) : undefined;
    let launchEnv = { ...launchEnvironment(config, order, record.env), ...wiring?.env };
    if (record.reviewMode) launchEnv = await readonlyReviewEnvironment(ctx, record, launchEnv);
    const launch = { ...order, remoteControl: record.remoteControl, command: providerCommand(config, c.agent) };
    // SPEED0277-GUARD: the Standard-speed overrides come after the user's flags and the hook wiring.
    const settings = config.agents[c.agent], hooks = [...(remoteArgs ?? wiring?.args ?? []), ...speedLaunchArgs(config, c.agent), ...agyLaunchArgs(c.agent, record.report)];
    const argv = c.originalPrompt ? buildAgentArgv(launch, settings, hooks) : buildResumeArgv(launch, settings, hooks, c.sessionId);
    const command = await writeLaunchScript(execution, record.remoteDir ?? taskDir(config, c.window), argv, launchEnv, !c.host, true);
    const report = record.remoteReport ?? record.report;
    // CODEXSESSION0328: a fresh start after a lost session gets the original TASK.md with a note to recover the previous attempt's work first.
    const recovery = c.deadSession ? `${deadSessionNote(c.agent, c.deadSession)}\n\n` : '';
    const note = c.deadSession ? promptWithHeader({ model: c.model, effort: order.effort, prompt: `${recovery}${prompt ?? pending ?? ''}`, report, reviewOf: record.reviewOf, ...promptExtras(config, { agent: c.agent, owner: record.owner, cohort: record.cohort }) }, attempt.attemptId)
      : pending && previousAttempt ? pending.replaceAll(previousAttempt, attempt.attemptId)
      : c.originalPrompt ? promptWithHeader({ model: c.model, effort: order.effort, prompt: prompt ?? pending!, report, reviewOf: record.reviewOf, ...promptExtras(config, { agent: c.agent, owner: record.owner, cohort: record.cohort }) }, attempt.attemptId)
      : reportInstructions(attempt.attemptId, report, record.reviewOf != null);
    await queuePrompt(ctx, record, note, 'launching');
    const started = await openAgentWindow(ctx, { ...request, window: c.window, cwd: c.worktree, env: {}, sessionUp: c.host ? await tmux.hasSession() : sessionUp });
    if (started.code !== 0) throw new AgentctlError(`${c.task}: tmux could not make the window: ${started.stderr.trim() || `exit ${started.code}`}`, results.length > 0 ? `Resumed before it: ${results.map((r) => r.task).join(', ')}.` : undefined);
    if (!c.host) sessionUp = true;
    const windowId = (await tmux.windows()).find((w) => w.plain === c.window)?.id;
    await trackLaunch(ctx, tmux, record, windowId, opts.launchRetry);

    const marked = await execution.exec('tmux', ['set-option', '-w', '-t', windowId || tmux.target(c.window), '@agentctl-role', c.host ? c.window : 'task']);
    if (marked.code !== 0) throw new AgentctlError(`${c.task}: tmux could not mark the window: ${marked.stderr.trim()}`);
    const typed = await tmux.typeCommand(c.window, command);
    if (typed.code !== 0) throw new AgentctlError(`${c.task}: tmux could not start the command: ${typed.stderr.trim()}`);
    const ready = await withCommandStage(5000, opts.signal,
      () => waitForReady(execution, tmux, c.window, { pattern: settings.readyPattern, emptyInput: true, trustPattern: settings.trustPattern, timeoutMs: Math.min(5000, settings.readyTimeout * 1000), trackExit: Boolean(windowId), signal: opts.signal }));
    if (ready.exitCode !== undefined) {
      // CODEXSESSION0328: the agent says it has no such session: that ID is dead; the next resume (or the watch's retry) starts afresh.
      if (c.sessionId && NO_SAVED_SESSION.test(ready.screen ?? '')) markDeadSession(config, c.window, c.sessionId);
      const fresh = readTaskRecord(config, c.window) ?? record;
      const cause = await storeLaunchExit(ctx, fresh, ready.exitCode, ready.screen, 'okno zakończyło pracę po wznowieniu', true);
      const text = launchExitText(cause);
      ctx.info(`${c.task}: ${text}`);
      results.push({ task: c.task, command, outcome: 'exited', detail: text });
      continue;
    }
    await setHeaderFields(runner, taskFile(config, c.window), {prompt_delivery: 'pending'});
    const sent = ready.ready && await deliverPendingPrompt(ctx, c.window) === 'sent';
    if (!sent) ctx.info(`${c.task}: prompt pending until idle`);
    ctx.info(`${c.task}: window ${config.session}:${c.window} ${sent ? 'running' : 'started'} ${c.agent} (model ${c.model}, effort ${c.effort}) via ${command}`);
    results.push({ task: c.task, command, outcome: runner.dryRun || sent ? 'running' : 'pending' });
  }
  return results;
}

export const resumeText = (n: number): string => `${n} ${plural(n, 'zadanie', 'zadania', 'zadań')} do wznowienia (agentctl resume)`;

