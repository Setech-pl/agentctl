import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { commitQueueAdd, planQueueAdd, queueTick, readQueue } from '../src/core/queue.ts';
import type { ExecOptions } from '../src/core/runner.ts';
import { splitSpecs } from '../src/core/spec.ts';
import { readTaskRecord, taskFile } from '../src/core/taskstore.ts';
import { WatchMemory, watchLogPath, watchTick } from '../src/core/watch.ts';
import { SHEDDABLE_STAGES } from '../src/core/watch-load.ts';
import { watchHeartbeatPath } from '../src/core/watch-snapshot.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

/*
 * DISPATCH0339 (prod 18.12 08:14 on 0.27.20, tip 1f49e76): "WATCH ZDEGRADOWANY … pominięte etapy: queue, task delivery and reports,
 * snapshot preparation". QUEUESTARVE0337 removed the overload start hold, but a stage that ran out of its budget, or whose previous run
 * was still going, was still skipped, and the delivery stage did nothing in a tick whose status collection had not finished. Queue
 * dispatch, prompt delivery and report processing now run in every tick within a budget and resume where they stopped; only optional
 * stages are shed or skipped. Every slow tick below is simulated with a manual step clock (no wall-clock waits).
 */
const scratch = useScratch();
/** The stages that must run in every tick (src/core/watch-steps.ts DISPATCH_STAGES), named here so the scenario also runs on older releases. */
const DISPATCH_STAGES: ReadonlySet<string> = new Set(['queue', 'task delivery and reports']);

/** A step clock whose budgets expire only when the test says so. */
function manualClock(runner: DiskRunner) {
  const timers = new Set<() => void>();
  return {
    clock: { now: () => runner.now(), schedule(fn: () => void) { timers.add(fn); return () => { timers.delete(fn); }; } },
    /** The budgets now running run out (a slow tick). */
    expire() { const due = [...timers]; timers.clear(); for (const fn of due) fn(); },
  };
}

function fixture(name: string, yaml = '') {
  const config = makeConfig(scratch.sub(name), yaml);
  const tmux = new FakeTmux(config.session);
  const runner = new DiskRunner({ dryRun: false, respond: tmux.respond });
  const ctx = new Context(runner, config, () => {});
  return { config, tmux, runner, ctx };
}

const skippedStages = (config: ReturnType<typeof makeConfig>): string[] => {
  try { return Object.keys(JSON.parse(fs.readFileSync(watchHeartbeatPath(config), 'utf8')).skipped ?? {}); } catch { return []; }
};
const settle = () => new Promise(resolve => setImmediate(resolve));

it('DISPATCH0339: a dispatch stage cut by its budget, or still running from the previous tick, is never in the skip list and runs again', async () => {
  const { config, runner, ctx } = fixture('runner');
  const memory = new WatchMemory();
  const log = watchLogPath(ctx);
  const { clock, expire } = manualClock(runner);
  for (const name of DISPATCH_STAGES) {
    const signals: AbortSignal[] = [];
    let release = () => {};
    const slow = (signal: AbortSignal) => { signals.push(signal); return new Promise<void>(resolve => { release = resolve; }); };
    // Tick 1: the budget runs out while the stage works on an item.
    const first = memory.steps.run(ctx, log, name, slow, clock);
    await settle();
    expire();
    await first;
    assert.equal(signals[0]!.aborted, true, `${name}: the cut stage is told to stop at its next item`);
    // Tick 2: the cut run is still finishing; the stage runs again as soon as it ends (not a skip). DISPATCH0341: the tick does not wait.
    let ran = 0;
    const second = memory.steps.run(ctx, log, name, async () => { ran++; }, clock);
    await settle();
    release();
    await second;
    await settle();
    assert.equal(ran, 1, `${name}: the next tick ran the stage after the cut run finished`);
    // Tick 3 and 4: a run that does not finish within the next tick's budget is "continuing", still not a skip.
    const third = memory.steps.run(ctx, log, name, slow, clock);
    await settle();
    expire();
    await third;
    const fourth = memory.steps.run(ctx, log, name, async () => { ran++; }, clock);
    await settle();
    expire();
    await fourth;
    // busy(): the background admission marks a still-running queue run; a dispatch stage is not counted as skipped.
    memory.steps.busy(name);
    await memory.steps.flush(ctx);
    assert.deepEqual(skippedStages(config).filter(stage => DISPATCH_STAGES.has(stage)), [], `${name}: never in the heartbeat skip list`);
    release();
    await settle();
  }
  // Control: an optional stage cut the same way is skipped, as before.
  const optional = memory.steps.run(ctx, log, 'usage', () => new Promise<void>(() => {}), clock);
  await settle();
  expire();
  await optional;
  await memory.steps.flush(ctx);
  assert.ok(skippedStages(config).includes('usage'));
  assert.match(fs.readFileSync(log, 'utf8'), /watch queue: budget of 20000 ms used; resumes in the next tick/);
});

it('DISPATCH0339: an overloaded watch never sheds queue dispatch, delivery or report processing', () => {
  const memory = new WatchMemory();
  memory.load.setPressure('critical');
  assert.equal(memory.load.beginTick(0), 'entered');
  for (const name of DISPATCH_STAGES) {
    assert.equal(SHEDDABLE_STAGES.has(name), false);
    // Many timeouts of the stage itself (slow ticks) do not make it sheddable.
    for (let i = 0; i < 20; i++) memory.load.noteSkip(name, 'timed out after 20000 ms', i * 1000, 20_000);
    for (let tick = 1; tick <= 40; tick++) {
      memory.load.beginTick(tick * 15_000);
      assert.equal(memory.load.shed(name), false, `${name} shed in tick ${tick}`);
    }
  }
});

it('DISPATCH0339: queue dispatch that runs out of its budget resumes at the next entry instead of starting again at the head', async () => {
  const { config, tmux, runner, ctx } = fixture('queue', 'capacity: {snapshot: false, codex_refresh: false}\nqueue: {parallel_starts: 3, max_parallel_setups: 3}\nlimits: {claude: 5}\n');
  const never = tmux.add('never', 'Working (esc to interrupt)');
  seedTask(config, 'NEVER', { windowId: never.id });
  const repo = scratch.sub('queue-repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  // HEAD waits for a task that never finishes; judging it uses this tick's whole budget (a slow tick). B and C could start at once.
  const spec = (task: string, after = '') => `---\ntask: ${task}\nagent: claude\n${after}repos:\n - path: ${repo}\n   worktree: ${repo}-${task.toLowerCase()}\n---\nGo.`;
  await commitQueueAdd(ctx, (await planQueueAdd(ctx, splitSpecs([spec('HEAD', 'after: [NEVER]\n'), spec('B'), spec('C')].join('\n'), 'test'))).items);
  const memory = new WatchMemory();
  /** A budget that runs out after `entries` queue entries were considered in this tick. */
  const budget = (entries: number) => { let reads = 0; return { get aborted() { return ++reads > entries; } } as unknown as AbortSignal; };
  const notifier = { notify: async () => {} };
  const started: string[] = [];
  for (let tick = 0; tick < 3; tick++) {
    started.push(...await queueTick(ctx, memory.queue, notifier, { budget: budget(1) }));
    await memory.queue.idle();
    await runner.sleep(15_000);
  }
  assert.deepEqual(started.sort(), ['B', 'C'], JSON.stringify(readQueue(config).map(entry => [entry.task, entry.status, entry.holdReason])));
  assert.deepEqual(readQueue(config).map(entry => entry.task), ['HEAD']);
});

it('DISPATCH0339: a tick whose status collection ran out of budget still delivers a pending prompt from the last complete rows', async () => {
  const { config, tmux, runner, ctx } = fixture('delivery', 'watch: {interval: 15}\n');
  const slowWindow = tmux.add('slow', 'Working (esc to interrupt)');
  seedTask(config, 'SLOW', { windowId: slowWindow.id });
  const target = tmux.add('deliver-1', '────────────────────\n❯ \n────────────────────\n');
  const seeded = seedTask(config, 'DELIVER-1', { windowId: target.id, promptDelivery: 'sent' });
  const memory = new WatchMemory();
  const { clock, expire } = manualClock(runner);
  const notifier = { notify: async () => {} };
  // Baseline tick: complete rows.
  const baseline = watchTick(ctx, memory, notifier, { stepClock: clock });
  await baseline;
  assert.ok(memory.rows?.some(row => row.task === 'DELIVER-1' && row.window === 'alive'));
  // The prompt to deliver appears; this tick's status collection hangs on another window's screen until its budget runs out.
  fs.writeFileSync(taskFile(config, seeded.window), fs.readFileSync(taskFile(config, seeded.window), 'utf8')
    .replace('prompt_delivery: sent', 'prompt_delivery: pending').replace(/^---\n/, '---\npending_prompt: "Deliver me"\n'));
  assert.equal(readTaskRecord(config, seeded.window)?.promptDelivery, 'pending');
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let holding = false;
  const exec = runner.exec.bind(runner);
  runner.exec = async (cmd: string, args: string[], opts?: ExecOptions) => {
    if (cmd === 'tmux' && args[0] === 'capture-pane' && args.includes(slowWindow.id) && !holding) { holding = true; await held; }
    return exec(cmd, args, opts);
  };
  const tick = watchTick(ctx, memory, notifier, { stepClock: clock });
  while (!holding) await settle();
  expire();
  try { await tick; } finally { release(); }
  await settle();
  assert.ok(runner.commands.some(command => command.includes('paste-buffer') && command.includes(target.id)),
    `the pending prompt was pasted in the slow tick: ${runner.commands.filter(command => command.includes('deliver-1') || command.includes(target.id)).slice(-6).join(' | ')}`);
  const skipped = skippedStages(config);
  assert.ok(skipped.includes('status collection'), `control: the slow status collection is skipped (${skipped.join(', ')})`);
  assert.deepEqual(skipped.filter(stage => DISPATCH_STAGES.has(stage)), []);
});

it('DISPATCH0339: a delivery pass cut by its budget resumes at the next task, so a slow first task cannot starve the others', async () => {
  const { config, tmux, runner, ctx } = fixture('resume', 'watch: {interval: 15}\n');
  // AAA never gets ready (its delivery waits every tick, and that wait uses the tick's whole budget); BBB is ready.
  const slow = tmux.add('aaa-1', 'Working (esc to interrupt)');
  seedTask(config, 'AAA-1', { windowId: slow.id, promptDelivery: 'pending', pendingPrompt: 'First' });
  const ready = tmux.add('bbb-1', '────────────────────\n❯ \n────────────────────\n');
  seedTask(config, 'BBB-1', { windowId: ready.id, promptDelivery: 'pending', pendingPrompt: 'Second' });
  const memory = new WatchMemory();
  const { clock, expire } = manualClock(runner);
  const notifier = { notify: async () => {} };
  let cut = false;
  const exec = runner.exec.bind(runner);
  runner.exec = async (cmd: string, args: string[], opts?: ExecOptions) => {
    if (cmd === 'tmux' && args.includes(slow.id) && !cut && memory.steps.runningSince('task delivery and reports') !== undefined) { cut = true; expire(); }
    return exec(cmd, args, opts);
  };
  for (let tick = 0; tick < 2; tick++) {
    cut = false;
    await watchTick(ctx, memory, notifier, { stepClock: clock });
    await runner.sleep(15_000);
  }
  assert.ok(runner.commands.some(command => command.includes('paste-buffer') && command.includes(ready.id)),
    `BBB-1 got its prompt in the second tick: ${runner.commands.filter(command => command.includes(ready.id)).slice(-4).join(' | ')}`);
  assert.deepEqual(skippedStages(config).filter(stage => DISPATCH_STAGES.has(stage)), []);
});

it('DISPATCH0339: a background queue run still going when the next tick comes gets a follow-up run, not a skip', async () => {
  const { config, runner, ctx } = fixture('admission', 'capacity: {snapshot: false, codex_refresh: false}\nwatch: {interval: 15}\n');
  const memory = new WatchMemory();
  const worker = path.join(config.stateDir, 'queue-worker.json');
  fs.mkdirSync(config.stateDir, { recursive: true });
  fs.writeFileSync(worker, JSON.stringify({ pid: process.pid, at: runner.now() - 600_000, interval: 15 }));
  // The previous tick's admission (queue dispatch) is still running: a slow tick.
  let release = () => {};
  memory.admission = new Promise<void>(resolve => { release = resolve; });
  await watchTick(ctx, memory, { notify: async () => {} }, { backgroundStarts: true, stepClock: { now: () => runner.now(), schedule: () => () => {} } });
  await runner.sleep(1000);
  const releasedAt = runner.now();
  release();
  // The follow-up chains onto the slow run; at most a couple of hand-overs (bounded, so an older release fails instead of spinning).
  for (let i = 0; i < 3 && memory.admission; i++) await memory.admission;
  await Promise.allSettled(memory.maintenance);
  assert.ok(JSON.parse(fs.readFileSync(worker, 'utf8')).at >= releasedAt, 'the queue ran again after the slow run ended (its heartbeat moved)');
  await memory.steps.flush(ctx);
  assert.deepEqual(skippedStages(config).filter(stage => DISPATCH_STAGES.has(stage)), []);
});
