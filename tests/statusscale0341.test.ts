import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { withPollCache } from '../src/core/poll-cache.ts';
import * as status from '../src/core/status.ts';
import type { StatusRow } from '../src/core/status.ts';
import { readTaskRecord } from '../src/core/taskstore.ts';
import type { TaskRecord } from '../src/core/taskstore.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

/*
 * STATUSSCALE0341 (release gate 0.27.20 on cbb9be1: "WATCH_LATENCY tick 2: 18074.2 ms", status collection 17.9 s, 14.3 s of it in 218
 * readdirSync calls at load1 41; prod 22.12 07:57: "dane sprzed 101 min – pominięty etap: status collection"): every sweep listed the
 * folder of every open task (interrupted-write scan) and read its write-error marker, the watch's status child (one process per pass)
 * started every pass with an empty closed-row cache, so each closed task was read again in every tick, and a sweep that ran past its
 * budget published nothing. Every scenario is deterministic: fake tmux, an already aborted budget, no wall-clock assertion.
 */
const scratch = useScratch();
const REPORT = 'Werdykt: PASS\n\nDone.\n<!-- agentctl:report-end -->\n';
/** fileVersion() does not trust a change younger than 100 ms (REL0272-RACY-VERSION); the fixtures wait past it once. */
const pastRacyWindow = () => new Promise(resolve => setTimeout(resolve, 150));

function world(name: string) {
  const config = makeConfig(scratch.sub(name));
  const tmux = new FakeTmux(config.session);
  // The clock is the real one: a closed row settles once its report is older than report.settle_s, by the runner's clock.
  const runner = new DiskRunner({ dryRun: false, respond: tmux.respond, startTime: Date.now() + 60_000 });
  return { config, tmux, ctx: new Context(runner, config, () => {}) };
}

/** The sync fs calls of `work` whose path lies inside `root`, by method. */
async function syncCalls<T>(root: string, work: () => Promise<T>): Promise<{ result: T; calls: Record<string, string[]> }> {
  const calls: Record<string, string[]> = {};
  const restore: (() => void)[] = [];
  const target = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of ['readdirSync', 'readFileSync', 'statSync', 'lstatSync', 'existsSync', 'openSync']) {
    const original = target[method]!;
    target[method] = function (this: unknown, ...args: unknown[]) {
      const file = String(args[0]);
      if (file.startsWith(root)) (calls[method] ??= []).push(file);
      return Reflect.apply(original, this, args);
    };
    restore.push(() => { target[method] = original; });
  }
  try { return { result: await work(), calls }; } finally { for (const undo of restore) undo(); }
}

const records = (config: ReturnType<typeof makeConfig>, windows: string[]): TaskRecord[] => windows.map(window => readTaskRecord(config, window)!);

it('STATUSSCALE0341: a status sweep lists the folder of an open task only when the folder changed', async () => {
  const { config, ctx } = world('listing');
  const windows: string[] = [];
  for (let i = 0; i < 30; i++) windows.push(seedTask(config, `GONE-${i}`).window);
  await pastRacyWindow();
  const options = { progress: false, archived: false, verifyWatchLoss: true, remoteCachedOnly: true };
  const first = await status.collectStatus(ctx, { ...options, records: { current: records(config, windows), archived: [] } });
  assert.equal(first.length, 30);
  await pastRacyWindow();
  const { result, calls } = await syncCalls(config.stateDir, () => status.collectStatus(ctx, { ...options, records: { current: records(config, windows), archived: [] } }));
  assert.equal(result.length, 30);
  const listed = (calls.readdirSync ?? []).filter(dir => path.dirname(dir) === config.stateDir);
  assert.deepEqual(listed, [], `30 unchanged task folders were listed again: ${listed.length}`);
  const markers = (calls.readFileSync ?? []).filter(file => file.endsWith('.write-error.json'));
  assert.deepEqual(markers, [], 'absent write-error markers were read again');
  // A new interrupted temporary from a dead process changes the folder: the next sweep sees it (needs-attention, old TASK.md kept).
  const folder = path.dirname(path.join(config.stateDir, windows[0]!, 'TASK.md'));
  fs.writeFileSync(path.join(folder, '.TASK.md.999999999.0000.tmp'), 'partial');
  const after = await status.collectStatus(ctx, { ...options, records: { current: records(config, windows), archived: [] } });
  const hint = after.find(row => row.windowName === windows[0])?.hint ?? '';
  assert.match(hint, /interrupted atomic write from dead PID 999999999/);
});

it('STATUSSCALE0341: the watch status child keeps the settled rows of closed tasks between passes', async () => {
  const { config, ctx } = world('closed');
  const windows: string[] = [];
  for (let i = 0; i < 20; i++) {
    const record = seedTask(config, `DONE-${i}`, { closed: true, closedAt: new Date(Date.UTC(2026, 10, 1)).toISOString() });
    fs.mkdirSync(path.dirname(record.report), { recursive: true });
    fs.writeFileSync(record.report, REPORT);
    windows.push(record.window);
  }
  await pastRacyWindow();
  const cacheFile = path.join(config.stateDir, 'cache', 'watch-status.json');
  // One pass per child process: fresh record objects and a fresh closed-row cache backed by the persisted poll cache.
  const pass = (current = records(config, windows)) => withPollCache(cacheFile, () => status.collectStatus(ctx, {
    progress: false, archived: false, verifyWatchLoss: true, remoteCachedOnly: true, watchPanes: true,
    records: { current, archived: [] }, watchClosedRows: status.persistentClosedRows(config.stateDir),
  }));
  const first = await pass();
  const scanned = records(config, windows);
  assert.deepEqual([...new Set(first.map(row => row.state))], ['closed']);
  const { result, calls } = await syncCalls(config.stateDir, () => pass(scanned));
  assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify(first)), "the kept rows are the rows of the first pass (as the child sends them)");
  const taskReads = Object.values(calls).flat().filter(file => windows.some(window => file.startsWith(path.join(config.stateDir, window))));
  assert.deepEqual(taskReads, [], 'the folders of settled closed tasks were read again');
  // A changed header reads the task again.
  seedTask(config, 'DONE-3', { closed: true, closedAt: new Date(Date.UTC(2026, 10, 1)).toISOString(), cohort: 'C-1' });
  const changed = await pass();
  assert.equal(changed.find(row => row.windowName === 'done-3')?.cohort, 'C-1');
});

it('STATUSSCALE0341: a pass cut by its budget publishes every row: live windows read, the rest carried, and the next pass resumes at its cursor', async () => {
  const { config, tmux, ctx } = world('partial');
  const live = ['live-a', 'live-b'].map(name => {
    const window = tmux.add(name, 'Working (esc to interrupt)\n● Step one');
    return seedTask(config, name.toUpperCase(), { windowId: window.id }).window;
  });
  const gone: string[] = [];
  for (let i = 0; i < 60; i++) gone.push(seedTask(config, `GONE-${String(i).padStart(2, '0')}`).window);
  const all = [...live, ...gone].sort();
  const options = { progress: false, archived: false, verifyWatchLoss: true, remoteCachedOnly: true };
  const base = await status.collectStatus(ctx, { ...options, records: { current: records(config, all), archived: [] } });
  assert.equal(base.filter(row => gone.includes(row.windowName) && row.state !== 'report-ready').length, 60);
  // Every gone task now has its report; a live window went idle. Only what a pass reads shows it.
  for (const window of gone) {
    const record = readTaskRecord(config, window)!;
    fs.mkdirSync(path.dirname(record.report), { recursive: true });
    fs.writeFileSync(record.report, REPORT);
  }
  for (const window of tmux.windows) window.screen = 'Working (esc to interrupt)\n● Step two';
  const spent = AbortSignal.abort();
  let previous: StatusRow[] = base, cursor: string | undefined;
  const refreshed: string[][] = [];
  for (let pass = 0; pass < 3; pass++) {
    const rows = await status.collectStatus(ctx, { ...options, records: { current: records(config, all), archived: [] }, partial: { signal: spent, previous, cursor } });
    assert.deepEqual(rows.map(row => row.windowName), base.map(row => row.windowName), 'the rows keep the order of the tasks');
    for (const window of live) assert.match(rows.find(row => row.windowName === window)?.lastLine ?? '', /Step two/, `${window} is read in every pass`);
    refreshed.push(gone.filter(window => rows.find(row => row.windowName === window)?.state === 'report-ready'));
    const stats = status.statusCollectStats()!;
    assert.equal(stats.carried, 35, `pass ${pass}: 25 of the 60 gone tasks are read, the other rows are carried`);
    previous = rows;
    cursor = stats.cursor;
  }
  assert.deepEqual(refreshed.map(list => list.length), [25, 50, 60], 'each cut pass reads the next STATUS_CHUNK gone tasks');
  assert.deepEqual(refreshed[0], gone.slice(0, 25));
  assert.deepEqual(refreshed[1], gone.slice(0, 50));
});
