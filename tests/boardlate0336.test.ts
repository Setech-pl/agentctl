import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { it } from 'node:test';
import { runBoardApp, BOARD_ABANDON_MS } from '../src/board/app.ts';
import type { RefreshClock } from '../src/board/refresh-scheduler.ts';
import { BoardSource } from '../src/board/snapshot-source.ts';
import type { BoardLoad } from '../src/board/snapshot-source.ts';
import { ProgressCache } from '../src/core/board.ts';
import type { BoardRow, BoardSnapshot } from '../src/core/board.ts';
import { makeConfig, makeContext, useScratch } from './helpers.ts';

const scratch = useScratch();

function row(task: string): BoardRow {
  return {
    task, agent: 'claude', model: 'opus', effort: 'high', requested: 'claude opus/high', effective: 'claude opus/high', switchedBy: null,
    state: 'working', window: 'alive', windowName: task.toLowerCase(), windowId: '@1', started: '2026-12-16 08:00', startedLocal: '2026-12-16 09:00',
    duration: '10m', report: 'missing', reportPath: `/r/${task}.md`, pulled: null, lastLine: '', progress: null, hint: null, question: null, pin: false,
    finished: false, hidden: false, hiddenBy: null, closed: false, closedAt: null, archived: false, cancelled: false, cancelledAt: null, cancelReason: null,
    cohort: null, supersededBy: null, continues: null, worktrees: [], collide: [],
  };
}
const snapshot = (task: string): BoardSnapshot => ({ rows: [row(task)], queue: [], preview: null, refreshedAt: '09:00:00' } as unknown as BoardSnapshot);
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const turns = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise<void>(resolve => setImmediate(resolve)); };

/** Virtual time for the refresh scheduler: timers fire only when the test advances it. */
function virtualClock() {
  let now = Date.now(), seq = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock: RefreshClock = {
    set: (callback, delay) => { const id = ++seq; timers.set(id, { at: now + delay, callback }); return id; },
    clear: timer => { timers.delete(timer as number); },
  };
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].callback();
      await turns(5);
    }
    now = end;
    await turns(5);
  };
  return { clock, advance, now: () => now };
}

class Terminal extends EventEmitter {
  columns = 120; rows = 30; isTTY = true;
  write(_chunk: string, ...args: unknown[]): boolean { (args.find(a => typeof a === 'function') as (() => void) | undefined)?.(); return true; }
}
class Keyboard extends PassThrough {
  isTTY = true;
  setRawMode(): this { return this; }
  ref(): this { return this; }
  unref(): this { return this; }
}

it('BOARDLATE0336: a board refresh abandoned while it hung and settling after a newer one does not repaint its older rows', async () => {
  const config = makeConfig(scratch.sub('app'), 'board: {window_title: false}\n');
  const { ctx } = makeContext(config, { dryRun: true });
  const v = virtualClock();
  const late = deferred<BoardLoad>();
  const selected: (string | null)[] = [];
  // The first load hangs (15.12: a child or statfs that did not return); every later one answers at once with the newer rows.
  class Source extends BoardSource {
    override load(_ctx: unknown, _cache: unknown, req: { selected: string | null }): Promise<BoardLoad> {
      selected.push(req.selected);
      return selected.length === 1 ? late.promise : Promise.resolve({ snap: snapshot('NEW-1'), source: 'watch', archivedHidden: 0 });
    }
  }
  let refreshed = 0;
  const stop = new AbortController();
  const done = runBoardApp(ctx, false, { stdout: new Terminal() as unknown as NodeJS.WriteStream, stdin: new Keyboard() as unknown as NodeJS.ReadStream, signal: stop.signal }, undefined, {
    clock: v.clock, now: v.now, source: new Source(), refreshed: () => { refreshed++; },
  });
  try {
    await turns();
    assert.equal(selected.length, 1);
    await v.advance(BOARD_ABANDON_MS);
    for (let i = 0; i < 60 && refreshed === 0; i++) await v.advance(1000);
    assert.equal(refreshed, 1, 'the newer refresh is shown after the hung one was abandoned');
    assert.equal(selected.at(-1), null);
    // The abandoned refresh settles now, with the rows it read a minute ago.
    late.resolve({ snap: snapshot('OLD-1'), source: 'watch', archivedHidden: 0 });
    await turns();
    assert.equal(refreshed, 1, 'the late result is not shown');
    const before = selected.length;
    for (let i = 0; i < 60 && selected.length === before; i++) await v.advance(1000);
    assert.equal(selected.at(-1), 'NEW-1', 'the board still stands on the newer rows (the late result did not replace them)');
  } finally {
    stop.abort();
    await done;
  }
});

it('BOARDLATE0336: a board collection that settles after a newer one does not replace the newer collection in the cache', async () => {
  const config = makeConfig(scratch.sub('source'), 'board: {window_title: false}\n');
  const { ctx } = makeContext(config, { dryRun: true });
  const first = deferred<BoardSnapshot>();
  let collections = 0;
  // No watch snapshot: the board collects by itself. The first collection hangs, the second answers at once.
  const source = new BoardSource({ collect: async () => (++collections === 1 ? first.promise : snapshot('NEW-1')) });
  const cache = new ProgressCache();
  const old = source.load(ctx, cache, { selected: null });
  await turns();
  const fresh = await source.load(ctx, cache, { selected: null });
  assert.deepEqual(fresh.snap.rows.map(r => r.task), ['NEW-1']);
  first.resolve(snapshot('OLD-1'));
  await old;
  const next = await source.load(ctx, cache, { selected: null });
  assert.equal(collections, 2, 'the third load reuses the cached collection');
  assert.deepEqual(next.snap.rows.map(r => r.task), ['NEW-1'], 'the cache keeps the newer collection');
});
