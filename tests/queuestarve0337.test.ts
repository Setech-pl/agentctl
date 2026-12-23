import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { readJournal } from '../src/core/journal.ts';
import { commitQueueAdd, durableQueueCondition, planQueueAdd, queueTick, readQueue } from '../src/core/queue.ts';
import { splitSpecs } from '../src/core/spec.ts';
import { WatchMemory } from '../src/core/watch.ts';
import { saveWatchLoad } from '../src/core/watch-load.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

/*
 * QUEUESTARVE0337 (prod 16.12 17:50–18:49, 0.27.19): the watch stayed alive but started almost nothing; 24 tasks waited with
 * "WSTRZYMANE: opóźnienie watch" and the snapshot said "pominięty etap: queue". An overloaded watch held every local start, and the
 * queue tick wrote its lag notice under the start lock before its own heartbeat, so a slow tick kept the lag (and the overload) alive.
 */
const scratch = useScratch();

function fixture(name: string) {
  const root = scratch.sub(name);
  const config = makeConfig(root, 'capacity: {snapshot: false, codex_refresh: false}\nwatch: {interval: 15}\nqueue: {parallel_starts: 2, max_parallel_setups: 2}\nlimits: {claude: 5, codex: 5}\n');
  const tmux = new FakeTmux();
  const runner = new DiskRunner({ dryRun: false, startTime: Date.now() + 1000, respond: tmux.respond });
  const ctx = new Context(runner, config, () => {});
  return { root, config, runner, ctx };
}

async function enqueue(ctx: Context, root: string, tasks: string[]): Promise<void> {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const text = tasks.map(task => `---\ntask: ${task}\nagent: claude\nrepos:\n - path: ${repo}\n   worktree: ${repo}-${task.toLowerCase()}\n---\nGo.`).join('\n');
  await commitQueueAdd(ctx, (await planQueueAdd(ctx, splitSpecs(text, 'test'))).items);
}

it('QUEUESTARVE0337: an overloaded watch with slow ticks still dispatches and starts queued tasks every tick', async () => {
  const { root, config, runner, ctx } = fixture('degraded');
  const memory = new WatchMemory();
  // Overloaded the way the watch records it (noteLoad): memory pressure, the state file a live watch refreshes.
  memory.load.setPressure('critical');
  assert.equal(memory.load.beginTick(runner.now()), 'entered');
  await saveWatchLoad(config, memory.load.summary(runner.now()));
  await enqueue(ctx, root, ['SLOW-1', 'SLOW-2', 'SLOW-3']);
  // Slow ticks: the last queue heartbeat is ten minutes old (lag), and every tick below takes four intervals.
  const worker = path.join(config.stateDir, 'queue-worker.json');
  fs.writeFileSync(worker, JSON.stringify({ pid: process.pid, at: runner.now() - 600_000, interval: 15 }));
  await runner.sleep(60_000);
  const notifier = { notify: async () => {} };
  const started: string[] = [];
  for (let tick = 0; tick < 2; tick++) {
    const tickAt = runner.now();
    started.push(...await queueTick(ctx, memory.queue, notifier, { degraded: true, budget: new AbortController().signal }));
    assert.ok(JSON.parse(fs.readFileSync(worker, 'utf8')).at >= tickAt, `tick ${tick + 1} refreshed the queue heartbeat`);
    await memory.queue.idle();
    await runner.sleep(60_000);
  }
  const diagnosis = () => JSON.stringify({ queue: readQueue(config).map(entry => [entry.task, entry.status, entry.error ?? entry.holdReason]), journal: readJournal(config).map(entry => entry.text).slice(-8) });
  assert.deepEqual(started, ['SLOW-1', 'SLOW-2', 'SLOW-3'], `every queued task started while the watch was degraded: ${diagnosis()}`);
  assert.deepEqual(readQueue(config), []);
  // The lag notice is decoration: shed while overloaded, never written before dispatch.
  assert.equal(readJournal(config).filter(entry => entry.kind === 'queue-held').length, 0);
});

it('QUEUESTARVE0337: a tick over its dispatch budget stops considering entries, keeps its heartbeat, and the next tick dispatches', async () => {
  const { root, config, runner, ctx } = fixture('budget');
  await enqueue(ctx, root, ['LATE-1']);
  const memory = new WatchMemory();
  const spent = new AbortController();
  spent.abort();
  assert.deepEqual(await queueTick(ctx, memory.queue, { notify: async () => {} }, { budget: spent.signal }), []);
  const entry = readQueue(config)[0]!;
  // The heartbeat moved, so the entry reads as waiting for its turn, not as held by a late watch.
  assert.notEqual(durableQueueCondition(config, entry, runner.now() + 16_000), 'WSTRZYMANE: opóźnienie watch');
  assert.deepEqual(await queueTick(ctx, memory.queue, { notify: async () => {} }, { budget: new AbortController().signal }), ['LATE-1']);
  await memory.queue.idle();
});
