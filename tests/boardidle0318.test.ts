import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { it } from 'node:test';
import { runBoardApp } from '../src/board/app.ts';
import type { RefreshClock } from '../src/board/refresh-scheduler.ts';
import { collectStatus, statusCollectStats } from '../src/core/status.ts';
import { liveWindows } from '../src/core/plan.ts';
import { FakeTmux, makeConfig, makeContext, seedTask, useScratch } from './helpers.ts';

/*
 * BOARDIDLE0318 (prod 09.12 ~20:30, v0.27.12): a board outside tmux used 107.8% CPU and 520 MB RSS for 7 minutes while the watch was alive
 * but its data was stale (degraded snapshot republished, heartbeat every second). An idle board must do near-zero work: this drives the
 * real Ink board on a virtual clock for five idle minutes and counts renders, reloads, collections and file reads per second.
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
  columns = 140; rows = 40; isTTY = true; frames = 0;
  write(_chunk: string, ...args: unknown[]): boolean { this.frames++; (args.find(a => typeof a === 'function') as (() => void) | undefined)?.(); return true; }
}
class Keyboard extends PassThrough { isTTY = true; setRawMode(): this { return this; } ref(): this { return this; } unref(): this { return this; } }
const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

it('BOARDIDLE0318: an idle board with a stale but publishing watch does near-zero work per second', async t => {
  const realNow = Date.now;
  const clock = new Clock();
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms = 0) => clock.set(fn, ms));
  t.mock.method(globalThis, 'clearTimeout', (id: unknown) => clock.clear(id));
  t.mock.method(globalThis, 'setInterval', (fn: () => void, ms = 0) => clock.set(fn, ms, ms));
  t.mock.method(globalThis, 'clearInterval', (id: unknown) => clock.clear(id));
  t.mock.method(Date, 'now', () => clock.now);
  const config = makeConfig(scratch.sub('idle'), 'board: {window_title: false}\n');
  const tmux = new FakeTmux();
  for (let i = 0; i < 20; i++) {
    const record = seedTask(config, `IDLE-${String(i).padStart(2, '0')}`);
    tmux.add(record.window, 'Working (esc to interrupt)\n');
  }
  const { ctx, runner } = makeContext(config, { respond: tmux.respond });
  t.mock.method(runner, 'now', () => clock.now);
  const rows = await collectStatus(ctx, { archived: false, progress: false });
  const live = await liveWindows(ctx, rows);
  const snapshotFile = path.join(config.stateDir, 'mcp-state-snapshot.json'), heartbeatFile = path.join(config.stateDir, 'watch-heartbeat.json');
  const dataAt = clock.now - 30 * 60_000;
  // The incident: data 30 min old, the watch still republishing it as degraded and writing its step heartbeat.
  // Atomic replace, as the watch writes both files: a reader never sees a half-written file.
  const replace = (file: string, text: string) => { fs.writeFileSync(`${file}.tmp`, text); fs.renameSync(`${file}.tmp`, file); };
  const publish = () => replace(snapshotFile, JSON.stringify({ version: 1, at: dataAt, degraded: 'status collection', degraded_at: clock.now, rows, live }));
  const heartbeat = () => replace(heartbeatFile, JSON.stringify({ pid: 1, at: clock.now, skipped: { 'status collection': dataAt }, running: { 'status collection': dataAt } }));
  // The setup took real time: the virtual clock starts after it, so a file just written is never newer than "now".
  clock.now = Math.max(clock.now, realNow()) + 1000;
  publish(); heartbeat();
  const reads = new Map<string, number>();
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    const name = path.basename(String(args[0]));
    reads.set(name, (reads.get(name) ?? 0) + 1);
    return (readFileSync as (...a: unknown[]) => unknown)(...args);
  });
  let renders = 0, reloads = 0, collections = 0, lastStats = statusCollectStats();
  const term = new Terminal(), keys = new Keyboard();
  const done = runBoardApp(ctx, false, { stdout: term as unknown as NodeJS.WriteStream, stdin: keys as unknown as NodeJS.ReadStream }, undefined, {
    clock, now: () => clock.now,
    rendered: () => { renders++; },
    refreshed: () => { reloads++; const stats = statusCollectStats(); if (stats !== lastStats) { collections++; lastStats = stats; } },
  });
  for (let i = 0; i < 2000 && reloads === 0; i++) await turn();
  for (let n = 0; n < 50; n++) await turn();
  const start = { renders, reloads, collections, frames: term.frames, reads: new Map(reads) };
  const SECONDS = 300;
  try {
    for (let s = 1; s <= SECONDS; s++) {
      heartbeat();
      if (s % 15 === 0) publish();
      clock.advance(1000);
      for (let n = 0; n < 6; n++) await turn();
    }
    for (let n = 0; n < 50; n++) await turn();
  } finally {
    keys.write('q'); await turn(); clock.advance(100); await turn(); await done;
  }
  const delta = (name: string) => (reads.get(name) ?? 0) - (start.reads.get(name) ?? 0);
  const metrics = {
    startCollections: start.collections, collections: collections - start.collections, reloads: reloads - start.reloads,
    renders: renders - start.renders, frames: term.frames - start.frames, snapshotReads: delta('mcp-state-snapshot.json'),
    heartbeatReads: delta('watch-heartbeat.json'), packageReads: delta('package.json'), holdReads: delta('provider-holds.json'),
    allReads: [...reads.keys()].reduce((sum, name) => sum + delta(name), 0),
  };
  console.log(`BOARDIDLE_METRICS ${JSON.stringify(metrics)}`);
  assert.equal(start.collections, 0, 'a watch that publishes is trusted at start: no own collection (archive + tokens) by the board');
  assert.equal(metrics.collections, 0);
  // Unattended for 5 min the board reloads at its idle floor; each reload renders a bounded number of frames.
  assert.ok(metrics.reloads <= SECONDS / 2, `reloads ${metrics.reloads}`);
  assert.ok(metrics.renders <= 3 * metrics.reloads + SECONDS / 15 + 5, `renders ${metrics.renders} for ${metrics.reloads} reloads`);
  // The snapshot is parsed once per publication (20 in 5 min), not per frame or per heartbeat.
  assert.ok(metrics.snapshotReads <= SECONDS / 15 + 2, `snapshot reads ${metrics.snapshotReads}`);
  assert.equal(metrics.packageReads, 0, 'package.json is not read per frame');
  assert.ok(metrics.holdReads <= metrics.reloads + 1, `provider-holds reads ${metrics.holdReads} for ${metrics.reloads} reloads`);
  assert.ok(metrics.allReads / SECONDS <= 5, `file reads per second ${metrics.allReads / SECONDS}`);
});

it('BOARDDEAD0319: a frozen skipped step cannot hide the dead-watch banner', async t => {
  const clock = new Clock();
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms = 0) => clock.set(fn, ms));
  t.mock.method(globalThis, 'clearTimeout', (id: unknown) => clock.clear(id));
  const config = makeConfig(scratch.sub('dead'), 'board: {window_title: false}\n');
  const { ctx } = makeContext(config, { respond: new FakeTmux().respond });
  const at = ctx.runner.now() - 10 * 60_000;
  fs.mkdirSync(config.stateDir, { recursive: true });
  fs.writeFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'), JSON.stringify({ version: 1, at, rows: [] }));
  fs.writeFileSync(path.join(config.stateDir, 'watch-heartbeat.json'), JSON.stringify({ at, skipped: { 'status collection': at } }));

  const term = new Terminal(), keys = new Keyboard(), stop = new AbortController();
  let output = '';
  const write = term.write.bind(term);
  term.write = (chunk, ...args) => { output += chunk; return write(chunk, ...args); };
  const done = runBoardApp(ctx, false, { stdout: term as unknown as NodeJS.WriteStream, stdin: keys as unknown as NodeJS.ReadStream, signal: stop.signal }, undefined, { clock, now: () => clock.now });
  try {
    for (let n = 0; n < 100 && !/watch nie odpowiada|Watch: pominięty etap/.test(output); n++) {
      clock.advance(20);
      await turn();
    }
    assert.ok(output.includes('watch nie odpowiada od 10 min'), 'the board renders the age of the last publication');
  } finally {
    stop.abort();
    await turn();
    clock.advance(100);
    await done;
  }
});
