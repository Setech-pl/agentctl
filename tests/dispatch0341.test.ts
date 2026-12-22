import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { commitQueueAdd, planQueueAdd } from '../src/core/queue.ts';
import type { ExecOptions } from '../src/core/runner.ts';
import { splitSpecs } from '../src/core/spec.ts';
import { WatchMemory, watchLogPath, watchTick } from '../src/core/watch.ts';
import { watchHeartbeatPath } from '../src/core/watch-snapshot.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

/*
 * DISPATCH0341 (release gate of 0.27.20 on cbb9be1, ACTL-0340: "With DISPATCH0339, a tick waits for a running dispatch stage within its
 * budget instead of skipping it"). Compared on a step clock that only moves when a budget is due: a background tick (production) waited
 * for no budget on 1f49e76, cbb9be1 or the fix, but a sequential tick of cbb9be1 waited a whole stage budget (20 s, the interval) for
 * every dispatch stage still running from the previous tick (1f49e76: skipped, 0 s). Now that run gets one follow-up run when it ends and
 * the tick goes on at once: dispatch still runs again, and a tick is never held for it. No wall-clock assertion: a budget expires only
 * when the test says so; the bounded wait below only detects a tick that never ends without one.
 */
const scratch = useScratch();
const settle = () => new Promise(resolve => setImmediate(resolve));

/** A step clock whose budgets expire only when the test says so. */
function manualClock(now: () => number) {
  const timers = new Set<() => void>();
  return {
    clock: { now, schedule(fn: () => void) { timers.add(fn); return () => { timers.delete(fn); }; } },
    expire() { const due = [...timers]; timers.clear(); for (const fn of due) fn(); },
    pending: () => timers.size,
  };
}

/** Whether `work` ends while no budget expires (it never ends otherwise: only the test expires budgets). */
async function endsWithoutBudget(work: Promise<unknown>, ms = 10_000): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([work.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); })]); }
  finally { clearTimeout(timer); }
}

it('DISPATCH0341: a dispatch stage still running from the previous tick gets one follow-up run; the tick does not wait for it', async () => {
  const config = makeConfig(scratch.sub('steps'));
  const runner = new DiskRunner({ dryRun: false });
  const ctx = new Context(runner, config, () => {});
  const memory = new WatchMemory();
  const log = watchLogPath(ctx);
  const { clock, expire } = manualClock(() => runner.now());
  for (const name of ['queue', 'task delivery and reports']) {
    let release = () => {};
    const first = memory.steps.run(ctx, log, name, () => new Promise<void>(resolve => { release = resolve; }), clock);
    await settle();
    expire();
    await first;
    // Two ticks come while the cut run is still finishing: neither waits, and they share one follow-up run (the latest tick's step).
    const ran: string[] = [];
    assert.equal(await endsWithoutBudget(memory.steps.run(ctx, log, name, async () => { ran.push('tick 2'); }, clock)), true, `${name}: tick 2 waited`);
    assert.equal(await endsWithoutBudget(memory.steps.run(ctx, log, name, async () => { ran.push('tick 3'); }, clock)), true, `${name}: tick 3 waited`);
    assert.deepEqual(ran, [], `${name}: nothing runs next to the cut run`);
    release();
    for (let i = 0; i < 5; i++) await settle();
    assert.deepEqual(ran, ['tick 3'], `${name}: one follow-up run after the cut run ended`);
  }
  await memory.steps.flush(ctx);
  const skipped = Object.keys(JSON.parse(fs.readFileSync(watchHeartbeatPath(config), 'utf8')).skipped ?? {});
  assert.deepEqual(skipped.filter(stage => stage === 'queue' || stage === 'task delivery and reports'), []);
});

it('DISPATCH0341: a sequential watch tick is not held by a queue run still going from the previous tick', async () => {
  const config = makeConfig(scratch.sub('tick'), 'watch: {interval: 20}\ncapacity: {snapshot: false, codex_refresh: false}\n');
  const tmux = new FakeTmux(config.session);
  const busy = tmux.add('busy', 'Working (esc to interrupt)');
  seedTask(config, 'BUSY', { windowId: busy.id });
  const repo = scratch.sub('repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const stage = new AsyncLocalStorage<string>();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let holding = true, queueListings = 0;
  const runner = new DiskRunner({ dryRun: false, respond: tmux.respond });
  const exec = runner.exec.bind(runner);
  // The queue stage of tick 1 hangs on its tmux listing (a slow host or a loaded machine) until the test releases it.
  runner.exec = async (cmd: string, args: string[], opts?: ExecOptions) => {
    if (cmd === 'tmux' && stage.getStore() === 'queue') { queueListings++; if (holding) await held; }
    return exec(cmd, args, opts);
  };
  const ctx = new Context(runner, config, () => {});
  const spec = `---\ntask: Q-1\nagent: claude\nafter: [BUSY]\nrepos:\n - path: ${repo}\n   worktree: ${repo}-q1\n---\nGo.`;
  await commitQueueAdd(ctx, (await planQueueAdd(ctx, splitSpecs(spec, 'test'))).items);
  let queueRuns = 0;
  const memory = new WatchMemory(<T,>(name: string, work: () => Promise<T>) => { if (name === 'queue') queueRuns++; return stage.run(name, work); });
  const { clock, expire } = manualClock(() => runner.now());
  const notifier = { notify: async () => {} };
  const tick = () => watchTick(ctx, memory, notifier, { stepClock: clock, backgroundStarts: false });
  // Tick 1 waits for its own queue run until that run's budget is used (it is cut and resumes in the next tick).
  const first = tick();
  for (let i = 0; i < 400 && queueRuns === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(queueRuns, 1);
  await new Promise(resolve => setTimeout(resolve, 200));
  expire();
  await first;
  // Tick 2: the cut run is still going. The tick ends without any budget running out.
  assert.equal(await endsWithoutBudget(tick()), true, 'tick 2 waited for the queue run of tick 1');
  const before = queueListings;
  assert.equal(before, 1, 'nothing ran next to the cut queue run');
  holding = false;
  release();
  for (let i = 0; i < 300 && queueListings === before; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(queueListings > before, 'the queue ran again as soon as the cut run ended');
  await memory.queue.idle();
});
