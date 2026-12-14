import fs from 'node:fs';
import { withStartLock, pendingStarts } from './start-lock.ts';
import { findEntry, saveEntry, renderRawSpec, withAcceptLock } from './queue.ts';
import type { QueueEntry } from './queue.ts';
import { resolveSpec, specHost, splitSpecs } from './spec.ts';
import { recordFromSpec } from './taskstore.ts';
import { collectLimits } from './limits.ts';
import { liveWindows } from './plan.ts';
import { openReader, readPlans } from './usage.ts';
import { validateLaunch } from './safety.ts';
import { alternatives, isActive } from './providers/registry.ts';
import { confirmAction } from './clipboard.ts';
import type { AgentName } from './config.ts';
import type { Context } from './context.ts';
import { formatModelEffort, translate } from './equivalents.ts';
import { banReplacement, explicitOnlyModel } from './matrix.ts';
import { recordEvent } from './history.ts';
import type { Order } from './equivalents.ts';
import type { SelfArgv } from './events.ts';
import { newTasks } from './new.ts';
import type { NewResult } from './new.ts';
import { listTargets, matchKnownTask, describeTargets } from './resolve.ts';
import type { ResolvedSpec } from './spec.ts';
import { readTaskPrompt, readTaskRecord, setHeaderField, taskFile } from './taskstore.ts';
import type { TaskRecord } from './taskstore.ts';
import { assertAgentSpawnAllowed } from './window-guard.ts';
import { AgentctlError, windowName } from './util.ts';

export interface MoveOptions {
  /** Change location of a queued task; local clears host:. */
  host?: string;
  /** The provider to move to; default: the other one. */
  agent?: AgentName | undefined;
  /** `-y`: do not ask. */
  yes?: boolean;
  self?: SelfArgv | undefined;
  signal?: AbortSignal | undefined;
}

export interface MovePlan {
  queued?: QueueEntry;
  targetHost?: string;
  sourceSpec?: string;
  queueBefore?: string;
  from: TaskRecord;
  /** The order on the other provider, translated through the equivalents table. */
  to: Order;
  task: string;
  window: string;
  prompt: string;
}


const label = (o: Order): string => `${o.agent} ${formatModelEffort(o)}`;

/** The text added to the original prompt for the agent that takes over. */
export function continuationNote(from: Pick<TaskRecord, 'agent' | 'model' | 'report'>): string {
  return (
    `Poprzedni agent (${from.agent} ${from.model}) przerwał przez limit. ` +
    'Kontynuuj od bieżącego stanu worktree: przeczytaj git log i git diff względem bazy, nie powtarzaj zrobionej pracy. ' +
    `Raport zapisz do ${from.report}.`
  );
}

/** `<task>-2`, or the first free `-N` after it: not a task, a window or a state folder that exists. */
export function nextTaskId(task: string, taken: (task: string) => boolean): string {
  for (let n = 2; ; n++) {
    const candidate = `${task}-${n}`;
    if (!taken(candidate)) return candidate;
  }
}

/** Everything `move` would do, or an error saying why not. Nothing has changed when this returns or throws. */
export async function planMove(ctx: Context, taskArg: string, opts: MoveOptions = {}): Promise<MovePlan> {
  const { config } = ctx;
  if (opts.host !== undefined) {
    const entry = findEntry(config, taskArg);
    if (entry.autoReview) throw new AgentctlError('Automatic review entries cannot change host; order a separate host review');
    if (entry.status !== 'queued' || entry.reuse || pendingStarts(config).some(s => s.task === entry.task)) throw new AgentctlError(`${entry.task}: only queued, never-started tasks can change host`);
    if (readTaskRecord(config, windowName(entry.task))?.started) throw new AgentctlError(`${entry.task}: a running or previously started task cannot change host`);
    if (opts.agent) throw new AgentctlError('Change host and provider in separate moves');
    const targetHost = opts.host === 'local' ? undefined : opts.host;
    if (targetHost === entry.host && !entry.placement) throw new AgentctlError(`${entry.task} is already on ${targetHost ?? 'local'}`);
    if (targetHost && !config.hosts[targetHost]) throw new AgentctlError(`unknown host ${targetHost}`);
    if (targetHost && !config.hosts[targetHost]!.providers.includes(entry.agent)) throw new AgentctlError(`host ${targetHost} has no ${entry.agent} provider`);
    const sourceSpec = (entry as QueueEntry & { localSpec?: string }).localSpec ?? entry.spec;
    const raw = splitSpecs(sourceSpec, 'queued host move')[0]!;
    if (targetHost) {
      raw.header.host = targetHost;
      for (const repo of raw.header.repos as {worktree?: string}[]) delete repo.worktree;
    } else {
      const originalHost = raw.header.host;
      delete raw.header.host;
      if (originalHost === 'auto' || originalHost === 'local' || specHost(raw, config, entry.owner) !== 'local') raw.header.host = 'local';
    }
    const spec = resolveSpec(raw, { config });
    if (!targetHost && spec.repos.some(r => !fs.existsSync(r.path))) throw new AgentctlError('Local clone missing: use a local absolute repos.path in the original spec and configure worktree_root');
    const fromSpec = resolveSpec(splitSpecs(entry.spec)[0]!, { config });
    return { queueBefore: JSON.stringify(entry), queued: { ...entry, placement: undefined, placementReason: undefined, host: targetHost, spec: renderRawSpec(raw) }, sourceSpec, targetHost, from: recordFromSpec(fromSpec, config, ctx.runner.now()), to: { agent: entry.agent, model: entry.model, effort: entry.effort as Order['effort'] }, task: entry.task, window: windowName(entry.task), prompt: raw.prompt };
  }
  const targets = await listTargets(ctx);
  const match = matchKnownTask(config, taskArg, targets);
  if (match.kind === 'many') throw new AgentctlError(`"${taskArg}" fits more than one task:\n${describeTargets(match.matches).join('\n')}`, 'Type more of the task ID.');
  if (match.kind === 'none') throw new AgentctlError(`no task "${taskArg}"`, 'See "agentctl status".');
  const from = readTaskRecord(config, match.target.window);
  if (!from) throw new AgentctlError(`${match.target.task} has no state file, so its prompt and worktree are unknown`, 'Orphans cannot be moved; see "agentctl adopt".');

  if (from.host) throw new AgentctlError(`${from.task}: remote move is not supported yet; send a follow-up or start a new host task`);
  if (from.supersededBy) throw new AgentctlError(`${from.task} was already moved to ${from.supersededBy}`, `Close the old window when you are done: agentctl close ${from.task}`);
  if (from.pin) throw new AgentctlError(`${from.task} is pinned (pin: true): it is never moved to the other provider`, 'Wait for the limit to reset, or remove the pin from the spec and start the task again.');
  if (from.agent === 'unknown') throw new AgentctlError(`the agent of ${from.task} is unknown (adopted without --agent), so its model cannot be translated`, 'Start the task again on the provider you want, with "agentctl new --agent <agent>".');
  const others = alternatives(config, from.agent);
  if (!opts.agent && others.length > 1) {
    const loads = collectLimits(config, await liveWindows(ctx)), reader = openReader(config), plans = readPlans(config, reader, ctx.runner.now()); reader.save();
    const choices = others.map(id => { const load = loads.providers.find(p => p.agent === id); const plan = plans[id]; return `${id}: free slots ${load?.free ?? 'unbounded'}, usage ${plan?.maxPercent === null || !plan ? 'n/d' : `${Math.round(plan.maxPercent)}%`}`; });
    throw new AgentctlError(`wybierz dostawcę: --agent ${others.join('|')} (${choices.join('; ')})`);
  }
  const target = opts.agent ?? others[0]!;
  if (!isActive(config, target)) throw new AgentctlError(`provider ${target} is not enabled; add it to providers: [claude, codex, kimi]`);
  if (target === from.agent) throw new AgentctlError(`${from.task} already runs on ${from.agent}`, `Pick the other provider: agentctl move ${from.task} --agent ${others.join('|')}`);

  const t = translate({ agent: from.agent, model: from.model, effort: from.effort === 'unknown' ? 'high' : from.effort }, target, config.equivalents);
  if (!t.ok) throw new AgentctlError(`${from.task}: ${t.message}`, t.hint);
  // A translation that lands on a banned model (a configured equivalents row) runs the matrix cell of the task's class instead.
  const ban = banReplacement(config, t.order.agent, t.order.model, from.modelClass);
  if (ban && 'error' in ban) throw new AgentctlError(`${from.task}: ${ban.error}`);
  if (ban) t.order = { ...t.order, model: ban.model, effort: ban.effort };
  if (explicitOnlyModel(t.order.agent, t.order.model)) throw new AgentctlError(`${from.task}: the move would land on the restricted ${t.order.agent} ${t.order.model}: k3.1-pro* and gpt-6*-astra never come from a translation`, 'Start a new task with an explicit model: (or an explicit-only class: visual, escalate) instead.');
  validateLaunch(config, { task: from.task, ...t.order }, from.env);
  if (from.repos.length === 0) throw new AgentctlError(`${from.task} has no worktree recorded, so there is nothing for the new agent to continue from`, 'Start a new task by hand.');

  const original = readTaskPrompt(config, from.window);
  if (!original) throw new AgentctlError(`cannot read the prompt of ${from.task} from ${taskFile(config, from.window)}`);

  // A review record from before the own-checkout rule never moves: the new window would open in the author's checkout.
  assertAgentSpawnAllowed(ctx, { task: from.task, report: from.report, repos: from.repos, reviewOf: from.reviewOf, autoReview: from.autoReview, origin: 'move' });
  const used = new Set([...targets.map((x) => x.window), ...targets.map((x) => x.task.toLowerCase())]);
  const task = nextTaskId(from.task, (candidate) => used.has(windowName(candidate)) || used.has(candidate.toLowerCase()));
  return { from, to: t.order, task, window: windowName(task), prompt: `${original}\n\n${continuationNote(from)}` };
}

/** Summary lines shown before the question. */
export function describeMove(plan: MovePlan): string[] {
  const { from } = plan;
  if (plan.queued) return [`Move queued ${from.task}: ${from.host ?? 'local'} -> ${plan.targetHost ?? 'local'}; task ID, queue position, dependencies and provider stay.`];
  return [
    `Move ${from.task} (${from.agent} ${from.model}/${from.effort}) -> ${plan.task} (${label(plan.to)})`,
    ...from.repos.map((r) => `  worktree: ${r.worktree} (the same one)`),
    `  report:   ${from.report}`,
    `  prompt:   the original from TASK.md + a note that ${from.agent} stopped at its usage limit`,
    `  ${from.task} keeps its window (state superseded); you close it with "agentctl close ${from.task}".`,
  ];
}

/**
 * `agentctl move`: the task goes on at the other provider. A new window `<task>-N` starts in the same worktree with the
 * original prompt and a note to continue from the state of the worktree; the old window stays, marked `superseded`.
 * Always asks y/N (`yes` skips); without a terminal and without `yes` it is an error.
 */
export async function moveTask(ctx: Context, taskArg: string, opts: MoveOptions = {}): Promise<{ plan: MovePlan; result?: NewResult } | undefined> {
  const plan = await planMove(ctx, taskArg, opts);
  if (!(await confirmAction(ctx, describeMove(plan), 'Move?', Boolean(opts.yes)))) return undefined;
  if (plan.queued) {
    await withStartLock(ctx, () => withAcceptLock(ctx, async () => {
      const fresh = await planMove(ctx, taskArg, opts);
      if (JSON.stringify(findEntry(ctx.config, taskArg)) !== plan.queueBefore || fresh.sourceSpec !== plan.sourceSpec || fresh.from.host !== plan.from.host || fresh.queued?.spec !== plan.queued?.spec) throw new AgentctlError('Queued task changed; preview the move again');
      await saveEntry(ctx, { ...fresh.queued!, localSpec: fresh.sourceSpec } as QueueEntry);
    }));
    ctx.out(describeMove(plan)[0]!);
    return { plan };
  }
  const { from } = plan;
  const spec: ResolvedSpec = {
    index: 1,
    task: plan.task,
    window: plan.window,
    agent: plan.to.agent,
    model: plan.to.model,
    effort: plan.to.effort,
    repos: from.repos,
    // The symlinks are in the worktree already (and their targets may be gone by now): nothing is linked again.
    links: [],
    setup: [],
    env: from.env,
    owner: from.owner,
    ...(from.reviewOf ? { reviewOf: from.reviewOf } : {}),
    ...(from.autoReview ? { autoReview: from.autoReview } : {}),
    report: from.report,
    prompt: plan.prompt,
    pin: false,
    priority: 'normal',
    after: [],
    touches: [],
    requested: from.requested,
    switchedBy: 'limit',
  };
  // origin 'move': a review record written before the own-checkout rule is refused before anything is made.
  const [result] = await newTasks(ctx, [spec], { reuse: true, noSwitch: true, origin: 'move', ...(opts.self ? { self: opts.self } : {}), ...(opts.signal ? { signal: opts.signal } : {}) });
  await setHeaderField(ctx.runner, taskFile(ctx.config, plan.window), 'continues', from.task);
  await setHeaderField(ctx.runner, taskFile(ctx.config, from.window), 'superseded_by', plan.task);
  const moved = readTaskRecord(ctx.config, from.window);
  if (moved) await recordEvent(ctx, moved, 'moved');
  ctx.out(`${from.task} -> ${plan.task}: running on ${label(plan.to)}. The old window ${from.window} stays open (superseded).`);
  return { plan, result: result as NewResult };
}
