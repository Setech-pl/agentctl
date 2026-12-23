import type { Context } from './context.ts';
import { firstConnectCommand } from './hosts.ts';
import { recordJournal } from './journal.ts';
import type { ResolvedSpec } from './spec.ts';
import { readTaskRecord } from './taskstore.ts';
import { tmuxCommand } from './tmux-socket.ts';
import type { WindowInfo } from './tmux.ts';
import { AgentctlError, shellQuote } from './util.ts';

/**
 * RETRYADOPT0334: a retried queue start (`queue retry`, `reuse`) found a window of the task's name and refused with "task window already
 * exists; inspect it instead of retrying" (HEMS-2-INT-76, 15.12), although it was the window of the task's own earlier start whose agent
 * was waiting for its prompt. A window is adopted when its ownership is proven: the task record (same task and agent, not closed) carries
 * that window's tmux ID from its own start, tmux marks it as a task window, the pane is alive and it is the only window of that name.
 * The record and its pending prompt stay as they are, so the watch delivers the prompt once the agent is ready. Anything else is refused
 * with the exact commands to inspect and to replace that window.
 * Returns 'none' when no such window exists, 'adopted' when the retry takes it over.
 */
export async function adoptRetryWindow(ctx: Context, spec: Pick<ResolvedSpec, 'task' | 'window' | 'agent' | 'host'>): Promise<'none' | 'adopted'> {
  const tmux = spec.host ? ctx.hosts.tmux(spec.host) : ctx.tmux;
  const found = (await tmux.windows()).filter(w => w.plain === spec.window || (spec.host !== undefined && w.role === spec.window));
  if (!found.length) return 'none';
  const record = readTaskRecord(ctx.config, spec.window);
  const window = found.length === 1 ? found[0]! : undefined;
  const role = spec.host ? spec.window : 'task';
  const refusal = !record || record.task !== spec.task ? 'no task record of this task names it'
    : record.closed || record.cancelled ? 'the task is closed'
    : (record.host ?? undefined) !== (spec.host ?? undefined) ? 'the task record names another host'
    : record.agent !== spec.agent ? `the task record names agent ${record.agent}`
    : !window ? `${found.length} windows have that name`
    : !record.windowId || record.windowId !== window.id ? `its tmux ID ${window.id || '(none)'} is not the ${record.windowId ?? 'unrecorded'} of the task's own start`
    : window.role !== role ? 'tmux does not mark it as a task window'
    : window.exitCode !== undefined ? `its agent ended (exit ${window.exitCode ?? 'unknown'})`
    : undefined;
  if (!refusal) {
    const text = `${spec.task}: retry adopted window ${window!.id} of its own earlier start (attempt ${record!.attemptId ?? record!.attempt ?? '?'}, prompt ${record!.promptDelivery ?? 'unknown'}); no second window was made`;
    ctx.info(text);
    await recordJournal(ctx, { kind: 'queue-retry', task: spec.task, text });
    return 'adopted';
  }
  throw new AgentctlError(`${spec.task}: task window already exists and is not proven to be its own earlier start (${refusal}); inspect it instead of retrying`,
    `Inspect: agentctl peek ${spec.task}. To replace it after saving any work in it: ${replaceCommand(ctx, spec, found)} && agentctl queue retry ${spec.task}`);
}

function replaceCommand(ctx: Context, spec: Pick<ResolvedSpec, 'task' | 'window' | 'host'>, found: WindowInfo[]): string {
  const targets = found.map(w => w.id || `=${spec.host ? `agentctl-${spec.host}` : ctx.config.session}:${spec.window}`);
  if (!spec.host) return targets.map(target => tmuxCommand(ctx.config, ['kill-window', '-t', target])).join(' && ');
  const host = ctx.config.hosts[spec.host];
  const ssh = host ? firstConnectCommand(host) : `ssh ${spec.host}`;
  return targets.map(target => `${ssh} ${shellQuote(`tmux kill-window -t ${target}`)}`).join(' && ');
}
