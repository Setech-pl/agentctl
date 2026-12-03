import type { Context } from './context.ts';
import type { GlobalConfig } from './config.ts';
import { readQueue } from './queue.ts';
import { listTaskRecords, readTaskRecord, readTaskRecordById } from './taskstore.ts';
import { observeHostWindows, remoteAttachHint } from './host-runtime.ts';
import { AgentctlError } from './util.ts';
import { WATCH_WINDOW } from './watch.ts';
import { BOARD_WINDOW, MANAGER_WINDOW } from './windows.ts';

/** A task agentctl can point at: it has a state file, a tmux window, or both. */
export interface TaskTarget {
  task: string;
  window: string;
  /** The tmux window exists. */
  alive: boolean;
}

export type TaskMatch = { kind: 'one'; target: TaskTarget } | { kind: 'many'; matches: TaskTarget[] } | { kind: 'none' };

/** Case-insensitive: an exact task ID wins, otherwise a prefix that fits exactly one task. */
export function matchTask(input: string, targets: TaskTarget[]): TaskMatch {
  const wanted = input.trim().toLowerCase();
  if (wanted === '') return { kind: 'none' };
  const exact = targets.find((t) => t.task.toLowerCase() === wanted) ?? targets.find((t) => t.window.toLowerCase() === wanted);
  if (exact) return { kind: 'one', target: exact };
  const prefixed = targets.filter((t) => t.task.toLowerCase().startsWith(wanted) || t.window.toLowerCase().startsWith(wanted));
  if (prefixed.length === 1) return { kind: 'one', target: prefixed[0] as TaskTarget };
  if (prefixed.length > 1) return { kind: 'many', matches: prefixed };
  return { kind: 'none' };
}

/** An exact ID outside the operation's eligible set must block all prefix matches. */
export function matchKnownTask(config: GlobalConfig, input: string, targets: TaskTarget[]): TaskMatch {
  const wanted = input.trim().toLowerCase();
  if (targets.some(t => t.task.toLowerCase() === wanted)) return matchTask(input, targets);
  if (readTaskRecordById(config, wanted) || readQueue(config).some(e => e.task.toLowerCase() === wanted)) return { kind: 'none' };
  return matchTask(input, targets);
}

/** Tasks with a state file plus the windows of the session that have none (orphans); windows "watch", "board" and "manager" are not tasks. */
export async function listTargets(ctx: Context, windows?: string[]): Promise<TaskTarget[]> {
  const live = new Set(windows ?? (await ctx.tmux.windows()).filter(w => w.exitCode === undefined).map(w => w.plain));
  const targets: TaskTarget[] = [];
  const known = new Set<string>();
  for (const record of listTaskRecords(ctx.config)) {
    known.add(record.window);
    // A closed or cancelled task without a window is history: it must not make "ZOMBIE" ambiguous.
    if ((record.closed || record.cancelled) && !live.has(record.window)) continue;
    targets.push({ task: record.task, window: record.window, alive: live.has(record.window) });
  }
  for (const window of [...live].sort()) {
    if (known.has(window) || window === WATCH_WINDOW || window === BOARD_WINDOW || window === MANAGER_WINDOW) continue;
    targets.push({ task: window.toUpperCase(), window, alive: true });
  }
  return targets;
}

export function describeTargets(targets: TaskTarget[]): string[] {
  return targets.map((t) => `  - ${t.task}${t.alive ? '' : ' (no window)'}`);
}

/**
 * Resolve what the user typed to one task with a live window. Case does not matter and a unique prefix is enough.
 * An ambiguous prefix is an error that lists the candidates; so is a task whose window is gone.
 */
export async function resolveRunningTask(ctx: Context, input: string, windows?: string[]): Promise<TaskTarget> {
  const targets = await listTargets(ctx, windows);
  const running = matchKnownTask(ctx.config, input, targets.filter((t) => t.alive));
  if (running.kind === 'one') return running.target;
  if (running.kind === 'many') {
    throw new AgentctlError(`"${input}" fits more than one task:\n${describeTargets(running.matches).join('\n')}`, 'Type more of the task ID.');
  }
  const any = matchKnownTask(ctx.config, input, targets);
  if (any.kind === 'one') {
    // REMOTEPEEK0279: a host task is looked up on its host now (the shared listing may be a cached or stale sample), and the error names the host.
    const record = readTaskRecord(ctx.config, any.target.window);
    if (record?.host && !record.closed && !record.cancelled) {
      const live = await observeHostWindows(() => ctx.hosts.windowsOf(record.host!)).catch(() => []);
      if (live.some(w => w.plain === record.window && w.exitCode === undefined)) return { ...any.target, alive: true };
      throw new AgentctlError(`${any.target.task} has no tmux window on host ${record.host} (session "agentctl-${record.host}")`, `The window is gone or the host is unreachable; see "agentctl status" and "agentctl hosts". Attach: ${remoteAttachHint(ctx.config, record) ?? ''}`);
    }
    throw new AgentctlError(`${any.target.task} has no tmux window in session "${ctx.config.session}"`, 'The task is closed or dead; see "agentctl status". "agentctl pull" reads its report.');
  }
  if (any.kind === 'many') {
    throw new AgentctlError(`"${input}" fits more than one task, none of them has a window:\n${describeTargets(any.matches).join('\n')}`, 'See "agentctl status".');
  }
  throw new AgentctlError(
    `no task "${input}"${targets.length ? `; known tasks:\n${describeTargets(targets).join('\n')}` : ' (no tasks at all)'}`,
    'See "agentctl status".',
  );
}

/** The ID of any task agentctl knows, from what the user typed (case does not matter, a unique prefix is enough). */
export async function resolveTask(ctx: Context, input: string): Promise<string> {
  const exact = readTaskRecordById(ctx.config, input.trim());
  if (exact) return exact.task;
  const entry = readQueue(ctx.config).find(e => e.task.toLowerCase() === input.trim().toLowerCase());
  if (entry) return entry.task;
  const match = matchKnownTask(ctx.config, input, await listTargets(ctx));
  if (match.kind === 'one') return match.target.task;
  throw new AgentctlError(match.kind === 'many' ? `"${input}" fits more than one task: ${match.matches.map((m) => m.task).join(', ')}` : `no task "${input}"`, 'See "agentctl status".');
}
