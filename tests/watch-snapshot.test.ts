import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { runDoctor } from '../src/core/doctor.ts';
import { collectDisk } from '../src/core/disk.ts';
import { MCP_TOOLS, publishDegradedMcpSnapshot, publishMcpSnapshot } from '../src/core/mcp-tools.ts';
import { snapshotRecords, TaskRecordIndex } from '../src/core/taskstore.ts';
import { runWatch, WatchMemory, watchLogPath, watchTick } from '../src/core/watch.ts';
import { watchHeartbeatPath, watchStepWarning } from '../src/core/watch-snapshot.ts';
import { windowDir } from '../src/core/stable-cwd.ts';
import { automaticProviderHold } from '../src/core/provider-hold.ts';
import { saveEntry } from '../src/core/queue.ts';
import { boardBanners } from '../src/core/status-banners.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise, resolve};
}

const diskStats = (free: number) => ({ bavail: free, blocks: 1000, bsize: 1024 ** 3 });
const snapshotFile = (ctx: Context) => path.join(ctx.config.stateDir, 'mcp-state-snapshot.json');

it('REL0272-HEADER-PIPELINE: a slow early header does not delay reading the remaining inventory', async t => {
  const config = makeConfig(scratch.sub('header-pipeline'));
  for (let i = 0; i < 110; i++) seedTask(config, `PIPE-${String(i).padStart(3, '0')}`);
  const entered = deferred<void>(), held = deferred<void>();
  let openedLast = false;
  t.mock.method(fs.promises, 'lstat', async (file: fs.PathLike) => fs.lstatSync(file, {bigint: true}));
  t.mock.method(fs.promises, 'open', async (file: string) => {
    const task = path.basename(path.dirname(file));
    if (task === 'pipe-000') {
      entered.resolve();
      await held.promise;
    }
    if (task === 'pipe-109') openedLast = true;
    const contents = fs.readFileSync(file);
    let offset = 0;
    return {async read(buffer: Buffer) {
      const bytesRead = contents.copy(buffer, 0, offset);
      offset += bytesRead;
      return {bytesRead, buffer};
    }, async close() {}};
  });
  const reading = snapshotRecords(config, true);
  try {
    await entered.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(openedLast, 'an early stalled header held an entire batch open');
  } finally {
    held.resolve();
    assert.equal((await reading).current.length, 110);
  }
});

it('REL0272-INDEX-ROOT-WRITES: snapshot and progress writes do not recheck unchanged active tasks', async t => {
  const config = makeConfig(scratch.sub('index-root-writes'));
  for (let i = 0; i < 4; i++) seedTask(config, `INDEX-${i}`);
  const index = new TaskRecordIndex();
  t.after(() => index.close());
  const watch = fs.watch;
  t.mock.method(fs, 'watch', (file: fs.PathLike) => watch(file));
  const stat = fs.promises.stat;
  let version = 1n;
  t.mock.method(fs.promises, 'stat', async (file: fs.PathLike) => {
    const meta = await stat(file, {bigint: true});
    if (file === config.stateDir) meta.ctimeNs = version;
    return meta;
  });
  assert.equal((await index.current(config, 0)).length, 4);
  fs.writeFileSync(path.join(config.stateDir, 'watch-progress.json'), '{}');
  version++;
  const observed = t.mock.method(fs.promises, 'lstat');
  assert.equal((await index.current(config, 1)).length, 4);
  assert.equal(observed.mock.calls.filter(call => path.basename(path.dirname(String(call.arguments[0]))).startsWith('index-')).length, 0);
  seedTask(config, 'NEW-INDEXED');
  version++;
  assert.ok((await index.current(config, 2)).some(task => task.task === 'NEW-INDEXED'));
});

it('REL0272-COLD-SNAPSHOT: an initial scan failure does not publish a rowless replacement', async () => {
  const config = makeConfig(scratch.sub('cold-degraded'));
  const ctx = new Context(new DiskRunner({dryRun: false}), config, () => {});
  await publishDegradedMcpSnapshot(ctx, undefined, 'status collection');
  assert.equal(fs.existsSync(snapshotFile(ctx)), false);
});

it('REL0272-INVENTORY-EIO: a directory read error preserves the last complete snapshot', async t => {
  const config = makeConfig(scratch.sub('inventory-eio'));
  seedTask(config, 'KEEP-GOOD-ROW', {closed: true});
  const runner = new DiskRunner({dryRun: false, respond: new FakeTmux().respond});
  const ctx = new Context(runner, config, () => {});
  const memory = new WatchMemory();
  t.after(() => { memory.launchHealth.close(); memory.archive.close(); });
  const tick = () => watchTick(ctx, memory, {notify: async () => {}});
  await tick();
  const good = JSON.parse(fs.readFileSync(snapshotFile(ctx), 'utf8'));
  assert.equal(good.rows[0]?.task, 'KEEP-GOOD-ROW');
  await runner.sleep(61_000);
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (file: fs.PathLike, options: Parameters<typeof readdir>[1]) => {
    if (file === config.stateDir) throw Object.assign(Error('state directory I/O failure'), {code: 'EIO'});
    return Reflect.apply(readdir, fs.promises, [file, options]);
  });
  await tick();
  const degraded = JSON.parse(fs.readFileSync(snapshotFile(ctx), 'utf8'));
  assert.equal(degraded.degraded, 'status collection');
  assert.equal(degraded.at, good.at);
  assert.deepEqual(degraded.rows, good.rows);
});

it('REL0272-MAINTENANCE: a delayed usage observation does not delay publishing status', async t => {
  const config = makeConfig(scratch.sub('slow-usage'));
  seedTask(config, 'READY-TO-OBSERVE', {closed: true});
  const ctx = new Context(new DiskRunner({dryRun: false, respond: new FakeTmux().respond}), config, () => {});
  const finished = deferred<void>();
  const memory = new WatchMemory(async (name, work) => {
    if (name === 'usage') await finished.promise;
    return work();
  });
  t.after(() => { memory.launchHealth.close(); memory.archive.close(); });
  const tick = watchTick(ctx, memory, {notify: async () => {}}, {backgroundStarts: true});
  try {
    // This deadline breaks a deterministic circular dependency in the old serial scheduler.
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([tick, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(Error('usage still blocks status publication')), 5000); })]);
    } finally { clearTimeout(timeout); }
    const snapshot = JSON.parse(fs.readFileSync(snapshotFile(ctx), 'utf8'));
    assert.equal(snapshot.rows[0]?.task, 'READY-TO-OBSERVE');
  } finally {
    finished.resolve();
    await tick;
    await Promise.allSettled(memory.maintenance);
  }
});

it('REL0272-DISK-ASYNC: watch can resolve worktree volume identity off the event loop', async t => {
  const root = scratch.sub('async-disk');
  const config = makeConfig(root);
  const worktree = path.join(root, 'checkout');
  fs.mkdirSync(worktree);
  const record = seedTask(config, 'VOLUME-SAMPLE', {repos: [{path: root, worktree}]});
  const ctx = new Context(new DiskRunner({dryRun: false}), config, () => {});
  const stat = t.mock.method(fs, 'statSync');
  const report = await collectDisk(ctx, undefined, {records: [record], asyncPaths: true});
  assert.equal(report.worktreeCount, 1);
  assert.ok(report.volumes.some(volume => volume.device !== null && volume.availableBytes !== null));
  assert.ok(!stat.mock.calls.some(call => call.arguments[0] === worktree));
});

it('REL0272-TICK-ROWS: degraded publication retains last good rows and their actual age', async () => {
  const config = makeConfig(scratch.sub('degraded-rows'));
  seedTask(config, 'LAST-GOOD', {closed: true});
  const runner = new DiskRunner({dryRun: false, respond: new FakeTmux().respond});
  const ctx = new Context(runner, config, () => {});
  await publishMcpSnapshot(ctx);
  const good = JSON.parse(fs.readFileSync(snapshotFile(ctx), 'utf8'));
  await runner.sleep(13_000);
  await publishDegradedMcpSnapshot(ctx, good.capacity.disk, 'status collection');
  const degraded = JSON.parse(fs.readFileSync(snapshotFile(ctx), 'utf8'));
  assert.deepEqual(degraded.rows, good.rows);
  assert.equal(degraded.at, good.at);
  assert.equal(degraded.degraded, 'status collection');
  const deps = {context: () => ctx, notify: async () => {}};
  const response = await MCP_TOOLS.find(tool => tool.name === 'status')!.run(deps, {format: 'json', all: true});
  const status = JSON.parse(response.text);
  assert.equal(status.tasks[0]?.task, 'LAST-GOOD');
  assert.equal(status.snapshot_age_s, 13);
  assert.match(status.snapshot_note, /status collection/);
});

it('SNAP0247: a hung disk notification times out while watch publishes and continues ticking', async t => {
  const config = makeConfig(scratch.sub('disk-watch'), 'watch: {interval: 2}\n');
  const runner = new DiskRunner({dryRun: false, respond: new FakeTmux().respond});
  const ctx = new Context(runner, config, () => {});
  const memory = new WatchMemory();
  let free = 4;
  t.mock.method(fs.promises, 'statfs', async () => diskStats(free));
  const entered = deferred<void>();
  const notification = deferred<void>();
  let diskNotices = 0;
  const notifier = {clickable: false, async notify(_title: string, text: string) {
    if (!text.startsWith('Disk:')) return;
    diskNotices++;
    entered.resolve();
    await notification.promise;
  }};
  let expire: (() => void) | undefined;
  const stepClock = {now: () => runner.now(), schedule(fn: () => void) {
    expire = fn;
    return () => { expire = undefined; };
  }};
  const tick = watchTick(ctx, memory, notifier, {stepClock});
  try {
    await entered.promise;
    assert.equal(typeof expire, 'function', 'the disk-alert wait must have a watchdog deadline');
    expire!();
    await tick;
    assert.match(fs.readFileSync(watchLogPath(ctx), 'utf8'), /watch disk alerts: timed out/);
    assert.equal(JSON.parse(fs.readFileSync(snapshotFile(ctx), 'utf8')).capacity.disk.volumes[0].availableBytes, 4 * 1024 ** 3);
    await runner.sleep(302_000);
    free = 92;
    await watchTick(ctx, memory, notifier, {stepClock});
    const snapshot = JSON.parse(fs.readFileSync(snapshotFile(ctx), 'utf8'));
    assert.equal(snapshot.at, runner.now());
    assert.equal(snapshot.capacity.disk.volumes[0].availableBytes, 92 * 1024 ** 3);
    assert.equal(diskNotices, 1, 'a previous in-flight step must not run twice');
    assert.ok('disk alerts' in JSON.parse(fs.readFileSync(path.join(config.stateDir, 'watch-heartbeat.json'), 'utf8')).running);
  } finally {
    notification.resolve();
    await tick;
  }
});

it('SNAP0247: stale MCP status uses durable state and fresh disk with dated capacity, and doctor warns', async t => {
  const config = makeConfig(scratch.sub('stale-watch'), 'watch: {interval: 2}\n');
  seedTask(config, 'MISSING-SIZE', {repos: [{path: scratch.dir, worktree: path.join(scratch.dir, 'removed-tree')}]});
  const tmux = new FakeTmux(config.session);
  let failProbes = false;
  const runner = new DiskRunner({dryRun: false, respond(cmd, args, opts) {
    if (failProbes && cmd === 'tmux') assert.fail('stale snapshot fallback spawned tmux');
    return tmux.respond(cmd, args, opts);
  }});
  const ctx = new Context(runner, config, () => {});
  const deps = {context: () => ctx, notify: async () => {}};
  let free = 4;
  t.mock.method(fs.promises, 'statfs', async () => diskStats(free));
  await publishMcpSnapshot(ctx, []);
  await runner.sleep(301_000);
  free = 92;
  failProbes = true;
  const status = MCP_TOOLS.find(tool => tool.name === 'status')!;
  const response = await status.run(deps, {capacity: true});
  assert.match(response.text, /watch nie odpowiada od 5 min – agentctl watch --tmux --restart/);
  assert.match(response.text, /Durable queue/);
  assert.match(response.text, /free 92\.0 GiB.*measuring/);
  assert.match(response.text, /Capacity from snapshot/);
  const json = JSON.parse((await status.run(deps, {capacity: true, format: 'json'})).text);
  assert.equal(json.snapshot_age_s, 301);
  assert.equal(json.disk.volumes[0].availableBytes, 92 * 1024 ** 3);
  assert.equal(json.disk.measuring, true);
  failProbes = false;
  const doctor = await runDoctor(runner, () => config, null, '26.0.0', 'darwin', scratch.dir, {});
  assert.equal(doctor.find(check => check.name === 'watch snapshot')?.status, 'warn');
});

it('SNAP0247: a stuck statfs falls back to df and keeps worktree sizes independent', async t => {
  const config = makeConfig(scratch.sub('statfs-watch'));
  seedTask(config, 'PENDING', {repos: [{path: scratch.dir, worktree: path.join(scratch.dir, 'pending-tree')}]});
  const tmux = new FakeTmux(config.session);
  const runner = new DiskRunner({dryRun: false, respond(cmd, args, opts) {
    if (cmd === 'df') return { stdout: '/dev/test 104857600 1048576 96468992 8% /\n' };
    return tmux.respond(cmd, args, opts);
  }});
  const ctx = new Context(runner, config, () => {});
  const entered = deferred<void>(), stat = deferred<ReturnType<typeof diskStats>>();
  t.mock.method(fs.promises, 'statfs', () => { entered.resolve(); return stat.promise; });
  const { collectDisk } = await import('../src/core/disk.ts');
  t.mock.timers.enable({apis: ['setTimeout']});
  const pending = collectDisk(ctx);
  try {
    await entered.promise;
    t.mock.timers.tick(500);
    // On the previous release there is no timeout. Resolve the fixture on the next event-loop turn.
    const signal = await Promise.race([pending, new Promise<undefined>(resolve => setImmediate(() => resolve(undefined)))]);
    assert.ok(signal, 'a hung statfs must stop delaying the disk summary');
    assert.equal(signal.volumes[0]?.availableBytes, 92 * 1024 ** 3);
    assert.equal(signal.worktreeBytes, null);
    assert.equal(signal.measuring, true);
  } finally { stat.resolve(diskStats(1)); await pending; }
});

it('REL0272-SNAPSHOT-HOLD: a hold set after the tick published keeps limits and queue_list on the fresh snapshot', async () => {
  const config = makeConfig(scratch.sub('snapshot-hold'), 'limits: {claude: 2}\n');
  const tmux = new FakeTmux();
  const runner = new DiskRunner({dryRun: false, respond: tmux.respond});
  const ctx = new Context(runner, config, () => {});
  const repo = scratch.sub('snapshot-hold/app');
  await saveEntry(ctx, {seq: 1, order: 1, task: 'HOLD-WAIT', status: 'queued', priority: 'normal', agent: 'claude', model: 'opus', effort: 'high', after: [],
    queuedAt: new Date(runner.now()).toISOString(), spec: `---\ntask: HOLD-WAIT\nagent: claude\nrepos:\n  - {path: ${repo}, worktree: ${repo}-hold}\n---\nPrompt.\n`});
  await publishMcpSnapshot(ctx);
  // Watch maintenance (limited recovery) detects a quota error after the snapshot was published.
  await automaticProviderHold(ctx, 'claude', 'ROW-4:1', 'provider quota/rate-limit error');
  const deps = {context: () => ctx, notify: async () => {}};
  const read = async (name: string) => (await MCP_TOOLS.find(tool => tool.name === name)!.run(deps, {format: 'json'})).text;
  const limits = await read('limits');
  assert.doesNotMatch(limits, /fallback|budget exhausted/i);
  const claude = JSON.parse(limits).providers.find((p: {agent: string}) => p.agent === 'claude');
  assert.equal(claude.free, 0);
  assert.equal(claude.providerHold?.source, 'automatic');
  const queue = await read('queue_list');
  assert.doesNotMatch(queue, /fallback|budget exhausted/i);
  assert.match(JSON.parse(queue).find((q: {task: string}) => q.task === 'HOLD-WAIT').startCondition, /claude: wstrzymane/);
});

it('REL0272-STATUS-AGE: status serves a healthy 25 s old snapshot (loaded tick plus interval) instead of the fallback', async () => {
  const config = makeConfig(scratch.sub('status-age'), 'watch: {interval: 5}\n');
  const runner = new DiskRunner({dryRun: false, respond: new FakeTmux().respond});
  const ctx = new Context(runner, config, () => {});
  await publishMcpSnapshot(ctx);
  await runner.sleep(25_000);
  const text = (await MCP_TOOLS.find(tool => tool.name === 'status')!.run({context: () => ctx, notify: async () => {}}, {format: 'json'})).text;
  assert.doesNotMatch(text, /fallback|budget exhausted/i);
  assert.ok(Array.isArray(JSON.parse(text).tasks));
});

it('W110-MCP-AGE: a recent complete snapshot still serves full queue and limits after a missed interval', async () => {
  const config = makeConfig(scratch.sub('recent-admission-snapshot'), 'watch: {interval: 2}\n');
  const tmux = new FakeTmux();
  const runner = new DiskRunner({dryRun: false, respond: tmux.respond});
  const ctx = new Context(runner, config, () => {});
  await publishMcpSnapshot(ctx);
  await runner.sleep(20_000);
  const deps = {context: () => ctx, notify: async () => {}};
  for (const name of ['queue_list', 'limits', 'status']) {
    const result = await MCP_TOOLS.find(tool => tool.name === name)!.run(deps, {});
    assert.match(result.text, /Watch snapshot age: 20.0 s/, name);
    assert.doesNotMatch(result.text, /fallback/i, name);
  }
});

it('WATCHDEAD0279: a watch snapshot older than watch.stale_alarm_s is the first line of status, events_since, doctor and board; one notification per incident', async () => {
  const config = makeConfig(scratch.sub('watch-dead'), 'watch: {stale_alarm_s: 300}\n');
  // The tmux session lives (only the watch died); a lost tmux server is TMUXLOSS0328.
  const tmux = new FakeTmux(config.session);
  tmux.add('board');
  const runner = new DiskRunner({dryRun: false, respond: tmux.respond});
  const ctx = new Context(runner, config, () => {});
  const notices: string[] = [];
  const deps = {context: () => ctx, notify: async (text: string) => { notices.push(text); }};
  const tool = (name: string) => MCP_TOOLS.find(t => t.name === name)!;
  const alarm = /^⚠ WATCH NIE DZIAŁA \(.+\): ostatnia próbka \d+ min temu – uruchom: cd ~ && AGENTCTL_HOME=\S+ agentctl watch --tmux --restart$/;
  await publishMcpSnapshot(ctx);
  await runner.sleep(200_000);
  assert.doesNotMatch((await tool('status').run(deps, {})).text, /WATCH NIE DZIAŁA/, 'a snapshot younger than stale_alarm_s raises no alarm');
  await runner.sleep(200_000);
  const status = (await tool('status').run(deps, {})).text.split('\n');
  assert.match(status[0]!, alarm, status.join('\n'));
  assert.ok(status[0]!.includes(path.dirname(config.path).replace(os.homedir(), '~')), 'the command names this instance');
  const events = (await tool('events_since').run(deps, {since: '1h'})).text.split('\n');
  assert.match(events[0]!, alarm);
  const doctor = await runDoctor(runner, () => config, null, undefined, undefined, undefined, undefined, {cachedOnly: true});
  assert.equal(doctor[0]?.name, 'watch alarm');
  assert.match(doctor[0]!.detail, alarm);
  assert.match(boardBanners(config, [], runner.now())[0] ?? '', alarm);
  await tool('status').run(deps, {});
  assert.equal(notices.length, 1, 'one notification per incident');
  assert.match(notices[0]!, alarm);
  const journal = fs.readFileSync(path.join(path.dirname(config.path), 'journal.jsonl'), 'utf8').split('\n').filter(l => l.includes('"watch-dead"'));
  assert.equal(journal.length, 1);
  await publishMcpSnapshot(ctx);
  assert.doesNotMatch((await tool('status').run(deps, {})).text, /WATCH NIE DZIAŁA/, 'a publishing watch ends the incident');
  await runner.sleep(301_000);
  assert.match((await tool('status').run(deps, {})).text.split('\n')[0]!, alarm);
  assert.equal(notices.length, 2, 'a new incident is notified again');
});

it('WATCHCWD0279: watch works in AGENTCTL_HOME from its first tick; a directory removed under it heals at the next tick; doctor warns about a running watch in a removed directory', async () => {
  const config = makeConfig(scratch.sub('watch-cwd'));
  const home = path.dirname(config.path);
  const ctx = new Context(new DiskRunner({dryRun: false, respond: new FakeTmux().respond}), config, () => {});
  // The watch was launched from a worktree that gc removed afterwards (prod 03.12).
  let cwd: string | undefined;
  const moves: string[] = [];
  const ops = {cwd: () => { if (cwd === undefined) throw new Error('ENOENT: no such file or directory, uv_cwd'); return cwd; }, chdir: (dir: string) => { moves.push(dir); cwd = dir; }, mkdir: (dir: string) => { fs.mkdirSync(dir, {recursive: true}); }};
  await runWatch(ctx, {clickable: false, notify: async () => undefined}, {maxTicks: 1, pinCwd: ops, insideTmux: false, titleOutput: {write: () => true}});
  assert.deepEqual(moves, [home], 'the first tick moves watch into AGENTCTL_HOME');
  assert.equal(JSON.parse(fs.readFileSync(path.join(config.stateDir, 'watch-progress.json'), 'utf8')).cwd, home);
  assert.match(fs.readFileSync(watchLogPath(ctx), 'utf8'), /working directory was removed; watch moved to /);
  cwd = undefined;
  await runWatch(ctx, {clickable: false, notify: async () => undefined}, {maxTicks: 1, pinCwd: ops, insideTmux: false, titleOutput: {write: () => true}});
  assert.deepEqual(moves, [home, home], 'a directory removed under a running watch heals at the next tick');
  // A running watch whose directory is gone: doctor names it and the restart command.
  const gone = path.join(scratch.sub('watch-cwd-gone'), 'removed-worktree');
  fs.writeFileSync(path.join(config.stateDir, 'watch-progress.json'), JSON.stringify({version: 'x', pid: process.pid, tick: 1, startedAt: 0, at: Date.now(), cwd: gone}));
  const checks = await runDoctor(new DiskRunner({dryRun: false, respond: new FakeTmux().respond}), () => config, null, undefined, undefined, undefined, undefined, {cachedOnly: true});
  const warning = checks.find(c => c.name === 'watch cwd');
  assert.equal(warning?.status, 'warn');
  assert.match(warning!.detail, new RegExp(`removed directory ${gone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*agentctl watch --tmux --restart`));
  // The tmux windows agentctl opens (watch, board) start in AGENTCTL_HOME, never in the caller's directory.
  assert.equal(windowDir(config), home);
});

it('STATUSFIT0279: status from the snapshot does not list a task closed after it; default status and list_reports fit 8 KiB, detail lists all', async () => {
  const config = makeConfig(scratch.sub('status-fit'));
  for (let i = 0; i < 90; i++) {
    const record = seedTask(config, `VERY-LONG-COHORT-TASK-NAME-${String(i).padStart(3, '0')}`, {cohort: 'A-LONG-COHORT-NAME-FOR-WIDTH'});
    fs.mkdirSync(path.dirname(record.report), {recursive: true});
    fs.writeFileSync(record.report, `# ${record.task}\nWerdykt: PASS\n`);
  }
  seedTask(config, 'CLOSE-ME');
  const runner = new DiskRunner({dryRun: false, respond: new FakeTmux().respond});
  const ctx = new Context(runner, config, () => {});
  await publishMcpSnapshot(ctx);
  // Closed after the snapshot was published: the next status read (watch has not ticked yet) must not list it as open.
  seedTask(config, 'CLOSE-ME', {closed: true});
  await runner.sleep(5_000);
  const deps = {context: () => ctx, notify: async () => {}};
  const tool = (name: string) => MCP_TOOLS.find(t => t.name === name)!;
  const status = await tool('status').run(deps, {});
  assert.doesNotMatch(status.text, /^CLOSE-ME /m, 'closed after the snapshot');
  assert.ok(Buffer.byteLength(status.text) <= 8192, `status is ${Buffer.byteLength(status.text)} bytes`);
  assert.match(status.text, /more lines not shown \(8 KiB\); detail: true/);
  // detail: true lists everything (a large answer comes in response_page fragments).
  const full = JSON.parse((await tool('status').run(deps, {detail: true, all: true})).text);
  assert.match(full.fragment ?? JSON.stringify(full), /"task": "CLOSE-ME"[\s\S]*?"state": "closed"/);
  const reports = await tool('list_reports').run(deps, {});
  assert.ok(Buffer.byteLength(reports.text) <= 8192, `list_reports is ${Buffer.byteLength(reports.text)} bytes`);
  assert.match(reports.text, /more not shown \(8 KiB\); detail: true lists all/);
  const detail = (await tool('list_reports').run(deps, {detail: true})).text;
  const paged = /^\{"truncated":true/.test(detail) ? JSON.parse(detail) as {total_bytes: number} : undefined;
  if (paged) assert.ok(paged.total_bytes > 8192, 'detail: true lists every report (in pages)');
  else assert.equal(JSON.parse(detail.replace(/^[^[]*/, '')).length, 90);
});

it('WATCHDATE0310: out-of-range skipped-step timestamps do not hide a valid warning', () => {
  const config = makeConfig(scratch.sub('heartbeat'));
  const now = Date.UTC(2026, 11, 9);
  fs.mkdirSync(config.stateDir, { recursive: true });
  fs.writeFileSync(watchHeartbeatPath(config), JSON.stringify({
    skipped: { gc: 9e15, archive: -9e15, status: now - 1000 },
  }));

  assert.equal(watchStepWarning(config, now), 'Watch: pominięty etap – status od 2026-12-08T23:59:59.000Z (1 s).');
});
