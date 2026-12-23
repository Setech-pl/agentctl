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
