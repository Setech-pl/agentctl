import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { RealRunner, type ExecOptions, type ExecResult } from '../src/core/runner.ts';
import { readTaskRecord, renderTaskMd, taskFile } from '../src/core/taskstore.ts';
import { runWatch } from '../src/core/watch.ts';
import { makeConfig, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// fileVersion treats a change younger than 100 ms as racy (no reusable version): wait it out so the cache may answer.
const settled = () => pause(150);

/** Count opens of TASK.md files while `work` runs. */
async function headerOpens<T>(work: () => Promise<T> | T): Promise<{ result: T; opens: string[] }> {
  const opens: string[] = [];
  const sync = fs.openSync, promised = fs.promises.open;
  const note = (file: unknown) => { if (typeof file === 'string' && path.basename(file) === 'TASK.md') opens.push(file); };
  fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => { note(file); return Reflect.apply(sync, fs, [file, ...rest]); }) as typeof fs.openSync;
  fs.promises.open = ((file: fs.PathLike, ...rest: unknown[]) => { note(file); return Reflect.apply(promised, fs.promises, [file, ...rest]); }) as typeof fs.promises.open;
  try { return { result: await work(), opens }; }
  finally { fs.openSync = sync; fs.promises.open = promised; }
}

it('PERF0306: an unchanged TASK.md is not opened and parsed again; a rewrite is read on the next call', async () => {
  const config = makeConfig(scratch.sub('headers'));
  const record = seedTask(config, 'HDR-1');
  await settled();
  assert.equal(readTaskRecord(config, record.window)?.model, 'opus');
  const again = await headerOpens(() => readTaskRecord(config, record.window));
  assert.equal(again.result?.model, 'opus');
  assert.deepEqual(again.opens, [], 'an unchanged header is answered from its file identity');
  // Callers get a copy: annotating it does not change the next answer.
  again.result!.model = 'mutated-by-caller';
  assert.equal(readTaskRecord(config, record.window)?.model, 'opus');
  fs.writeFileSync(taskFile(config, record.window), renderTaskMd({ ...record, model: 'changed-by-another-process' }, 'Prompt'));
  assert.equal(readTaskRecord(config, record.window)?.model, 'changed-by-another-process', 'a racily recent change is read at once');
  await settled();
  assert.equal(readTaskRecord(config, record.window)?.model, 'changed-by-another-process', 'the settled version is read once');
  const changed = await headerOpens(() => readTaskRecord(config, record.window));
  assert.equal(changed.result?.model, 'changed-by-another-process');
  assert.deepEqual(changed.opens, []);
});

type Job = { kind: string; records?: { current: { task: string }[]; archived?: unknown[] }; snapshot?: unknown };

/** The watch's isolated path (a RealRunner) with recorded maintenance children, tmux and Git; nothing is spawned. */
class RecordingRunner extends RealRunner {
  readonly jobs: Job[] = [];
  windows: string[] = [];
  override async exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
    if (cmd === process.execPath) {
      const job = (JSON.parse(String(opts.input)) as { job: Job }).job;
      this.jobs.push(job);
      const at = new Date().toISOString();
      const snapshot = { version: 1, at: Date.now(), rows: [], queue: [], capacity: { disk: { volumes: [], worktreeBytes: null, level: 'ok', measuredAt: at } } };
      if (job.kind === 'status') return ok(JSON.stringify({ rows: [], ...(job.snapshot ? { snapshot } : {}) }));
      if (job.kind === 'snapshot') return ok(JSON.stringify(snapshot));
      if (job.kind === 'disk') return ok(JSON.stringify({ volumes: [], worktreeBytes: null, level: 'ok', measuredAt: at, freeMeasuredAt: at }));
      return ok('null');
    }
    if (cmd === 'tmux') {
      const verb = args.find(arg => !arg.startsWith('-') && arg !== 'perf');
      if (verb === 'list-windows') return ok(this.windows.map((name, i) => `@${i + 1}\t${name}\ttask\t0\t`).join('\n'));
      if (verb === 'capture-pane') return ok('❯ ');
      return ok();
    }
    return ok();
  }
}

it('PERF0306: watch hands its task inventory to maintenance children, starts no sizes child per tick and reads no unchanged header on warm ticks', { timeout: 60_000 }, async () => {
  const root = scratch.sub('watch');
  const config = makeConfig(root, 'watch: {interval: 1, window_icons: false}\n');
  const runner = new RecordingRunner();
  for (let i = 0; i < 4; i++) seedTask(config, `LIVE-${i}`, { windowId: `@${i + 1}` });
  for (let i = 0; i < 6; i++) seedTask(config, `DONE-${i}`, { closed: true });
  runner.windows = ['live-0', 'live-1', 'live-2', 'live-3'];
  await settled();
  const ctx = new Context(runner, config, () => {});
  ctx.fetch = async () => { throw Error('no network in tests'); };
  await runWatch(ctx, { notify: async () => undefined }, { insideTmux: false, backgroundStarts: true, maxTicks: 4 });
  const jobs = runner.jobs;
  const sizes = jobs.filter(job => job.kind === 'sizes');
  assert.ok(sizes.length <= 1, `one sizes child at most (nothing is due), got ${sizes.length}: ${jobs.map(job => job.kind).join(',')}`);
  const status = jobs.filter(job => job.kind === 'status');
  assert.ok(status.length >= 1);
  for (const job of [...status, ...jobs.filter(job => ['disk', 'sizes', 'integration'].includes(job.kind))]) {
    assert.ok(job.records, `${job.kind} gets the watcher's inventory instead of reading every TASK.md again`);
    assert.equal(job.records.current.length, 10);
  }
  assert.equal(jobs.filter(job => job.kind === 'snapshot').length, 0, 'the status child builds the snapshot of its rows: no second child per sample');
  // Warm ticks: every header is unchanged, so none is opened again (the first tick builds the index).
  const warm = await headerOpens(() => runWatch(ctx, { notify: async () => undefined }, { insideTmux: false, backgroundStarts: true, maxTicks: 3 }));
  const reopened = warm.opens.filter(file => file.startsWith(config.stateDir));
  assert.deepEqual(reopened, [], 'unchanged headers are not read again on warm ticks');
  // A change is visible on the next tick: another process closes a task.
  seedTask(config, 'LIVE-0', { windowId: '@1', closed: true });
  const before = runner.jobs.length;
  await runWatch(ctx, { notify: async () => undefined }, { insideTmux: false, backgroundStarts: true, maxTicks: 2 });
  const next = runner.jobs.slice(before).find(job => job.kind === 'status');
  assert.ok(next?.records, 'a status child ran');
  assert.equal((next.records.current.find(record => record.task === 'LIVE-0') as { closed?: boolean } | undefined)?.closed, true, 'the rewritten header reaches the next status child');
});
