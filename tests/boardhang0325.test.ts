import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { it, type TestContext } from 'node:test';
import { runBoardApp } from '../src/board/app.ts';
import type { RefreshClock } from '../src/board/refresh-scheduler.ts';
import { Context } from '../src/core/context.ts';
import { describeQueue, readQueue, saveEntry, type QueueEntry } from '../src/core/queue.ts';
import { archiveDir } from '../src/core/taskstore.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();

/**
 * The production shape of BOARDHANG0325: many current and archived records whose worktrees the project links may point into, and
 * queued entries of a project with links. The board describes the queue on every refresh (every 2-5 s for hours).
 */
async function boardShape(name: string, records: number, queued: number) {
  const root = scratch.sub(name);
  const config = makeConfig(root, 'board: {window_title: false}\n');
  const deep = path.join(root, 'Volumes', 'work', 'worktrees');
  const repos = ['frontend', 'backend'].map(n => path.join(root, 'src', n));
  for (const repo of repos) fs.mkdirSync(path.join(repo, 'packages', 'core'), { recursive: true });
  fs.writeFileSync(path.join(repos[0]!, '.agentctl.yaml'), `links:\n  - {from: node_modules/@x/core, to: ${repos[1]}/packages/core}\n  - {from: vendor/shared, to: ${repos[1]}}\n`);
  fs.mkdirSync(archiveDir(config), { recursive: true });
  for (let i = 0; i < records; i++) {
    const task = `REC-${String(i).padStart(4, '0')}`;
    const repo = repos[i % repos.length]!;
    const worktree = path.join(deep, `${path.basename(repo)}-${task.toLowerCase()}`);
    if (i % 3 === 0) fs.mkdirSync(worktree, { recursive: true });
    const record = seedTask(config, task, { closed: i !== 0, repos: [{ path: repo, worktree }] });
    if (i >= records / 10) fs.renameSync(path.join(config.stateDir, record.window), path.join(archiveDir(config), record.window));
  }
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
  runner.exec = async () => ({ code: 0, stdout: '', stderr: '' });
  const ctx = new Context(runner, config, () => {});
  for (let q = 0; q < queued; q++) {
    await saveEntry(ctx, { seq: q + 1, order: q + 1, task: `QUEUED-${q}`, status: 'queued', priority: 'normal', agent: 'claude', model: 'opus', effort: 'high',
      after: ['REC-0000'], queuedAt: new Date(runner.now()).toISOString(),
      spec: `---\ntask: QUEUED-${q}\nagent: claude\nafter: [REC-0000]\nrepos: [{path: ${repos[0]}, worktree: ${deep}/queued-${q}}]\n---\nQueued.\n` });
  }
  return { config, ctx };
}

function count(t: TestContext, method: 'realpathSync' | 'openSync'): { calls: number } {
  const original = fs[method] as (...args: unknown[]) => unknown;
  const state = { calls: 0 };
  const wrapped = function (this: unknown, ...args: unknown[]) { state.calls++; return original.apply(this, args); };
  if (method === 'realpathSync') Object.assign(wrapped, { native: (fs.realpathSync as { native: unknown }).native });
  // Not t.mock.method: it records every call (with a stack) and that alone would grow the heap by GBs.
  Reflect.set(fs, method, wrapped);
  t.after(() => { Reflect.set(fs, method, original); });
  return state;
}

it('BOARDHANG0325-QUEUE: a board refresh describes queued specs without re-listing records or realpath-ing every worktree', async t => {
  const { config } = await boardShape('queue', 600, 12);
  const entries = readQueue(config);
  const first = describeQueue(config, entries, [], []);
  assert.equal(first.length, 12);
  const realpath = count(t, 'realpathSync'), opened = count(t, 'openSync');
  let longest = 0;
  const refreshes = 50;
  for (let i = 0; i < refreshes; i++) {
    const started = performance.now();
    const calls = realpath.calls;
    const views = describeQueue(config, readQueue(config), [], []);
    longest = Math.max(longest, performance.now() - started);
    // 0.27.15: each refresh listed all 600 records once per queued spec and realpath'ed every worktree once per project link (29184 calls).
    assert.ok(realpath.calls - calls <= 12, `refresh ${i}: ${realpath.calls - calls} realpath calls`);
    assert.deepEqual(views.map(v => v.condition.kind), first.map(v => v.condition.kind));
  }
  t.diagnostic(`per refresh: realpath ${realpath.calls / refreshes}, open ${opened.calls / refreshes}, longest ${longest.toFixed(1)} ms`);
  assert.ok(opened.calls / refreshes <= 2 * 12 + 10, `files opened per refresh: ${opened.calls / refreshes}`);
});

it('QUEUEVOLUME0326: queue descriptions report a missing worktree volume even when a project link cannot resolve', async () => {
  const root = scratch.sub('queue-volume');
  const config = makeConfig(root);
  const repo = path.join(root, 'repo');
  const mount = path.join(root, 'offline-volume');
  const project = path.join(repo, '.agentctl.yaml');
  fs.mkdirSync(repo);
  fs.writeFileSync(project, "links: [{from: vendor/shared, to: '{worktree:missing}'}]\n");
  config.worktreeRoot = path.join(mount, 'worktrees');
  config.worktreeMount = mount;
  const entry: QueueEntry = {
    seq: 1, order: 1, task: 'QUEUED-1', status: 'queued', priority: 'normal', agent: 'claude', model: 'opus', effort: 'high',
    after: [], queuedAt: new Date().toISOString(),
    spec: `---\ntask: QUEUED-1\nagent: claude\nrepos: [{path: ${repo}}]\n---\nQueued.\n`,
  };
  const now = Date.now();
  assert.match(describeQueue(config, [entry], [], [], now)[0]!.condition.text, /volume missing:.*offline-volume/);
  fs.writeFileSync(project, `worktrees: {root: ${root}/mounted}\nlinks: []\n`);
  assert.doesNotMatch(describeQueue(config, [entry], [], [], now)[0]!.condition.text, /volume missing/);
});

/** Every JS deadline (board, scheduler, Ink throttle) runs on this clock. */
class Clock implements RefreshClock {
  now = Date.now();
  timers = new Map<object, { at: number; callback: () => void; interval: number }>();
  set(callback: () => void, delay: number, interval = 0): object {
    const id = { unref() { return this; }, ref() { return this; }, refresh() { return this; }, hasRef() { return false; } };
    this.timers.set(id, { at: this.now + delay, callback, interval });
    return id;
  }
  clear(id: unknown): void { this.timers.delete(id as object); }
  advance(ms: number): void {
    this.now += ms;
    for (const [id, timer] of [...this.timers]) if (timer.at <= this.now && this.timers.has(id)) {
      this.timers.delete(id);
      if (timer.interval) this.timers.set(id, { ...timer, at: this.now + timer.interval });
      timer.callback();
    }
  }
  advanceToNext(limit: number): void {
    let next = Infinity;
    for (const timer of this.timers.values()) next = Math.min(next, timer.at);
    if (next <= limit) this.advance(Math.max(0, next - this.now));
  }
}
class Terminal extends EventEmitter {
  columns = 120; rows = 30; isTTY = true; frame = '';
  write(chunk: string, ...args: unknown[]): boolean {
    if (String(chunk).includes('\n')) this.frame = String(chunk);
    (args.find(a => typeof a === 'function') as (() => void) | undefined)?.();
    return true;
  }
}
class Keyboard extends PassThrough {
  isTTY = true;
  setRawMode(): this { return this; }
  ref(): this { return this; }
  unref(): this { return this; }
}
const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
function patch<T extends object, K extends keyof T>(t: TestContext, target: T, key: K, value: T[K]): void {
  const original = target[key];
  Reflect.set(target, key, value);
  t.after(() => { Reflect.set(target, key, original); });
}

it('BOARDHANG0325-SOAK: 1500 board refreshes with resizes, clock jumps and keys keep keys answered and per-refresh work flat', { timeout: 30 * 60_000 }, async t => {
  const { config, ctx } = await boardShape('soak', 300, 6);
  const clock = new Clock();
  // Plain replacements, not t.mock.method: a mock keeps every call and would itself grow the heap.
  patch(t, globalThis, 'setTimeout', ((fn: () => void, ms = 0) => clock.set(fn, ms)) as never);
  patch(t, globalThis, 'clearTimeout', ((id: unknown) => clock.clear(id)) as never);
  patch(t, globalThis, 'setInterval', ((fn: () => void, ms = 0) => clock.set(fn, ms, ms)) as never);
  patch(t, globalThis, 'clearInterval', ((id: unknown) => clock.clear(id)) as never);
  patch(t, Date, 'now', () => clock.now);
  patch(t, ctx.runner, 'now', () => clock.now);
  const realpath = count(t, 'realpathSync');
  const term = new Terminal(), keys = new Keyboard(), stop = new AbortController();
  let ticks = 0, longest = 0, warm = 0;
  const done = runBoardApp(ctx, false, { stdout: term as unknown as NodeJS.WriteStream, stdin: keys as unknown as NodeJS.ReadStream, signal: stop.signal }, undefined, {
    clock, now: () => clock.now, refreshed: (_entries, ms) => { ticks++; if (ticks > 2) longest = Math.max(longest, ms); },
  });
  // Virtual time moves only once the app has had its event-loop turns (stdin, Ink, React scheduler): jumping first measured whichever timer
  // happened to be pending (Ink's 34 ms throttle or the 2 s refresh), so a key answered at once was sometimes seen 2000 virtual ms late.
  const settle = async (check: () => boolean) => {
    const limit = clock.now + 10_000;
    while (!check()) {
      for (let idle = 0; idle < 20 && !check(); idle++) await turn();
      if (!check()) { clock.advanceToNext(limit); await turn(); }
    }
  };
  const listeners = () => ([process, term, keys] as EventEmitter[]).reduce((sum, e) => sum + e.eventNames().reduce((n, ev) => n + e.listenerCount(ev), 0), 0);
  const samples: { refresh: number; timers: number; listeners: number; heapMb: number; realpath: number; keyMs: number }[] = [];
  try {
    await settle(() => ticks >= 2);
    warm = realpath.calls;
    for (let refresh = 1; refresh <= 1500; refresh++) {
      const before = ticks, calls = realpath.calls;
      if (refresh % 50 === 0) { term.columns = refresh % 100 ? 100 : 140; term.rows = refresh % 100 ? 28 : 40; term.emit('resize'); }
      if (refresh % 125 === 0) clock.advance(30 * 60_000); // a laptop asleep for half an hour
      await settle(() => ticks > before);
      // 0.27.15: every refresh re-listed the 300 records and realpath'ed their worktrees once per queued spec and project link.
      assert.ok(realpath.calls - calls <= 400 || refresh % 60 === 0, `refresh ${refresh}: ${realpath.calls - calls} realpath calls`);
      if (refresh % 250 === 0) {
        const keyAt = clock.now;
        keys.write('?');
        await settle(() => term.frame.includes('Press any other key'));
        const keyMs = clock.now - keyAt;
        keys.write('x');
        await settle(() => !term.frame.includes('Press any other key'));
        (globalThis as { gc?: () => void }).gc?.();
        samples.push({ refresh, timers: clock.timers.size, listeners: listeners(), heapMb: Math.round(process.memoryUsage().heapUsed / 1e6), realpath: realpath.calls - warm, keyMs });
      }
    }
  } finally {
    stop.abort();
    await done;
  }
  t.diagnostic(`samples ${JSON.stringify(samples)}; longest refresh ${longest.toFixed(1)} ms`);
  const first = samples[0]!;
  for (const sample of samples.slice(1)) {
    assert.ok(sample.timers <= first.timers + 2, `timers grew: ${JSON.stringify(samples)}`);
    assert.ok(sample.listeners <= first.listeners + 2, `listeners grew: ${JSON.stringify(samples)}`);
    assert.ok(sample.keyMs <= 50, `a key rendered after ${sample.keyMs} virtual ms`);
  }
  // Placement resolves only the worktree and affinity fields; it does not scan project link ownership.
  assert.ok(samples.at(-1)!.realpath / 1500 <= 60, `realpath per refresh ${samples.at(-1)!.realpath / 1500}`);
});
