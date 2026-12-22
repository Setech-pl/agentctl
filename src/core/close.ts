import { listTaskRecords } from './taskstore.ts';
import { expectWindowClosure } from './start-failure.ts';
import { syncRemoteFiles } from './host-runtime.ts';
import { readPromptQueue, reportMessageWarning, queueFile as promptQueueFile } from './prompt-queue.ts';
import { recordJournal } from './journal.ts';
import { worktreeCacheFreed } from './worktree-cache.ts';
import { lastMeasurement } from './fs-measure.ts';
import { restoreDiskMeasurements } from './disk.ts';
import { inspectReport } from './report-state.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from './context.ts';
import { gitFailure } from './git.ts';
import { recordEvent } from './history.ts';
import { readTaskRecord, readTaskRecordById, setHeaderFields, taskFile } from './taskstore.ts';
import type { TaskRecord } from './taskstore.ts';
import { AgentctlError, Problems, windowName } from './util.ts';
import { cleanupClosedWorktrees } from './close-cleanup.ts';
import { listTargets, matchKnownTask } from './resolve.ts';
import { assertCheckoutNotBorrowed } from './readonly-review.ts';

export interface CloseOptions {
  rmWorktree?: boolean;
  /** MCP preview supplies one bounded observation; null means watch must check. */
  previewWindows?: string[] | null;
}

const PROTECTED_BRANCHES = new Set(['main', 'master']);

/**
 * Kill the task's tmux window; with rmWorktree also `git worktree remove` (no --force).
 * Branches are never deleted, and a worktree on main/master or the repository itself is left alone.
 */
export async function closeTask(ctx: Context, taskArg: string, opts: CloseOptions = {}): Promise<void> {
  const { runner, tmux, config } = ctx;
  const window = windowName(taskArg);
  const record = readTaskRecord(config, window);
  if (opts.rmWorktree && record?.reuseWorktree) throw new AgentctlError(`${taskArg}: worktree belongs to ${record.reuseWorktree}`);
  if (opts.rmWorktree && record && listTaskRecords(config).some(task => task.reuseWorktree === record.task && !task.closed && !task.cancelled)) throw new AgentctlError(`${taskArg}: its worktree is used by another task`);
  if (opts.rmWorktree && !record) {
    throw new AgentctlError(
      `cannot remove worktrees of ${taskArg}: no TASK.md in ${config.stateDir}/${window} lists them`,
      'Remove the worktree yourself with "git worktree remove <path>".',
    );
  }

  if (record?.host && !runner.dryRun) {
    // Explicit close must reach the host; otherwise the record remains open and retryable.
    await ctx.hosts.forHost(record.host).checked('true', []);
    await syncRemoteFiles(ctx, record);
  }
  const windows = runner.dryRun ? [window] : await tmux.listWindows();
  if (windows.includes(window)) {
    if (record?.launchAt) await expectWindowClosure(ctx, record);
    const killed = await tmux.killWindow(window);
    if (killed.code !== 0 && (await tmux.listWindows()).includes(window)) throw new AgentctlError(`cannot close ${taskArg}: ${killed.stderr}`);
    if (killed.code === 0 && record?.host) await syncRemoteFiles(ctx, record, true);
    if (killed.code === 0) ctx.info(`${taskArg}: window ${config.session}:${window} closed`);
    else ctx.info(`${taskArg}: window disappeared while closing; marking the task closed`);
  } else if (record?.closed || !record && readTaskRecordById(config, taskArg)) {
    ctx.info(`${taskArg}: task is already closed`);
  } else {
    ctx.info(`${taskArg}: no tmux window in session "${config.session}"${record ? '; marking the task closed' : ''}`);
  }

  if (record?.host && !windows.includes(window)) await syncRemoteFiles(ctx, record, true);

  // The window is gone: the task is closed, whether or not the worktree can be removed below. The state and the report stay.
  if (record && !record.closed) {
    const warning = reportMessageWarning(ctx, window, record);
    // Close discards every message not yet delivered; each one leaves a trace (an interrupted transfer shows the same id in both places).
    // CODEXFLUSH0342: say what really happened to each one. A queued message was never pasted; a pasted one that an Enter of ours took
    // out of the input may be what the agent worked on (only its proof was missing); only a paste still in the input was not delivered.
    const dropped = new Map<string, { since: string; how: 'queued' | 'entered' | 'in-field' }>(readPromptQueue(ctx, window).map(p => [p.id, { since: p.queuedAt, how: 'queued' }]));
    if (record.pendingPrompt && record.promptDelivery !== 'sent') {
      const entered = Boolean(record.deliveryStartedAt) && (record.deliveryEnters ?? 0) > 0 && record.deliveryResult !== 'not-delivered-in-field';
      dropped.set(record.deliveryId ?? 'legacy', { since: record.deliveryStartedAt ?? record.started, how: entered ? 'entered' : record.deliveryStartedAt ? 'in-field' : 'queued' });
    }
    for (const [id, { since, how }] of dropped) {
      const what = how === 'queued' ? `close usunął z kolejki wiadomość, która nie została wysłana do agenta (${id.slice(0, 8)}), czekała od ${since}`
        : how === 'entered' ? `close zamknął okno przed potwierdzeniem wiadomości (${id.slice(0, 8)}) wklejonej i zatwierdzonej Enterem o ${since} – agent mógł ją przyjąć`
        : `close odrzucił niedostarczoną wiadomość (${id.slice(0, 8)}) – stała w polu wpisywania od ${since}`;
      await recordJournal(ctx, { kind: 'delivery', task: record.task, text: `${record.task}: ${what} [dostawa ${id.slice(0, 8)}]` });
    }
    if (fs.existsSync(promptQueueFile(ctx, window))) await runner.writeFile(promptQueueFile(ctx, window), '[]');
    await setHeaderFields(runner, taskFile(config, window), { delivery_report_baseline: null, pending_prompt: null, prompt_delivery: null, report_message_warning: warning ?? null, closed: true, closed_at: new Date(runner.now()).toISOString() });
    // Before the worktree goes: the progress is read from it.
    const closed = readTaskRecord(config, window);
    if (closed) {
      await recordEvent(ctx, closed, 'closed');
      await cleanupClosedWorktrees(ctx, closed);
    }
  }

  if (record && !record.host) {
    const cacheFreed = worktreeCacheFreed(ctx, record);
    if (cacheFreed > 0) ctx.info(`${taskArg}: .cache cleanup: ${cacheFreed} bytes freed in total`);
    restoreDiskMeasurements(ctx);
    const sizes = [...new Set(record.repos.filter(r => path.resolve(r.worktree) !== path.resolve(r.path)).map(r => r.worktree))].map(wt => lastMeasurement(wt));
    if (sizes.length && sizes.every(n => n !== undefined)) {
      const bytes = sizes.reduce((sum, n) => sum + n!.bytes, 0);
      const age = Math.max(0, Math.floor((runner.now() - Math.min(...sizes.map(n => n!.at))) / 1000));
      ctx.info(`${taskArg}: worktree size: ${bytes} bytes (watch reading, ${age} s old)${opts.rmWorktree ? ' before removal' : ' retained; inspect agentctl gc --preview'}`);
    }
  }
  if (!opts.rmWorktree || !record) return;
  await removeWorktrees(ctx, taskArg, record.repos);
}

/** `git worktree remove` (never --force) for each worktree of a task. The main checkout, main/master and missing worktrees are left alone; branches are never deleted. */
export async function removeWorktrees(ctx: Context, taskArg: string, repos: TaskRecord['repos']): Promise<void> {
  const record = readTaskRecord(ctx.config, windowName(taskArg));
  if (record?.reviewMode) {
    ctx.info(`${taskArg}: author's worktree retained`);
    return;
  }
  if (record && !record.host) await assertCheckoutNotBorrowed(ctx, record.task);
  const runner = record?.host ? ctx.hosts.forHost(record.host) : ctx.runner;
  for (const repo of repos) {
    if (path.resolve(repo.worktree) === path.resolve(repo.path)) {
      ctx.info(`${taskArg}: skipping ${repo.worktree}: it is the main checkout`);
      continue;
    }
    if (!runner.dryRun && (record?.host ? (await runner.exec('test', ['-e', repo.worktree], { readOnly: true })).code !== 0 : !fs.existsSync(repo.worktree))) {
      ctx.info(`${taskArg}: worktree ${repo.worktree} is already gone`);
      continue;
    }
    const head = await runner.exec('git', ['-C', repo.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'], { readOnly: true });
    const branch = head.stdout.trim();
    if (PROTECTED_BRANCHES.has(branch)) {
      throw new AgentctlError(
        `refusing to remove ${repo.worktree}: it has "${branch}" checked out`,
        'agentctl never touches main/master. Switch that worktree to another branch first, or remove it by hand.',
      );
    }
    const r = await runner.exec('git', ['-C', repo.path, 'worktree', 'remove', repo.worktree], { timeoutMs: ctx.config.git.timeoutS * 1000 });
    if (r.code !== 0) {
      throw gitFailure(
        `git worktree remove failed for ${repo.worktree}`,
        r.stderr,
        'The worktree probably has uncommitted or untracked files. Commit or stash them; agentctl never uses --force.',
      );
    }
    ctx.info(`${taskArg}: worktree ${repo.worktree} removed (branch ${branch || 'detached HEAD'} kept)`);
  }
}

export interface ClosePlanItem {
  task: string;
  /** TASK.md exists for it. */
  known: boolean;
  windowAlive: boolean | null;
  /** The report file is there and was written after the task started. */
  hasReport: boolean;
  /** Printable line for the confirmation list. */
  line: string;
}

/** What `close A B C` is about to do, per task. Reads only; fails for all tasks at once if a request cannot work. */
export async function planClose(ctx: Context, tasks: string[], opts: CloseOptions = {}): Promise<ClosePlanItem[]> {
  const { tmux, config, runner } = ctx;
  const unique = [...new Set(tasks.map((t) => t.toUpperCase()))];
  const live = opts.previewWindows === null ? null : new Set(opts.previewWindows ?? (runner.dryRun ? [] : await tmux.listWindows()));
  const p = new Problems();
  const items = unique.map((task): ClosePlanItem => {
    const window = windowName(task);
    const record = readTaskRecord(config, window);
    const known = record !== undefined;
    const hasReport = record ? inspectReport(config, record, runner.now(), !record.attemptId && !live?.has(window)).ready : false;
    if (opts.rmWorktree && !known) p.add(`${task}: no TASK.md in ${config.stateDir}/${window} lists its worktrees`);
    const notes: string[] = [];
    if (!known) notes.push('unknown task (no TASK.md)');
    else if (!hasReport) notes.push('WARNING: no report yet');
    if (!live) notes.push('window check deferred to watch');
    else if (known && !live.has(window) && !runner.dryRun) notes.push('window already gone');
    return { task, known, windowAlive: live?.has(window) ?? null, hasReport, line: `${task}${notes.length ? `  (${notes.join('; ')})` : ''}` };
  });
  p.throwIfAny('Cannot close:', 'Remove those tasks from the list, or remove their worktrees yourself with "git worktree remove <path>".');
  return items;
}

/** Closed tasks remain addressable by exact ID without making open-task prefixes ambiguous. */
export async function resolveCloseTasks(ctx: Context, inputs: string[]): Promise<string[]> {
  let targets: Awaited<ReturnType<typeof listTargets>> | undefined;
  const result: string[] = [];
  for (const input of inputs) {
    const exact = readTaskRecordById(ctx.config, input.trim());
    if (exact) { result.push(exact.task); continue; }
    targets ??= await listTargets(ctx);
    const match = matchKnownTask(ctx.config, input, targets);
    if (match.kind === 'one') { result.push(match.target.task); continue; }
    if (match.kind === 'many') throw new AgentctlError(`"${input}" fits more than one task: ${match.matches.map(m => m.task).join(', ')}`);
    throw new AgentctlError(`no task "${input}"`, 'See "agentctl status --all".');
  }
  return result;
}

/** Close several tasks one after another; a failure does not stop the others, it is reported at the end. */
export async function closeTasks(ctx: Context, tasks: string[], opts: CloseOptions = {}): Promise<void> {
  const failures: string[] = [];
  for (const task of tasks) {
    try {
      await closeTask(ctx, task, opts);
    } catch (e) {
      failures.push(`${task}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (failures.length > 0) {
    throw new AgentctlError(`${failures.length} of ${tasks.length} tasks could not be closed completely:\n${failures.map((f) => `  - ${f}`).join('\n')}`, 'The others were closed. Fix the cause and run close again for the failed ones.');
  }
}
