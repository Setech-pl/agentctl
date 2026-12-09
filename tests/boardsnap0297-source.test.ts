import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { BoardSource, COLLECT_MIN_MS } from '../src/board/snapshot-source.ts';
import { RefreshScheduler } from '../src/board/refresh-scheduler.ts';
import type { RefreshClock } from '../src/board/refresh-scheduler.ts';
import { boardColumns, loadBoard, ProgressCache, rowCells } from '../src/core/board.ts';
import { collectStatus } from '../src/core/status.ts';
import { archiveDir, taskDir } from '../src/core/taskstore.ts';
import type { TaskRecord } from '../src/core/taskstore.ts';
import { FakeTmux, makeConfig, makeContext, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();

async function fixture(name: string, opts: { repos?: boolean } = {}) {
  const config = makeConfig(scratch.sub(name));
  const tmux = new FakeTmux();
  const records: TaskRecord[] = [];
  for (const task of ['SRC-1', 'SRC-2', 'SRC-3']) {
    const worktree = scratch.sub(`${name}-${task}`);
    fs.mkdirSync(path.join(worktree, '.git'), { recursive: true });
    for (const file of ['HEAD', 'index']) fs.writeFileSync(path.join(worktree, '.git', file), file);
    records.push(seedTask(config, task, opts.repos === false ? {} : { repos: [{ path: worktree, worktree, branch: 'b' }] }));
    tmux.add(task.toLowerCase(), `● Working on ${task}\n  esc to interrupt\n`);
  }
  const { ctx, runner } = makeContext(config, { respond: tmux.respond });
  const rows = await collectStatus(ctx, { archived: false, progress: false });
  const publish = (at = runner.now()) => fs.writeFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'), JSON.stringify({ version: 1, at, rows, live: [] }));
  publish();
  return { config, ctx, runner, tmux, records, rows, publish };
}

it('BOARDSNAP0297: the selected row\'s Git detail loads once until its files change; other rows never ask Git', async () => {
  const f = await fixture('detail');
  const asked: string[] = [];
  const source = new BoardSource({ progress: async (_runner, repos) => { asked.push(repos[0]!.worktree); return { commits: 1, files: 2, text: '1c 2f', repos: [] }; } });
  const cache = new ProgressCache();
  for (let n = 0; n < 3; n++) await source.load(f.ctx, cache, { selected: 'SRC-1' });
  assert.equal(source.stats.detailLoads, 1);
  assert.equal(source.stats.collections, 0);
  const index = path.join(f.records[0]!.repos[0]!.worktree, '.git', 'index');
  fs.writeFileSync(index, 'staged change');
  const changed = await source.load(f.ctx, cache, { selected: 'SRC-1' });
  await source.load(f.ctx, cache, { selected: 'SRC-1' });
  assert.equal(source.stats.detailLoads, 2, 'reloaded once after the index changed');
  assert.equal(changed.snap.rows.find(r => r.task === 'SRC-1')?.progress?.text, '1c 2f');
  await source.load(f.ctx, cache, { selected: 'SRC-2' });
  const back = await source.load(f.ctx, cache, { selected: 'SRC-1' });
  assert.equal(source.stats.detailLoads, 3, 'SRC-2 once, SRC-1 still cached');
  assert.equal(back.snap.rows.find(r => r.task === 'SRC-2')?.progress?.text, '1c 2f', 'a row keeps the progress last loaded for it');
  assert.equal(back.snap.rows.find(r => r.task === 'SRC-3')?.progress, null, 'a never selected row has none');
  assert.equal(new Set(asked).size, 2);
});

it('BOARDSNAP0297: tokens and plans come from the usage snapshot; a close shows before the next watch snapshot', async () => {
  const f = await fixture('overlay', { repos: false });
  const bucket = { input: 1000, output: 500, cacheRead: 9000, cacheWrite: 250 };
  const plans = { claude: { kind: 'unknown' } };
  fs.writeFileSync(path.join(f.config.stateDir, 'usage-snapshot.json'), JSON.stringify({ version: 1, at: f.runner.now(), collectMs: 1, providers: ['claude'], horizonDay: '2020-01-01', plans,
    tasks: [{ task: 'SRC-2', agent: 'claude', model: 'opus', sessions: 1, buckets: { '2026-12-01|opus': bucket, '2026-12-02|opus': bucket } }] }));
  const source = new BoardSource({ progress: async () => assert.fail('no Git without repos') });
  const first = await source.load(f.ctx, new ProgressCache(), { selected: 'SRC-1' });
  assert.equal(first.snap.rows.find(r => r.task === 'SRC-2')?.tokens?.fresh, 3500);
  assert.equal(first.snap.rows.find(r => r.task === 'SRC-1')?.tokens, null);
  assert.deepEqual(first.snap.plans, plans);
  seedTask(f.config, 'SRC-3', { ...f.records[2]!, closed: true, closedAt: '2026-12-08T10:00:00.000Z' });
  const after = await source.load(f.ctx, new ProgressCache(), { selected: 'SRC-1' });
  const closed = after.snap.rows.find(r => r.task === 'SRC-3')!;
  assert.deepEqual([closed.closed, closed.state, closed.hidden], [true, 'closed', true]);
  assert.equal(source.stats.collections, 0);
});

it('BOARDSNAP0297: archive history is counted from the records and listed (one archive collection) only with the closed section open', async () => {
  const f = await fixture('archive', { repos: false });
  const old = seedTask(f.config, 'OLD-1', { closed: true });
  fs.mkdirSync(archiveDir(f.config), { recursive: true });
  fs.renameSync(taskDir(f.config, old.window), path.join(archiveDir(f.config), old.window));
  let archiveCollections = 0;
  const source = new BoardSource({ collectArchive: async (ctx, records) => { archiveCollections++; return collectStatus(ctx, { records: { current: [], archived: records }, archived: true, orphans: false, progress: false, cachedOnly: true }); } });
  const collapsed = await source.load(f.ctx, new ProgressCache(), { selected: null });
  assert.equal(collapsed.archivedHidden, 1);
  assert.equal(collapsed.snap.rows.some(r => r.task === 'OLD-1'), false);
  for (let n = 0; n < 3; n++) {
    const open = await source.load(f.ctx, new ProgressCache(), { selected: null, deepClosed: true });
    assert.equal(open.archivedHidden, 0);
    assert.equal(open.snap.rows.find(r => r.task === 'OLD-1')?.archived, true);
  }
  assert.equal(archiveCollections, 1);
  assert.equal(source.stats.collections, 0);
});

it('BOARDSNAP0297: rows and preview from the watch snapshot look like the ones the collecting board drew', async () => {
  const f = await fixture('parity', { repos: false });
  const source = new BoardSource();
  const fromWatch = (await source.load(f.ctx, new ProgressCache(), { selected: 'SRC-2' })).snap;
  const collected = await loadBoard(f.ctx, 'SRC-2', new ProgressCache());
  const cols = boardColumns(140);
  const cells = (rows: typeof collected.rows) => rows.map(r => rowCells({ ...r, duration: '-' }, r.task === 'SRC-2', cols).map(c => c.text).join('|'));
  assert.deepEqual(cells(fromWatch.rows), cells(collected.rows));
  assert.deepEqual(fromWatch.preview, collected.preview);
  assert.deepEqual([fromWatch.queue, fromWatch.resumable, fromWatch.manager, fromWatch.banners], [collected.queue, collected.resumable, collected.manager, collected.banners]);
});

it('BOARDSNAP0297: marking dirty never starts a reload while one is armed; reloads stay at the paced cadence', async () => {
  const timers: { at: number; fn: () => void }[] = [];
  let now = 0;
  const clock: RefreshClock = { set: (fn, delay) => { const t = { at: now + delay, fn }; timers.push(t); return t; }, clear: (t) => { const i = timers.indexOf(t as never); if (i >= 0) timers.splice(i, 1); } };
  let reloads = 0;
  const scheduler = new RefreshScheduler(async () => { reloads++; }, () => 2000, () => {}, clock);
  scheduler.start();
  await new Promise(resolve => setImmediate(resolve));
  for (let ms = 0; ms < 10_000; ms += 10) {
    scheduler.markDirty();
    now += 10;
    for (const t of timers.filter(t => t.at <= now)) { timers.splice(timers.indexOf(t), 1); t.fn(); }
    await new Promise(resolve => setImmediate(resolve));
  }
  scheduler.stop();
  assert.equal(scheduler.dirtyMarks, 1000);
  assert.equal(reloads, 1 + Math.ceil(10_000 / 2000), 'the start plus one reload per 2 s (t = 2 … 10 s), none for the 1000 marks');
});

it('BOARDSNAP0297: a stale snapshot gets one collection at start, then at most one per board action every 30 s; timers never collect', async t => {
  const f = await fixture('stale-limit', { repos: false });
  let now = f.runner.now();
  t.mock.method(f.runner, 'now', () => now);
  f.publish(now - 200_000);
  const source = new BoardSource();
  const cache = new ProgressCache();
  const sources: string[] = [];
  const load = async (manual = false) => { sources.push((await source.load(f.ctx, cache, { selected: null, manual })).source); };
  await load();
  for (let n = 0; n < 5; n++) { now += 2000; await load(); }
  assert.equal(source.stats.collections, 1, 'timer reloads never collect');
  await load(true);
  await load(true);
  assert.equal(source.stats.collections, 2, 'the second action within 30 s does not collect');
  now += COLLECT_MIN_MS;
  await load(true);
  assert.equal(source.stats.collections, 3);
  assert.deepEqual([...new Set(sources)], ['collected']);
});
