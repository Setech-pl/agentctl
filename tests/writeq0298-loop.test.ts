import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { readJournal } from '../src/core/journal.ts';
import { applyMcpRequests, McpWriteLoop, mcpRequestDir, mcpRequestResources, readMcpRequests, type McpRequest } from '../src/core/mcp-requests.ts';
import { collectionHeartbeat, WatchMemory } from '../src/core/watch.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();
const notifier = {notify: async () => {}};

/*
 * WRITEQHANG0333: these tests wait for events (the apply callback, McpWriteLoop.idle()), never for a wall-clock budget: a 2 s budget
 * ran out on a loaded host, and the loop the failed test never stopped kept the file running for half an hour. Every loop stops in finally.
 */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return {promise, resolve};
}

function writeRequest(config: ReturnType<typeof makeConfig>, request: McpRequest): void {
  fs.mkdirSync(mcpRequestDir(config), {recursive: true});
  fs.writeFileSync(path.join(mcpRequestDir(config), `${request.id}.json`), JSON.stringify(request));
}

const request = (seq: number, task: string | undefined, status: McpRequest['status'] = 'pending', tool = 'close'): McpRequest => ({
  id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, seq, tool, args: task ? {task} : {}, scope: null, key: String(seq), label: task ?? tool,
  ...(task ? {task} : {}), requestedAt: new Date(Date.UTC(2026, 11, 8, 11, 41, seq)).toISOString(), status,
});

it('WRITEQ0298: requests of one task apply in confirm order, other tasks do not wait for them, and a request applies once', async () => {
  const config = makeConfig(scratch.sub('order'));
  const ctx = new Context(new DiskRunner({dryRun: false, respond: new FakeTmux().respond}), config, () => {});
  for (const r of [request(1, 'SLOW'), request(2, 'SLOW'), request(3, 'FAST'), request(4, undefined, 'pending', 'gc')]) writeRequest(config, r);
  const events: string[] = [];
  const first = deferred();
  const ended = new Map([2, 3, 4].map(seq => [seq, deferred()]));
  const loop = new McpWriteLoop(ctx, notifier, async r => {
    events.push(`start ${r.seq}`);
    if (r.seq === 1) await first.promise;
    events.push(`end ${r.seq}`);
    ended.get(r.seq)?.resolve();
    return {text: `done ${r.seq}`};
  }, {pollMs: 10});
  loop.start();
  try {
    await Promise.all([ended.get(3)!.promise, ended.get(4)!.promise]);
    assert.ok(!events.includes('start 2'), 'the second request of SLOW waits for the first');
    for (let i = 0; i < 5; i++) loop.kick();
    first.resolve();
    await ended.get(2)!.promise;
    await loop.idle();
    assert.ok(events.indexOf('end 1') < events.indexOf('start 2'));
    assert.deepEqual(events.filter(e => e.startsWith('start')).sort(), ['start 1', 'start 2', 'start 3', 'start 4']);
    assert.deepEqual(readMcpRequests(config).map(r => r.status), ['done', 'done', 'done', 'done']);
  } finally {
    first.resolve();
    await loop.stop();
  }
});

it('WRITEQ0298: after a crash the pending requests are applied and the interrupted one is never applied twice', async () => {
  const config = makeConfig(scratch.sub('replay'));
  const ctx = new Context(new DiskRunner({dryRun: false, respond: new FakeTmux().respond}), config, () => {});
  // The dead watcher claimed request 1 (it may have run), and left 2 and 3 accepted.
  for (const r of [request(1, 'A', 'applying'), request(2, 'A'), request(3, 'B')]) writeRequest(config, r);
  const applied: number[] = [];
  const apply = async (r: McpRequest) => { applied.push(r.seq); return {text: 'ok'}; };
  for (let restart = 0; restart < 2; restart++) {
    const loop = new McpWriteLoop(ctx, notifier, apply, {pollMs: 10});
    // start() runs its first pass at once; idle() waits for that pass and every request it scheduled.
    loop.start();
    try {
      await loop.idle();
      assert.ok(readMcpRequests(config).every(r => r.status === 'done' || r.status === 'failed'), JSON.stringify(readMcpRequests(config).map(r => r.status)));
    } finally { await loop.stop(); }
  }
  assert.deepEqual(applied.sort(), [2, 3]);
  const byId = new Map(readMcpRequests(config).map(r => [r.seq, r]));
  assert.equal(byId.get(1)?.status, 'failed');
  assert.match(byId.get(1)?.error ?? '', /^interrupted/);
  assert.equal(byId.get(2)?.status, 'done');
  assert.equal(readJournal(config).filter(e => e.kind === 'mcp-failed').length, 1);
});

it('WRITEQ0298: a second applier in the watch process does not apply while the write loop holds the requests', async () => {
  const config = makeConfig(scratch.sub('exclusive'));
  const ctx = new Context(new DiskRunner({dryRun: false, respond: new FakeTmux().respond}), config, () => {});
  const applied = deferred();
  const loop = new McpWriteLoop(ctx, notifier, async () => { applied.resolve(); return {text: 'ok'}; }, {pollMs: 10});
  // The first pass takes the lock before its first await.
  loop.start();
  try {
    assert.ok(fs.existsSync(path.join(config.stateDir, 'mcp-apply.lock')));
    writeRequest(config, request(1, 'X'));
    assert.deepEqual(await applyMcpRequests(ctx, notifier, async () => { throw new Error('applied twice'); }), []);
    loop.kick();
    await applied.promise;
    await loop.idle();
    assert.equal(readMcpRequests(config)[0]?.status, 'done');
  } finally { await loop.stop(); }
  assert.ok(!fs.existsSync(path.join(config.stateDir, 'mcp-apply.lock')), 'stop releases the lock');
});

it('WRITEQ0298: requests wait per task, cohort, queue line or GC; archive waits for everything', () => {
  assert.deepEqual(mcpRequestResources({tool: 'close', args: {task: 'a-1'}, task: 'A-1'}), ['task:A-1']);
  assert.deepEqual(mcpRequestResources({tool: 'queue_rm', args: {task: 'Q'}}), ['task:Q']);
  assert.deepEqual(mcpRequestResources({tool: 'queue_up', args: {task: 'Q'}}), ['task:Q', 'queue']);
  assert.deepEqual(mcpRequestResources({tool: 'gc', args: {cohort: 'Tidy'}}), ['cohort:tidy', 'gc']);
  assert.deepEqual(mcpRequestResources({tool: 'hide', args: {tasks: ['X', 'y']}}), ['task:X', 'task:Y']);
  assert.equal(mcpRequestResources({tool: 'archive', args: {}}), '*');
});

it('WRITEQ0298: while status collection runs past max(3 x interval, 10 s) the snapshot is republished as degraded with its data age', async () => {
  const config = makeConfig(scratch.sub('degraded'), 'watch: {interval: 1}\n');
  const runner = new DiskRunner({dryRun: false, respond: new FakeTmux().respond});
  const ctx = new Context(runner, config, () => {});
  const memory = new WatchMemory();
  const file = path.join(config.stateDir, 'mcp-state-snapshot.json');
  fs.mkdirSync(config.stateDir, {recursive: true});
  const at = runner.now() - 5000;
  fs.writeFileSync(file, JSON.stringify({version: 1, at, rows: [{task: 'KEEP'}], queue: [], capacity: {providers: []}}));
  await collectionHeartbeat(ctx, memory, false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).degraded, undefined, 'no collection is running');
  const stalled = deferred();
  const step = memory.steps.run(ctx, path.join(config.stateDir, 'watch.log'), 'status collection', () => stalled.promise, {now: () => 0, schedule: () => () => {}});
  await collectionHeartbeat(ctx, memory, false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).degraded, undefined, 'a 5 s old snapshot is still current');
  await runner.sleep(6000);
  await collectionHeartbeat(ctx, memory, false);
  const published = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([published.degraded, published.at, published.degraded_at, published.rows[0].task], ['status collection', at, runner.now(), 'KEEP']);
  stalled.resolve();
  await step;
});
