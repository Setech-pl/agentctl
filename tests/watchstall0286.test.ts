import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { autoGcIdle, hostAutoGc, kickAutoGc } from '../src/core/auto-gc.ts';
import { Context } from '../src/core/context.ts';
import { readJournal } from '../src/core/journal.ts';
import { WatchMemory, watchTick } from '../src/core/watch.ts';
import { superviseWatch } from '../src/core/watch-supervisor.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
const notifier = {notify: async () => {}};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return {promise, resolve};
}

it('WATCHSTALL0286: publish on budget with 2500 tasks and blocked Git and du', async () => {
  const config = makeConfig(scratch.sub('large-watch'), 'watch: {interval: 1}\n');
  for (let i = 0; i < 2500; i++) seedTask(config, `SCALE-${i}`, {closed: true});
  const git = deferred(), du = deferred(), bothProbesStarted = deferred();
  const runner = new DiskRunner({dryRun: false, respond: new FakeTmux().respond});
  const exec = runner.exec.bind(runner);
  let probes = 0;
  runner.exec = async (command, args, options) => {
    if (command !== 'git' && command !== 'du') return exec(command, args, options);
    if (++probes === 2) bothProbesStarted.resolve();
    await (command === 'git' ? git.promise : du.promise);
    return {code: 0, stdout: '', stderr: ''};
  };
  const ctx = new Context(runner, config, () => {});
  // A complete earlier snapshot is what the short interval budget protects: the heartbeat keeps its rows, queue and capacity (STATUSJSON0288).
  fs.mkdirSync(config.stateDir, {recursive: true});
  fs.writeFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'), JSON.stringify({version: 1, at: runner.now(), rows: [], queue: [], capacity: {providers: []}}));
  const memory = new WatchMemory(async (name, work) => {
    if (name === 'status collection') {
      assert.equal((await memory.inventory(ctx)).all.length, 2500);
      await Promise.all([runner.exec('git', ['status']), runner.exec('du', ['-sk', config.cache])]);
    }
    return work();
  });
  let elapsed = 0;
  const deadlines = new Map<number, () => void>();
  const tick = watchTick(ctx, memory, notifier, {backgroundStarts: true, stepClock: {
    now: () => elapsed,
    schedule(expire, delay) {
      deadlines.set(delay, expire);
      return () => { if (deadlines.get(delay) === expire) deadlines.delete(delay); };
    },
  }});
  try {
    await bothProbesStarted.promise;
    const expire = deadlines.get(750);
    assert.ok(expire, 'publication must have one deadline independent of the status and maintenance budgets');
    elapsed = 750;
    expire();
    await tick;
    const snapshot = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'), 'utf8'));
    assert.equal(snapshot.degraded, 'status collection');
    assert.equal(snapshot.degraded_at, runner.now());
    assert.ok(elapsed < 2 * config.watch.interval * 1000);
  } finally {
    git.resolve();
    du.resolve();
    await tick;
    await Promise.allSettled(memory.maintenance);
    memory.launchHealth.close();
    memory.archive.close();
  }
});

it('STATUSJSON0288: the first sweep is not cut at interval * 750 ms and publishes a complete snapshot', async () => {
  const config = makeConfig(scratch.sub('cold-watch'), 'watch: {interval: 1}\n');
  seedTask(config, 'COLD-ROW', {closed: true});
  const runner = new DiskRunner({dryRun: false, respond: new FakeTmux().respond});
  const ctx = new Context(runner, config, () => {});
  const gate = deferred();
  const memory = new WatchMemory(async (name, work) => {
    if (name === 'status collection') await gate.promise;
    return work();
  });
  const deadlines = new Map<number, () => void>();
  let elapsed = 0;
  const tick = watchTick(ctx, memory, notifier, {backgroundStarts: true, stepClock: {
    now: () => elapsed,
    schedule(expire, delay) {
      deadlines.set(delay, expire);
      return () => { if (deadlines.get(delay) === expire) deadlines.delete(delay); };
    },
  }});
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    // A loaded host takes longer than the interval budget for the first sweep; there is no complete snapshot to retain yet.
    const heartbeat = deadlines.get(750);
    elapsed = 750;
    heartbeat?.();
    gate.resolve();
    await tick;
    const snapshot = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'), 'utf8'));
    assert.equal(snapshot.degraded, undefined);
    assert.ok(snapshot.capacity && Array.isArray(snapshot.queue) && Array.isArray(snapshot.rows));
    assert.ok(snapshot.rows.some((row: {task: string}) => row.task === 'COLD-ROW'));
  } finally {
    gate.resolve();
    await tick;
    await Promise.allSettled(memory.maintenance);
    memory.launchHealth.close();
    memory.archive.close();
  }
});

it('SNAPSTARVE0288B: a stale complete snapshot does not starve the sweep behind the interval budget', async () => {
  const config = makeConfig(scratch.sub('starve-watch'), 'watch: {interval: 1}\n');
  seedTask(config, 'FRESH-ROW', {closed: true});
  const runner = new DiskRunner({dryRun: false, respond: new FakeTmux().respond});
  // An old complete snapshot exists, but it is far older than max(3 * interval, 10 s): the short budget would only re-publish it.
  fs.mkdirSync(config.stateDir, {recursive: true});
  fs.writeFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'),
    JSON.stringify({version: 1, at: runner.now() - 600_000, rows: [], queue: [], capacity: {providers: []}}));
  const ctx = new Context(runner, config, () => {});
  const gate = deferred();
  const memory = new WatchMemory(async (name, work) => {
    if (name === 'status collection') await gate.promise;
    return work();
  });
  const deadlines = new Map<number, () => void>();
  let elapsed = 0;
  const tick = watchTick(ctx, memory, notifier, {backgroundStarts: true, stepClock: {
    now: () => elapsed,
    schedule(expire, delay) {
      deadlines.set(delay, expire);
      return () => { if (deadlines.get(delay) === expire) deadlines.delete(delay); };
    },
  }});
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    // The sweep outlasts interval * 750 ms; with a stale snapshot only the full step budget may be armed for the cycle.
    const heartbeat = deadlines.get(750);
    elapsed = 750;
    heartbeat?.();
    gate.resolve();
    await tick;
    const snapshot = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'), 'utf8'));
    assert.equal(snapshot.degraded, undefined);
    assert.ok(snapshot.rows.some((row: {task: string}) => row.task === 'FRESH-ROW'));
  } finally {
    gate.resolve();
    await tick;
    await Promise.allSettled(memory.maintenance);
    memory.launchHealth.close();
    memory.archive.close();
  }
});

it('WATCHSTALL0286: the third worker starts in safe mode after two slow stall restarts', async () => {
  const config = makeConfig(scratch.sub('safe-watch'));
  const runner = new DiskRunner({dryRun: false});
  const ctx = new Context(runner, config, () => {});
  const stop = new AbortController();
  const modes: boolean[] = [];
  await superviseWatch(ctx, async mode => {
    modes.push(mode);
    if (modes.length === 3) stop.abort();
    await runner.sleep(631_000);
    return modes.length === 1 ? 'exit 75' : 'event loop unresponsive for 10 minutes';
  }, stop.signal);
  assert.deepEqual(modes, [false, false, true]);
  // The journal append runs independently of worker startup.
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(readJournal(config).some(event => /trybie awaryjnym/.test(event.text)));
});

it('WATCHSTALL0286: low-disk kicks reuse the persisted plan cooldown across watcher starts', async t => {
  const config = makeConfig(scratch.sub('auto-cooldown'), 'disk:\n  auto_gc: {enabled: true, dry_run: true, report_every: 1h}\n');
  const runner = new DiskRunner({dryRun: false});
  const ctx = new Context(runner, config, () => {});
  fs.mkdirSync(config.stateDir, {recursive: true});
  const volumes = [{path: config.stateDir, device: String(fs.statSync(config.stateDir).dev)}];
  let reads = 0;
  t.mock.method(fs.promises, 'statfs', async () => {
    reads++;
    return {bavail: 1, blocks: 1000, bsize: 1024 ** 3};
  });
  const plan = async () => {
    const unhost = hostAutoGc({});
    try { kickAutoGc(ctx, volumes, {watcher: true}); await autoGcIdle(); }
    finally { unhost(); }
  };
  await plan();
  assert.ok(reads > 0);
  const before = reads;
  await runner.sleep(301_000);
  await plan();
  assert.equal(reads, before, 'low disk stayed unchanged and must not start another scan');
  await runner.sleep(3600_000);
  await plan();
  assert.ok(reads > before);
});

it('watch maintenance subprocess returns a real disk sample and reaps a blocked Git probe', {timeout: 30_000}, async t => {
  const {watchMaintenance} = await import('../src/core/watch-maintenance.ts');
  const {RealRunner} = await import('../src/core/runner.ts');
  const root = scratch.sub('maintenance-worker');
  const config = makeConfig(root, 'gc: {after_integration: propose}\n');
  seedTask(config, 'PROBE-SLOW', {closed: true, repos: [{path: root, worktree: root}]});
  const ctx = new Context(new RealRunner(), config, () => {});
  const sample = await watchMaintenance(ctx, {kind: 'disk'}, 15_000);
  assert.equal(sample.worktreeCount, 1);
  const commands = path.join(root, 'commands');
  fs.mkdirSync(commands);
  fs.writeFileSync(path.join(commands, 'git'), '#!/bin/sh\nprintf "%s\\n" "$$" > "$WATCHSTALL_PID_FILE"\nexec /bin/sleep 120\n', {mode: 0o700});
  const marker = path.join(root, 'git.pid');
  const oldPath = process.env.PATH;
  process.env.PATH = `${commands}${path.delimiter}${oldPath ?? ''}`;
  process.env.WATCHSTALL_PID_FILE = marker;
  t.after(() => { process.env.PATH = oldPath; delete process.env.WATCHSTALL_PID_FILE; });
  const stop = new AbortController();
  const job = watchMaintenance(ctx, {kind: 'integration'}, 15_000, stop.signal);
  const stopped = assert.rejects(job, /interrupted/);
  try {
    for (let attempt = 0; attempt < 400 && !fs.existsSync(marker); attempt++) {
      await new Promise<void>(resolve => setTimeout(resolve, 25));
    }
    assert.ok(fs.existsSync(marker), 'the subprocess must have reached the slow Git probe');
  } finally { stop.abort(); }
  await stopped;
  const pid = Number(fs.readFileSync(marker, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 1);
  for (let attempt = 0; attempt < 80; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; throw error; }
    await new Promise<void>(resolve => setTimeout(resolve, 25));
  }
  assert.throws(() => process.kill(pid, 0), {code: 'ESRCH'});
});
