import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { it } from 'node:test';
import type { TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { runBoardApp } from '../src/board/app.ts';
import type { RefreshClock } from '../src/board/refresh-scheduler.ts';
import { BOARD_REFRESH_MS } from '../src/core/board.ts';
import { collectStatus, statusCollectStats } from '../src/core/status.ts';
import { liveWindows } from '../src/core/plan.ts';
import { FakeTmux, makeConfig, makeContext, seedTask, useScratch } from './helpers.ts';

/*
 * BOARDSNAP0297: the board was a second full status collector. Every agent event (event.json) queued an immediate reload every 500 ms,
 * and each reload ran collectStatus over current + archive and probed Git for every row. These scenarios drive the real Ink board on a
 * virtual clock and count reloads, collections and Git spawns. They only use APIs that existed before the fix, so the regression run
 * measures the old board with them.
 */

const scratch = useScratch();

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
}
class Terminal extends EventEmitter {
  columns = 140; rows = 40; isTTY = true; frames: string[] = [];
  write(chunk: string, ...args: unknown[]): boolean {
    this.frames.push(stripVTControlCharacters(String(chunk)));
    if (this.frames.length > 50) this.frames.shift();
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

interface Harness {
  clock: Clock; term: Terminal; keys: Keyboard; done: Promise<void>; config: ReturnType<typeof makeConfig>;
  windows: string[];
  counts: { reloads: number; collections: number; git: number };
  settle(): Promise<void>;
  stop(): Promise<void>;
}

/** 20 live tasks with a Git worktree each; the watch snapshot (fresh or `snapshotAgeMs` old) lists them. */
async function launch(t: TestContext, name: string, snapshotAgeMs: number): Promise<Harness> {
  const clock = new Clock();
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms = 0) => clock.set(fn, ms));
  t.mock.method(globalThis, 'clearTimeout', (id: unknown) => clock.clear(id));
  t.mock.method(globalThis, 'setInterval', (fn: () => void, ms = 0) => clock.set(fn, ms, ms));
  t.mock.method(globalThis, 'clearInterval', (id: unknown) => clock.clear(id));
  t.mock.method(Date, 'now', () => clock.now);
  const config = makeConfig(scratch.sub(name), 'board: {window_title: false}\n');
  const worktree = scratch.sub(`${name}-wt`);
  fs.mkdirSync(path.join(worktree, '.git'), { recursive: true });
  for (const file of ['HEAD', 'index']) fs.writeFileSync(path.join(worktree, '.git', file), file);
  const tmux = new FakeTmux();
  const windows: string[] = [];
  for (let i = 0; i < 20; i++) {
    const record = seedTask(config, `STORM-${String(i).padStart(2, '0')}`, { repos: [{ path: worktree, worktree, branch: 'storm' }] });
    tmux.add(record.window, 'Working (esc to interrupt)\n');
    windows.push(record.window);
  }
  const { ctx, runner } = makeContext(config, { respond: tmux.respond });
  t.mock.method(runner, 'now', () => clock.now);
  // The watch's own snapshot: the rows MCP status reads.
  const rows = await collectStatus(ctx, { archived: false, progress: false });
  fs.writeFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'), JSON.stringify({ version: 1, at: clock.now - snapshotAgeMs, rows, live: await liveWindows(ctx, rows) }));
  const counts = { reloads: 0, collections: 0, git: 0 };
  let lastStats = statusCollectStats();
  const exec = runner.exec.bind(runner);
  t.mock.method(runner, 'exec', async (...args: Parameters<typeof runner.exec>) => {
    if (args[0] === 'git') counts.git++;
    try { return await exec(...args); } finally { runner.queries.length = 0; runner.calls.length = 0; tmux.seen.length = 0; }
  });
  const term = new Terminal(), keys = new Keyboard();
  const done = runBoardApp(ctx, false, { stdout: term as unknown as NodeJS.WriteStream, stdin: keys as unknown as NodeJS.ReadStream }, undefined, {
    clock, now: () => clock.now,
    refreshed: () => {
      counts.reloads++;
      const stats = statusCollectStats();
      if (stats !== lastStats) { counts.collections++; lastStats = stats; }
    },
  });
  const drain = async (check: () => boolean): Promise<void> => {
    for (let i = 0; i < 200_000; i++) { if (check()) return; await turn(); }
    assert.fail('the board did not settle');
  };
  const settle = async (): Promise<void> => {
    await drain(() => counts.reloads > 0);
    // Settled: the next paced reload is armed (no load running).
    await drain(() => [...clock.timers.values()].some(timer => timer.at >= clock.now + 1000));
  };
  const stop = async (): Promise<void> => {
    keys.write('q'); await turn(); clock.advance(100); await turn(); await done;
    for (let n = 0; n < 5; n++) { clock.advance(100); await turn(); }
  };
  return { clock, term, keys, done, config, windows, counts, settle, stop };
}

/** 1000 event.json writes over 10 virtual seconds, spread over the 20 tasks; returns what the board did meanwhile. */
async function storm(h: Harness): Promise<{ reloads: number; collections: number; git: number }> {
  const before = { ...h.counts };
  for (let n = 0; n < 1000; n++) {
    fs.writeFileSync(path.join(h.config.stateDir, h.windows[n % 20]!, 'event.json'), JSON.stringify({ n }));
    h.clock.advance(10);
    await turn(); await turn();
  }
  // Let the last fs.watch deliveries and a running reload finish inside the window.
  for (let n = 0; n < 20; n++) await turn();
  return { reloads: h.counts.reloads - before.reloads, collections: h.counts.collections - before.collections, git: h.counts.git - before.git };
}

it('BOARDSNAP0297: an event storm with a fresh watch snapshot reloads at the paced cadence, never collects and never spawns Git', async t => {
  const h = await launch(t, 'fresh', 0);
  let measured: Awaited<ReturnType<typeof storm>>, initialGit = 0, tailGit = 0, tailCollections = 0;
  try {
    await h.settle();
    initialGit = h.counts.git;
    measured = await storm(h);
    // 30 more seconds of paced ticks (the snapshot is still fresh): Git progress expired every 10 s in the old board.
    const before = { ...h.counts };
    for (let n = 0; n < 30; n++) { h.clock.advance(1000); await turn(); await turn(); }
    for (let n = 0; n < 20; n++) await turn();
    tailGit = h.counts.git - before.git;
    tailCollections = h.counts.collections - before.collections;
  } finally { await h.stop(); }
  // After the board is gone: Ink patches the console while it runs.
  console.log(`BOARDSNAP_METRICS fresh ${JSON.stringify({ ...measured, initialGit, tailGit, tailCollections })}`);
  {
    assert.ok(initialGit > 0, 'the selected row\'s Git progress was loaded once at start');
    assert.equal(tailGit, 0, 'no Git spawn in the 30 s after the storm');
    assert.equal(tailCollections, 0, 'no collectStatus in the 30 s after the storm');
    assert.ok(measured.reloads <= Math.ceil(10_000 / BOARD_REFRESH_MS), `reloads ${measured.reloads} > ${Math.ceil(10_000 / BOARD_REFRESH_MS)}`);
    assert.equal(measured.collections, 0, 'no collectStatus while the snapshot is fresh');
    assert.equal(measured.git, 0, 'no Git spawn while the snapshot is fresh');
    assert.match(h.term.frames.join('\n'), /STORM-00/);
  }
});

it('BOARDSNAP0297: a stale watch snapshot shows the stale marker and never starts a collection loop', async t => {
  const h = await launch(t, 'stale', 200_000);
  let first = { ...h.counts }, measured: Awaited<ReturnType<typeof storm>>, later: number;
  try {
    await h.settle();
    first = { ...h.counts };
    measured = await storm(h);
    // A further minute of paced ticks: still no collection.
    for (let n = 0; n < 60; n++) { h.clock.advance(1000); await turn(); await turn(); }
    for (let n = 0; n < 20; n++) await turn();
    later = h.counts.collections - first.collections;
  } finally { await h.stop(); }
  console.log(`BOARDSNAP_METRICS stale ${JSON.stringify({ ...measured, startCollections: first.collections, collectionsAfterStart: later })}`);
  {
    assert.ok(first.collections <= 1, 'at most one collection at start');
    assert.equal(later, 0, 'no collection after the start while the snapshot stays stale');
    assert.ok(measured.reloads <= Math.ceil(10_000 / BOARD_REFRESH_MS), `reloads ${measured.reloads}`);
    assert.match(h.term.frames.join('\n'), /watch nie odpowiada od \d+ min/);
  }
});
