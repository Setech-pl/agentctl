import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { readJournal } from '../src/core/journal.ts';
import { readMcpRequests, recordMcpRequest } from '../src/core/mcp-requests.ts';
import { readQueue, saveEntry } from '../src/core/queue.ts';
import { watchHeartbeatPath, watchSnapshotPath } from '../src/core/watch-snapshot.ts';
import { WatchSteps } from '../src/core/watch-steps.ts';
import { runWatch } from '../src/core/watch.ts';
import { DiskRunner, FakeTmux, makeConfig, specText, useScratch } from './helpers.ts';

const scratch = useScratch();
const notifier = {notify: async () => {}};

/** Advance the heartbeat clock in one-second steps while collection is held open. */
class WallRunner extends DiskRunner {
  at = Date.now();
  override now(): number { return this.at; }
  override async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, {once: true});
    });
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return {promise, resolve};
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return check();
}

it('WRITEQ0298: an accepted write applies and no heartbeat interval exceeds 2 s during a 30 s collection stall', {timeout: 75_000}, async t => {
  t.mock.timers.enable({apis: ['setInterval']});
  const config = makeConfig(scratch.sub('stalled'), 'watch: {interval: 1}\nqueue: {enabled: false}\nmcp: {allow: [queue_rm]}\ncapacity: {snapshot: false, codex_refresh: false}\n');
  const runner = new WallRunner({dryRun: false, respond: new FakeTmux().respond});
  const ctx = new Context(runner, config, () => {});
  await saveEntry(ctx, {seq: 1, order: 1, task: 'GONE', priority: 'normal', status: 'queued', queuedAt: new Date(runner.now()).toISOString(), agent: 'claude', model: 'sonnet', effort: 'high', after: [], spec: specText({task: 'GONE', agent: 'claude'}, scratch.sub('repo'), 'Prompt.')});
  const stall = deferred(), stalled = deferred();
  let collections = 0;
  let syncSnapshotIo = 0;
  const snapshot = watchSnapshotPath(config);
  for (const method of ['statSync', 'readFileSync'] as const) {
    const original = fs[method];
    t.mock.method(fs, method, (...args: Parameters<typeof original>) => {
      if (args[0] === snapshot && new Error().stack?.includes('collectionHeartbeat')) syncSnapshotIo++;
      return Reflect.apply(original, fs, args);
    });
  }
  const heartbeat = watchHeartbeatPath(config);
  const readFile = fs.promises.readFile;
  let snapshotReading = false;
  let completedBeat = 0;
  t.mock.method(fs.promises, 'readFile', async (...args: Parameters<typeof readFile>) => {
    if (args[0] === snapshot && new Error().stack?.includes('collectionHeartbeat')) {
      snapshotReading = true;
      await stall.promise;
    }
    return Reflect.apply(readFile, fs.promises, args);
  });
  const pulse = WatchSteps.prototype.pulse;
  t.mock.method(WatchSteps.prototype, 'pulse', async function (this: WatchSteps, ctx: Context) {
    const at = runner.at;
    await pulse.call(this, ctx);
    completedBeat = at;
  });
  const runStep = WatchSteps.prototype.run;
  t.mock.method(WatchSteps.prototype, 'run', function (this: WatchSteps, ...args: Parameters<typeof runStep>) {
    const [context, log, name, work, clock, budget] = args;
    return runStep.call(this, context, log, name, async signal => {
      if (name === 'status collection') { collections++; stalled.resolve(); await stall.promise; }
      return work(signal);
    }, clock, budget);
  });
  const abort = new AbortController();
  const watching = runWatch(ctx, notifier, {backgroundStarts: true, signal: abort.signal, insideTmux: false, titleOutput: {write: () => true}});
  try {
    await stalled.promise;
    const beat = (): number | undefined => { try { return JSON.parse(fs.readFileSync(heartbeat, 'utf8')).at; } catch { return undefined; } };
    assert.ok(await until(() => fs.existsSync(path.join(config.stateDir, 'queue-worker.json')), 10_000));
    const {request} = await recordMcpRequest(ctx, {tool: 'queue_rm', args: {task: 'GONE'}, scope: null, key: 'rm', label: 'GONE', task: 'GONE'});
    let previous = runner.at;
    for (let second = 1; second <= 30; second++) {
      runner.at += 1000;
      t.mock.timers.tick(1000);
      assert.ok(await until(() => (beat() === runner.at && completedBeat === runner.at) || syncSnapshotIo > 0, 3000), `heartbeat missed second ${second} of collection`);
      assert.equal(syncSnapshotIo, 0, 'heartbeat never performs synchronous snapshot I/O');
      assert.ok(beat()! - previous <= 2000, `heartbeat gap at second ${second}`);
      previous = beat()!;
    }
    assert.ok(snapshotReading, 'snapshot I/O was held open');
    assert.equal(collections, 1, 'the first collection is still stalled');
    assert.ok(await until(() => readMcpRequests(config).find(r => r.id === request.id)?.status === 'done', 5000));
    assert.equal(readQueue(config).length, 0);
    assert.ok(await until(() => readJournal(config).some(e => e.kind === 'mcp-applied' && e.text.includes('GONE')), 5000));
  } finally {
    abort.abort();
    stall.resolve();
    await watching;
  }
});
