import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { readJournal } from '../src/core/journal.ts';
import { readMcpRequests, recordMcpRequest } from '../src/core/mcp-requests.ts';
import { readQueue, saveEntry } from '../src/core/queue.ts';
import { runWatch } from '../src/core/watch.ts';
import { DiskRunner, FakeTmux, makeConfig, specText, useScratch } from './helpers.ts';

const scratch = useScratch();
const notifier = {notify: async () => {}};

/** A runner on the wall clock: the watch loop really sleeps between ticks, so a write can only beat the tick on its own loop. */
class WallRunner extends DiskRunner {
  override now(): number { return Date.now(); }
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

it('WRITEQ0298: an accepted write is applied within 2 s and the heartbeat advances while status collection is stalled for 30 s', async () => {
  const config = makeConfig(scratch.sub('stalled'), 'watch: {interval: 1}\nqueue: {enabled: false}\nmcp: {allow: [queue_rm]}\ncapacity: {snapshot: false, codex_refresh: false}\n');
  const runner = new WallRunner({dryRun: false, respond: new FakeTmux().respond});
  const ctx = new Context(runner, config, () => {});
  await saveEntry(ctx, {seq: 1, order: 1, task: 'GONE', priority: 'normal', status: 'queued', queuedAt: new Date(runner.now()).toISOString(), agent: 'claude', model: 'sonnet', effort: 'high', after: [], spec: specText({task: 'GONE', agent: 'claude'}, scratch.sub('repo'), 'Prompt.')});
  const stall = deferred(), stalled = deferred();
  let collections = 0;
  const release = setTimeout(stall.resolve, 30_000);
  const abort = new AbortController();
  const watching = runWatch(ctx, notifier, {backgroundStarts: true, signal: abort.signal, insideTmux: false, titleOutput: {write: () => true},
    observeStep: async (name, work) => {
      if (name === 'status collection') { collections++; stalled.resolve(); await stall.promise; }
      return work();
    }});
  try {
    await stalled.promise;
    const heartbeat = path.join(config.stateDir, 'watch-heartbeat.json');
    const beat = () => { try { return JSON.parse(fs.readFileSync(heartbeat, 'utf8')); } catch { return undefined; } };
    assert.ok(await until(() => beat() !== undefined, 2000), 'the heartbeat is written while the first collection is stalled');
    const firstBeat = beat().at as number;
    // The tick's own admission (queue step) has run: a write accepted now can only be applied by the next tick or by the write loop.
    assert.ok(await until(() => fs.existsSync(path.join(config.stateDir, 'queue-worker.json')), 3000));
    const accepted = performance.now();
    const {request} = await recordMcpRequest(ctx, {tool: 'queue_rm', args: {task: 'GONE'}, scope: null, key: 'rm', label: 'GONE', task: 'GONE'});
    const applied = await until(() => readMcpRequests(config).find(r => r.id === request.id)?.status === 'done', 2000);
    const latency = performance.now() - accepted;
    assert.ok(applied, `queue_rm applied ${latency.toFixed(0)} ms after the confirm, with status collection still stalled: ${JSON.stringify(readMcpRequests(config).find(r => r.id === request.id))}`);
    assert.equal(readQueue(config).length, 0);
    assert.ok(await until(() => readJournal(config).some(e => e.kind === 'mcp-applied' && e.text.includes('GONE')), 2000));
    assert.ok(await until(() => beat()?.at > firstBeat, 2000), 'the heartbeat advances during the stall');
    assert.equal(collections, 1, 'the first collection is still stalled');
  } finally {
    abort.abort();
    clearTimeout(release);
    stall.resolve();
    await watching;
  }
});
