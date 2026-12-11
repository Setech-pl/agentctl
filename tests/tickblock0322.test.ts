import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { Context } from '../src/core/context.ts';
import { saveEntry } from '../src/core/queue.ts';
import { archiveDir, listTaskRecords, scanRecordsIn } from '../src/core/taskstore.ts';
import { WatchMemory, watchTick } from '../src/core/watch.ts';
import { watchSnapshotPath } from '../src/core/watch-snapshot.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
const notifier = { notify: async () => {} };

it('RECORD0323: a scan follows changes to a symlinked TASK.md target', async t => {
  const root = scratch.sub('record-symlink');
  const config = makeConfig(root);
  const record = seedTask(config, 'LINKED');
  const file = path.join(config.stateDir, record.window, 'TASK.md');
  const contents = fs.readFileSync(file, 'utf8');
  const target = path.join(root, 'target.md');
  fs.renameSync(file, target);
  fs.symlinkSync(target, file);
  const lstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', async (...args: Parameters<typeof lstat>) => {
    const stat = await lstat(...args);
    if (args[0] === file) Object.assign(stat, { ctimeNs: 123n });
    return stat;
  });
  assert.equal((await scanRecordsIn(config.stateDir, true))[0]?.task, 'LINKED');
  fs.writeFileSync(target, contents.replace('\n---\n', '\nclosed: true\n---\n'));
  assert.equal((await scanRecordsIn(config.stateDir, true))[0]?.closed, true);
  assert.equal(listTaskRecords(config)[0]?.closed, true);
});

/**
 * The production shape of TICKBLOCK0322: many current and archived task records whose worktrees sit deep on an external volume,
 * projects with link configs, and queued entries that wait on a dependency (so every tick re-validates their specs).
 */
async function productionShape(name: string, records: number, worktrees: number, queued: number) {
  const root = scratch.sub(name);
  const config = makeConfig(root, 'watch: {interval: 1}\n');
  const deep = path.join(root, 'Volumes', 'Crucial', 'work', 'hems', 'worktrees');
  const repos = ['frontend', 'backend', 'infra'].map(n => path.join(root, 'src', n));
  for (const repo of repos) fs.mkdirSync(path.join(repo, 'packages', 'core'), { recursive: true });
  fs.writeFileSync(path.join(repos[0]!, '.agentctl.yaml'), `links:\n  - {from: node_modules/@hems/core, to: ${repos[1]}/packages/core}\n  - {from: node_modules/@hems/api, to: ${repos[1]}/packages/api}\n  - {from: vendor/shared, to: ${repos[2]}}\n`);
  fs.writeFileSync(path.join(repos[1]!, '.agentctl.yaml'), `links:\n  - {from: node_modules/@hems/ui, to: ${repos[0]}/packages/ui}\n`);
  fs.mkdirSync(archiveDir(config), { recursive: true });
  const current = Math.max(1, Math.round(records / 12));
  for (let i = 0; i < records; i++) {
    const task = `HEMS-${String(i).padStart(4, '0')}`;
    const repo = repos[i % repos.length]!;
    const worktree = path.join(deep, `${path.basename(repo)}-${task.toLowerCase()}`);
    if (i < worktrees) fs.mkdirSync(path.join(worktree, 'src', 'a'), { recursive: true });
    const record = seedTask(config, task, { closed: i !== 0, repos: [{ path: repo, worktree }],
      links: i % 10 === 0 ? [{ from: 'node_modules/@hems/core', to: `${repos[1]}/packages/core` }] : [] });
    if (i >= current) fs.renameSync(path.join(config.stateDir, record.window), path.join(archiveDir(config), record.window));
  }
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
  runner.exec = async () => ({ code: 0, stdout: '', stderr: '' });
  const ctx = new Context(runner, config, () => {});
  for (let q = 0; q < queued; q++) {
    await saveEntry(ctx, { seq: q + 1, order: q + 1, task: `QUEUED-${q}`, status: 'queued', priority: 'normal', agent: 'claude', model: 'opus', effort: 'high',
      after: ['HEMS-0000'], queuedAt: new Date(runner.now()).toISOString(),
      spec: `---\ntask: QUEUED-${q}\nagent: claude\nafter: [HEMS-0000]\nrepos: [{path: ${repos[0]}, worktree: ${deep}/queued-${q}}]\n---\nQueued.\n` });
  }
  // File versions are reusable once older than the racy window (file-version.ts).
  await new Promise(resolve => setTimeout(resolve, 150));
  return { config, ctx, runner };
}

/** Counts calls; past `limit` it fails fast (ENOENT), so the release before the fix ends quickly with a failed count instead of minutes. */
function counter<K extends 'realpathSync' | 'openSync'>(t: TestContext, method: K, limit: number, counts: (args: unknown[]) => boolean = () => true) {
  const original = fs[method] as (...args: unknown[]) => unknown;
  const state = { calls: 0 };
  const wrapped = function (this: unknown, ...args: unknown[]) {
    if (counts(args) && ++state.calls > limit) throw Object.assign(new Error(`ENOENT: fixture budget, ${method} ${String(args[0])}`), { code: 'ENOENT' });
    return original.apply(this, args);
  };
  if (method === 'realpathSync') Object.assign(wrapped, { native: (fs.realpathSync as { native: unknown }).native });
  t.mock.method(fs, method, wrapped as never);
  return state;
}

async function oneTick(ctx: Context, options: Parameters<typeof watchTick>[3] = {}) {
  const memory = new WatchMemory();
  try { await watchTick(ctx, memory, notifier, options); }
  finally {
    await Promise.allSettled(memory.maintenance);
    await memory.admission;
    memory.launchHealth.close();
    memory.archive.close();
  }
}

it('TICKBLOCK0322-LINKS: one watch tick resolves each path once, independent of queued specs × link references × records', async t => {
  const results: number[] = [];
  for (const [name, queued] of [['links-few', 2], ['links-many', 8]] as const) {
    const { ctx } = await productionShape(name, 360, 120, queued);
    const realpath = counter(t, 'realpathSync', 20_000);
    await oneTick(ctx);
    results.push(realpath.calls);
    t.mock.restoreAll();
  }
  const [few, many] = results as [number, number];
  // 0.27.14: every queued spec realpath'ed all 360 record worktrees (and their parents) per project link, several times per tick.
  assert.ok(many <= 2 * 360, `realpath calls per tick ${many} must stay within one resolution per known path`);
  assert.ok(many - few <= 60, `six more queued specs added ${many - few} realpath calls (${few} -> ${many})`);
});

it('TICKBLOCK0322-PUBLISH: with 1300 records a background tick publishes a complete snapshot and reads each TASK.md at most once', async t => {
  const { config, ctx, runner } = await productionShape('publish', 1300, 400, 13);
  fs.writeFileSync(watchSnapshotPath(config), JSON.stringify({ version: 1, at: runner.now() - 3_600_000, rows: [], queue: [], capacity: { providers: [] } }));
  const opened = counter(t, 'openSync', 3000, args => String(args[0]).endsWith(`${path.sep}TASK.md`));
  // A logical step clock: no budget expires, so the snapshot is complete only if the stages finish (not because of a cut).
  await oneTick(ctx, { backgroundStarts: true, stepClock: { now: () => 0, schedule: () => () => {} } });
  assert.ok(opened.calls <= 1300 + 200, `TASK.md opened ${opened.calls} times in one tick; each unchanged record must be parsed at most once`);
  const snapshot = JSON.parse(fs.readFileSync(watchSnapshotPath(config), 'utf8'));
  assert.equal(snapshot.degraded, undefined, `snapshot degraded: ${snapshot.degraded}`);
  assert.equal(snapshot.at, runner.now());
  assert.equal(snapshot.queue.length, 13);
});
