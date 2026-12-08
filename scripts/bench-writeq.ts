/**
 * WRITEQ0298 benchmark: write ack and apply latency of accepted MCP writes while the watch's status collection is slow.
 * Fixture: 50 tmux windows with open tasks (fake tmux, no agents, no network), watch at its default interval, every status collection
 * held for 30 s (a wait, as in the production maintenance child, not event-loop work). A write is "acked" when its request is recorded (what the confirm waits for) and "applied" when the request is done.
 * Run it under `nice -n 19` next to a CPU burner; it only uses APIs that exist before the fix, so the same file measures the base.
 *   node --experimental-strip-types --no-warnings scripts/bench-writeq.ts <label> <out.json>
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGlobalConfig } from '../src/core/config.ts';
import { RealRunner } from '../src/core/runner.ts';
import { Context } from '../src/core/context.ts';
import { readMcpRequest, recordMcpRequest } from '../src/core/mcp-requests.ts';
import { saveEntry } from '../src/core/queue.ts';
import { runWatch } from '../src/core/watch.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, specText } from '../tests/helpers.ts';

const WINDOWS = 50, WRITES = 30, SPACING_MS = 1000, STALL_MS = 30_000;

if (process.argv[2] === '--driver') {
  const config = loadGlobalConfig(path.dirname(process.argv[3]!));
  const ctx = new Context(new RealRunner(), config, () => {});
  const samples: {ack: number; apply: number | null}[] = [];
  const pending: Promise<void>[] = [];
  for (let i = 1; i <= WRITES; i++) {
    const t0 = performance.now();
    const {request} = await recordMcpRequest(ctx, {tool: 'queue_rm', args: {task: `RM-${i}`}, scope: null, key: `rm-${i}`, label: `RM-${i}`, task: `RM-${i}`});
    const ack = performance.now() - t0;
    const sample = {ack, apply: null as number | null};
    samples.push(sample);
    pending.push((async () => {
      const deadline = t0 + 120_000;
      while (performance.now() < deadline) {
        const status = readMcpRequest(config, request.id)?.status;
        if (status === 'done' || status === 'failed') { sample.apply = performance.now() - t0; return; }
        await new Promise(r => setTimeout(r, 25));
      }
    })());
    await new Promise(r => setTimeout(r, SPACING_MS));
  }
  await Promise.all(pending);
  process.stdout.write(JSON.stringify(samples));
  process.exit(0);
}

const [label = 'run', out] = process.argv.slice(2);
const root = path.join(process.env.AGENTCTL_LIVE_CACHE ?? (() => { throw new Error('AGENTCTL_LIVE_CACHE is not set'); })(), `bench-writeq-${label}`);
fs.rmSync(root, {recursive: true, force: true});

class WallRunner extends DiskRunner {
  override now(): number { return Date.now(); }
  override async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, {once: true});
    });
  }
}

const config = makeConfig(root, 'queue: {enabled: false}\nmcp: {allow: [queue_rm]}\ncapacity: {snapshot: false, codex_refresh: false}\n');
const tmux = new FakeTmux();
for (let i = 1; i <= WINDOWS; i++) {
  seedTask(config, `W-${i}`);
  tmux.add(`w-${i}`, '❯ \n');
}
const runner = new WallRunner({dryRun: false, respond: tmux.respond});
const ctx = new Context(runner, config, line => { if (process.env.BENCH_DEBUG) process.stderr.write(`${Date.now() % 100000} ${line}\n`); });
const repo = path.join(root, 'repo');
fs.mkdirSync(repo, {recursive: true});
for (let i = 1; i <= WRITES; i++) {
  await saveEntry(ctx, {seq: i, order: i, task: `RM-${i}`, priority: 'normal', status: 'queued', queuedAt: new Date(runner.now()).toISOString(), agent: 'claude', model: 'sonnet', effort: 'high', after: [], spec: specText({task: `RM-${i}`, agent: 'claude'}, repo, 'Prompt.')});
}

const abort = new AbortController();
const finished = (() => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return {promise, resolve}; })();
let collections = 0;
const started = new Promise<void>(resolve => {
  void runWatch(ctx, {notify: async () => {}}, {backgroundStarts: true, signal: abort.signal, insideTmux: false, titleOutput: {write: () => true},
    observeStep: async (name, work) => {
      // Production collects status in a maintenance child; here every collection is a 30 s wait that does not hold the event loop.
      if (name === 'status collection') {
        collections++;
        resolve();
        await new Promise(done => setTimeout(done, STALL_MS));
        return undefined as never;
      }
      return work();
    }}).then(() => finished.resolve(), error => { console.error(error); finished.resolve(); });
});
await started;
// The tick's own admission has run: every write below waits for the next tick (before) or for the write loop (after).
while (!fs.existsSync(path.join(config.stateDir, 'queue-worker.json'))) await new Promise(r => setTimeout(r, 20));

// The confirms come from another process, as from the MCP server: the watch's own work does not hold the confirm's event loop.
const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', fileURLToPath(import.meta.url), '--driver', config.path], {stdio: ['ignore', 'pipe', 'inherit']});
let stdout = '';
child.stdout.on('data', chunk => { stdout += chunk; });
await new Promise(resolve => child.on('exit', resolve));
const samples = JSON.parse(stdout) as {ack: number; apply: number | null}[];
abort.abort();
await Promise.race([finished.promise, new Promise(r => setTimeout(r, 40_000))]);

const pct = (values: number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)]!);
};
const acks = samples.map(s => s.ack), applies = samples.flatMap(s => s.apply === null ? [] : [s.apply]);
const result = {
  label, windows: WINDOWS, writes: WRITES, interval_s: config.watch.interval, stall_ms: STALL_MS, collections, nice: process.env.BENCH_NICE ?? null,
  ack_ms: {p50: pct(acks, 50), p95: pct(acks, 95)},
  apply_ms: applies.length ? {p50: pct(applies, 50), p95: pct(applies, 95)} : null,
  unapplied: samples.length - applies.length, samples,
};
console.log(`${label}: ack p50/p95 ${result.ack_ms.p50}/${result.ack_ms.p95} ms, apply p50/p95 ${result.apply_ms?.p50}/${result.apply_ms?.p95} ms, unapplied ${result.unapplied}`);
if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2));
fs.rmSync(root, {recursive: true, force: true});
process.exit(0);
