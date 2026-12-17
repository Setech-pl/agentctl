import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { currentProcessStart, processIdentity } from '../src/core/file-lock.ts';
import { readJournal } from '../src/core/journal.ts';
import { commitQueueAdd, describeQueue, planQueueAdd, queueDir, queueTick, QueueMemory, readQueue, type QueueEntry } from '../src/core/queue.ts';
import { setupProgressFile } from '../src/core/setup-progress.ts';
import { splitSpecs } from '../src/core/spec.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

/*
 * SETUPLEAK0337 (prod 16.12 17:50–18:49, 0.27.19): 18 queued tasks showed "WSTRZYMANE: czeka na setup: 2/2" while the last setup event
 * was at 17:13. Both slots were held by "starting" entries whose holder PID was the live watch itself, with no start running there (a start
 * that ended without updating its entry, or one dropped by the watch's loop restart): `holderAlive(own PID)` is true, so nothing reclaimed
 * them until `agentctl watch --tmux --restart` gave the watch a new PID.
 */
const scratch = useScratch();

function fixture(name: string) {
  const root = scratch.sub(name);
  const config = makeConfig(root, 'capacity: {snapshot: false, codex_refresh: false}\nwatch: {interval: 15}\nqueue: {parallel_starts: 2, max_parallel_setups: 1}\nlimits: {claude: 5, codex: 5}\n');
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

/** What a leaked holder leaves: the entry says "starting" (setup phase in setup.json) and names its holder. */
function leak(config: ReturnType<typeof makeConfig>, task: string, holder: Partial<QueueEntry>): void {
  const entry = readQueue(config).find(e => e.task === task)!;
  const file = path.join(queueDir(config), `${String(entry.seq).padStart(4, '0')}-${entry.task}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...entry, status: 'starting', startingAt: '2026-12-16T17:13:00.000Z', ...holder }));
  const progress = setupProgressFile(config, task.toLowerCase());
  fs.mkdirSync(path.dirname(progress), { recursive: true });
  fs.writeFileSync(progress, JSON.stringify({ task, phase: 'setup', startedAt: '2026-12-16T17:13:00.000Z', stepAt: '2026-12-16T17:13:00.000Z', repo: 'repo', command: 'npm ci' }));
}

function liveProcess(t: { after: (fn: () => void) => void }): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  return new Promise(resolve => child.once('spawn', () => resolve(child.pid!)));
}

it('SETUPLEAK0337: a setup slot held by this live watch with no start running is reclaimed within one tick, with one event', async () => {
  const { root, config, runner, ctx } = fixture('own');
  await enqueue(ctx, root, ['LEAK-1', 'NEXT-1']);
  // The holder is this process, with its true start identity: only the start token tells that nothing runs it any more.
  leak(config, 'LEAK-1', { startingPid: process.pid, startingToken: 'start-that-ended', ...(currentProcessStart() ? { startingStart: currentProcessStart() } : {}) });
  assert.equal(describeQueue(config, readQueue(config), [], [], runner.now()).find(view => view.entry.task === 'NEXT-1')?.condition.kind, 'ready',
    'a stale holder no longer counts as a busy setup slot in the view');
  const memory = new QueueMemory();
  const began = await queueTick(ctx, memory, { notify: async () => {} });
  await memory.idle();
  assert.equal(began.length, 1, `one start in the freed slot within the same tick (began: ${began.join(', ')})`);
  const reclaimed = readJournal(config).filter(entry => entry.kind === 'setup-slot-reclaimed');
  assert.equal(reclaimed.length, 1, 'one event for the reconciliation');
  assert.match(reclaimed[0]!.text, /LEAK-1 \(PID \d+, ten watch, od 2026-12-16T17:13:00.000Z\)/);
  assert.ok(!readQueue(config).some(entry => entry.status === 'starting' && entry.startingToken === 'start-that-ended'));
  // A second tick finds nothing stale: no repeated event.
  await queueTick(ctx, memory, { notify: async () => {} });
  await memory.idle();
  assert.equal(readJournal(config).filter(entry => entry.kind === 'setup-slot-reclaimed').length, 1);
});

it('SETUPLEAK0337: a stale holder whose recovery cannot finish (its window stays) is announced once, and its slot stays free', async () => {
  const { root, config, ctx } = fixture('stuck');
  await enqueue(ctx, root, ['STUCK-1', 'NEXT-3']);
  leak(config, 'STUCK-1', { startingPid: process.pid, startingToken: 'start-that-ended', ...(currentProcessStart() ? { startingStart: currentProcessStart() } : {}) });
  // The interrupted start left its task record and a window that refuses to close, so recoverInterruptedStart leaves the entry "starting".
  seedTask(config, 'STUCK-1', { promptDelivery: 'launching' });
  const windows = ctx.tmux.windows.bind(ctx.tmux);
  ctx.tmux.windows = async () => [...await windows(), { id: '@99', name: 'stuck-1', plain: 'stuck-1' }];
  ctx.tmux.killWindow = async () => ({ code: 1, stdout: '', stderr: 'refused' });
  const memory = new QueueMemory();
  const began: string[] = [];
  for (let tick = 0; tick < 3; tick++) { began.push(...await queueTick(ctx, memory, { notify: async () => {} })); await memory.idle(); }
  assert.deepEqual(began, ['NEXT-3'], 'the stuck holder does not take the only setup slot');
  assert.equal(readJournal(config).filter(entry => entry.kind === 'setup-slot-reclaimed').length, 1, 'announced once, not every tick');
});

it('SETUPLEAK0337: a holder whose PID was reused by another process is stale; a live holder keeps its slot', async t => {
  const { root, config, runner, ctx } = fixture('reuse');
  await enqueue(ctx, root, ['REUSED-1', 'NEXT-2']);
  const pid = await liveProcess(t);
  leak(config, 'REUSED-1', { startingPid: pid, startingStart: 'start-of-the-killed-watch', startingToken: 'old-watch' });
  const views = () => describeQueue(config, readQueue(config), [], [], runner.now());
  assert.equal(views().find(view => view.entry.task === 'NEXT-2')?.condition.kind, 'ready');
  // The same PID with its real start identity is the live holder: its slot stays taken.
  leak(config, 'REUSED-1', { startingPid: pid, startingStart: processIdentity(pid)!.start, startingToken: 'live-other-process' });
  assert.match(views().find(view => view.entry.task === 'NEXT-2')?.condition.text ?? '', /czeka na setup: 1\/1/);
  const memory = new QueueMemory();
  assert.deepEqual(await queueTick(ctx, memory, { notify: async () => {} }), []);
  assert.equal(readJournal(config).filter(entry => entry.kind === 'setup-slot-reclaimed').length, 0);
  // The holder is gone (its PID now belongs to another process): the next tick frees the slot and starts.
  leak(config, 'REUSED-1', { startingPid: pid, startingStart: 'start-of-the-killed-watch', startingToken: 'old-watch' });
  assert.equal((await queueTick(ctx, memory, { notify: async () => {} })).length, 1);
  await memory.idle();
  assert.equal(readJournal(config).filter(entry => entry.kind === 'setup-slot-reclaimed').length, 1);
});
