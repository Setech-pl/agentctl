import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { readJournal } from '../src/core/journal.ts';
import type { WatchClock } from '../src/core/watch-clock.ts';
import { runWatchWorker, superviseWatch } from '../src/core/watch-supervisor.ts';
import { DiskRunner, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();

class FakeClock implements WatchClock {
  wallMs = Date.UTC(2026, 11, 15, 12, 0, 0);
  monoMs = 5_000;
  wall(): number { return this.wallMs; }
  mono(): number { return this.monoMs; }
  run(ms: number): void { this.wallMs += ms; this.monoMs += ms; }
  sleep(ms: number): void { this.wallMs += ms; }
}

it('WATCHBLOCK0334: a synchronous block of the watch event loop is logged with the stages it ran in', async () => {
  // Imported here: the release before the fix has no such module, and the scenario must fail there, not stop the file.
  const { LOOP_PROBE_MS, LoopBlockMonitor } = await import('../src/core/watch-block.ts');
  const clock = new FakeClock();
  const lines: string[] = [];
  let stages: [string, number][] = [['status collection', clock.wallMs - 3_000]];
  const monitor = new LoopBlockMonitor(line => lines.push(line), () => stages, clock);
  clock.run(LOOP_PROBE_MS + 600);
  assert.equal(monitor.check(), undefined, 'ordinary timer jitter is not logged');
  // A sleep of the machine moves only the wall clock: not a block.
  clock.sleep(30 * 60_000);
  clock.run(LOOP_PROBE_MS);
  assert.equal(monitor.check(), undefined);
  // The queue stage started; the loop then stood still for 95 s and status collection finished during it.
  stages = [['status collection', clock.wallMs - 4_000], ['queue', clock.wallMs]];
  monitor.check();
  clock.run(LOOP_PROBE_MS + 95_000);
  stages = [['queue', stages[1]![1]]];
  assert.equal(monitor.check(), 95_000);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /watch event loop blocked 95\.0 s; stages: status collection \(1 min 40 s\), queue \(1 min 36 s\); finished during the block: status collection$/);
});

it('WATCHBLOCK0334: the parent that stops a stalled worker names the stages the worker reported last, in the log, journal and WALL', async () => {
  const clock = new FakeClock();
  const since = clock.wallMs - 2_000;
  const worker = `process.send({heartbeat: true, stages: [['report discovery', ${since}]]}); setInterval(() => {}, 1000)`;
  const result = runWatchWorker([process.execPath, '-e', worker, '--'], undefined, undefined, false, { clock, log: () => {}, stallMs: 600_000, pollMs: 10 });
  await new Promise(resolve => setTimeout(resolve, 300));
  clock.run(600_000);
  const reason = await result;
  assert.equal(reason, 'event loop unresponsive for 10 minutes; stages: report discovery (10 min 2 s)');

  const config = makeConfig(scratch.sub('supervisor'));
  const runner = new DiskRunner({ dryRun: false });
  const ctx = new Context(runner, config, () => {});
  const stop = new AbortController();
  let calls = 0;
  await superviseWatch(ctx, async () => { if (++calls === 2) stop.abort(); return reason; }, stop.signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  const stalled = readJournal(config).find(event => event.kind === 'watch-stage-restarted');
  assert.match(stalled?.text ?? '', /pętla zdarzeń nie odpowiadała przez 10 minut.*Etapy w toku przy ostatnim sygnale \(czas od ich startu\): report discovery \(10 min 2 s\)\./);
});
