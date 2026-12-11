import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { snapshotFresh } from '../src/board/snapshot-source.ts';
import { Context } from '../src/core/context.ts';
import { runDoctor } from '../src/core/doctor.ts';
import { readJournal } from '../src/core/journal.ts';
import { degradedMcpSnapshot } from '../src/core/mcp-tools.ts';
import { statusTmuxLine } from '../src/core/statusline.ts';
import { HeartbeatWatchdog, SleepMonitor, type WatchClock } from '../src/core/watch-clock.ts';
import { watchDeadAlarm, watchDeadLine } from '../src/core/watch-alarm.ts';
import { judgeWatch, watchHealth, type WatchVerdict } from '../src/core/watch-health.ts';
import { WATCH_STALE_MS, watchHeartbeatPath, watchSnapshotPath } from '../src/core/watch-snapshot.ts';
import { WATCH_STALL_MS, WatchSteps } from '../src/core/watch-steps.ts';
import { runWatchWorker } from '../src/core/watch-supervisor.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();
const S = 1000;

/** A clock the test moves: `sleep` moves the wall clock only (the monotonic clock stands still while the machine sleeps). */
class FakeClock implements WatchClock {
  wallMs = 1_000_000_000;
  monoMs = 5_000;
  calls = 0;
  wall(): number { this.calls++; return this.wallMs; }
  mono(): number { return this.monoMs; }
  run(ms: number): void { this.wallMs += ms; this.monoMs += ms; }
  sleep(ms: number): void { this.wallMs += ms; }
}

const world = (name: string, yaml = '') => {
  const config = makeConfig(scratch.sub(name), yaml);
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
  const lines: string[] = [];
  const ctx = new Context(runner, config, line => lines.push(line));
  fs.mkdirSync(config.stateDir, { recursive: true });
  return { config, runner, ctx, lines };
};

const snapshot = (config: ReturnType<typeof makeConfig>, body: object) =>
  fs.writeFileSync(watchSnapshotPath(config), JSON.stringify({ version: 1, rows: [], ...body }));
const heartbeatFile = (config: ReturnType<typeof makeConfig>, body: object) =>
  fs.writeFileSync(watchHeartbeatPath(config), JSON.stringify(body));

describe('WATCHHEALTH0305: sleep is not a stall', () => {
  it('WATCHHEALTH0305: a sleep gap is no restart and one "resumed after sleep" event (supervisor watchdog)', () => {
    const clock = new FakeClock();
    const events: number[] = [];
    const dog = new HeartbeatWatchdog(WATCH_STALL_MS, clock, gap => events.push(gap));
    clock.run(30 * S);
    dog.beat();
    assert.equal(dog.stalled(), false);
    clock.sleep(11 * 60 * S); // Thermal Emergency Sleep: 11 minutes of wall time, no monotonic time
    assert.equal(dog.stalled(), false, 'the wake-up gap must not count as a stalled heartbeat');
    assert.deepEqual(events.map(gap => Math.round(gap / S)), [660]);
    clock.run(60 * S);
    assert.equal(dog.stalled(), false);
    assert.equal(events.length, 1, 'one sleep is one event');
  });

  it('WATCHHEALTH0305: a sleep gap is no restart and one event (watch stages)', async () => {
    const { ctx, config, lines } = world('sleep-steps');
    const clock = new FakeClock();
    const steps = new WatchSteps(undefined, new SleepMonitor(clock));
    const log = path.join(config.stateDir, 'steps.log');
    await steps.run(ctx, log, 'status collection', () => new Promise(() => {}), { now: () => clock.monoMs, schedule(fn) { queueMicrotask(fn); return () => {}; } });
    assert.ok(steps.runningSince('status collection') !== undefined);
    // The machine sleeps 11 minutes: the runner's wall clock moves, the monotonic clock does not.
    await ctx.runner.sleep(11 * 60 * S);
    clock.sleep(11 * 60 * S);
    assert.deepEqual(steps.stalled(ctx.runner.now()), [], 'a stage is not stalled by the time the machine slept');
    steps.check(ctx, log);
    steps.check(ctx, log);
    for (let i = 0; i < 50 && readJournal(config).length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(lines.filter(line => line === 'resumed after sleep 660 s').length, 1);
    assert.equal(readJournal(config).filter(e => e.kind === 'watch-resumed' && /resumed after sleep 660 s/.test(e.text)).length, 1);
    // Ten real minutes without the stage finishing is still a stall.
    await ctx.runner.sleep(WATCH_STALL_MS);
    clock.run(WATCH_STALL_MS);
    assert.deepEqual(steps.stalled(ctx.runner.now()), ['status collection']);
    assert.throws(() => steps.check(ctx, log), /stalled for 10 minutes/);
  });

  it('WATCHHEALTH0305: the worker process is not restarted over a sleep and logs it once', async () => {
    const clock = new FakeClock();
    const logged: string[] = [];
    const controller = new AbortController();
    const result = runWatchWorker([process.execPath, '-e', "process.send({heartbeat:true}); setInterval(() => {}, 1000)", '--'], controller.signal, undefined, false,
      { clock, log: line => logged.push(line), stallMs: 600_000, pollMs: 10 });
    const polled = () => new Promise<void>(resolve => { const start = clock.calls; const t = setInterval(() => { if (clock.calls >= start + 4) { clearInterval(t); resolve(); } }, 5); });
    await polled();
    clock.sleep(60 * 60 * S);
    await polled();
    await polled();
    controller.abort();
    const reason = await result;
    assert.doesNotMatch(reason, /event loop unresponsive/);
    assert.deepEqual(logged, ['resumed after sleep 3600 s']);
  });
});

describe('WATCHHEALTH0305: the watchdog restarts a dead or stalled watch only', () => {
  it('WATCHHEALTH0305: a heartbeat that stops on the monotonic clock restarts the watch', () => {
    const clock = new FakeClock();
    const dog = new HeartbeatWatchdog(WATCH_STALL_MS, clock);
    dog.beat();
    clock.run(WATCH_STALL_MS - 1);
    assert.equal(dog.stalled(), false);
    clock.run(1);
    assert.equal(dog.stalled(), true);
  });

  it('WATCHHEALTH0305: a stalled worker process is stopped, a silent one only on the monotonic clock', async () => {
    const clock = new FakeClock();
    const result = runWatchWorker([process.execPath, '-e', "process.send({heartbeat:true}); setInterval(() => {}, 1000)", '--'], undefined, undefined, false,
      { clock, log: () => {}, stallMs: 600_000, pollMs: 10 });
    await new Promise(resolve => setTimeout(resolve, 100));
    clock.run(600_000);
    assert.equal(await result, 'event loop unresponsive for 10 minutes');
  });

  it('WATCHHEALTH0305: a slow watch whose heartbeat advances is never restarted', () => {
    const clock = new FakeClock();
    const dog = new HeartbeatWatchdog(WATCH_STALL_MS, clock);
    for (let i = 0; i < 40; i++) {
      clock.run(WATCH_STALL_MS - 5 * S); // 40 slow sweeps, 2 hours of monotonic time in all
      assert.equal(dog.stalled(), false);
      dog.beat();
    }
  });
});

describe('WATCHHEALTH0305: one verdict', () => {
  it('WATCHHEALTH0305: a degraded publication keeps the data age old while the publication stays fresh', () => {
    const { config, runner } = world('degraded');
    const t0 = runner.now();
    snapshot(config, { at: t0, rows: [], capacity: {}, queue: [] });
    // A slow status collection: the watch publishes "degraded" every 10 s for 6 minutes.
    let last = Object.assign({}, JSON.parse(fs.readFileSync(watchSnapshotPath(config), 'utf8')));
    for (let s = 10; s <= 360; s += 10) {
      last = degradedMcpSnapshot(last, t0 + s * S, 'status collection', undefined)!;
      fs.writeFileSync(watchSnapshotPath(config), JSON.stringify(last));
    }
    assert.equal(last.at, t0, 'a degraded publication does not advance the fresh timestamp');
    const health = watchHealth(config, t0 + 365 * S);
    assert.equal(health.dataAgeMs, 365 * S);
    assert.equal(health.publicationAgeMs, 5 * S);
    assert.equal(health.verdict, 'degraded');
    assert.equal(health.restart, false, 'live but slow: no restart');
    assert.equal(health.dataFresh, false);
    assert.deepEqual(health.skipped, ['status collection']);
    assert.equal(health.warning, undefined);
    // Once the publications stop too, the watch is dead and only then asks for a restart.
    const dead = watchHealth(config, t0 + 360 * S + 301 * S);
    assert.equal(dead.verdict, 'dead');
    assert.equal(dead.restart, true);
  });

  it('WATCHHEALTH0305: the sleep the watch reported counts in neither age', () => {
    const t = 1_000_000_000;
    const asleep = judgeWatch({ at: t, publishedAt: t }, t + 20 * 60 * S);
    assert.equal(asleep.verdict, 'dead');
    const resumed = judgeWatch({ at: t, publishedAt: t, resumedAt: t + 20 * 60 * S - S, sleptMs: 20 * 60 * S - 10 * S }, t + 20 * 60 * S);
    assert.equal(resumed.verdict, 'ok');
    assert.equal(resumed.restart, false);
    assert.equal(resumed.publicationAgeMs, 10 * S);
  });

  const cases: Array<{ name: string; verdict: WatchVerdict; at: number; published: number; heartbeat?: object }> = [
    { name: 'ok', verdict: 'ok', at: -10 * S, published: -10 * S },
    { name: 'degraded', verdict: 'degraded', at: -200 * S, published: -5 * S },
    { name: 'stale', verdict: 'stale', at: -200 * S, published: -200 * S },
    { name: 'dead', verdict: 'dead', at: -400 * S, published: -400 * S },
    { name: 'dead on the wall clock, alive after a sleep', verdict: 'ok', at: -400 * S, published: -400 * S, heartbeat: { resumedAt: -S, sleptMs: 395 * S } },
  ];
  for (const item of cases) {
    it(`WATCHHEALTH0305: the watchdog verdict, doctor, status line, board, MCP alarm and the dead-watch line agree: ${item.name}`, async () => {
      const w = world(`agree-${item.name.replace(/\W+/g, '-')}`);
      const { config, runner, ctx } = w;
      const now = runner.now();
      snapshot(config, { at: now + item.at, ...(item.published !== item.at ? { degraded: 'status collection', degraded_at: now + item.published } : {}), rows: [{ task: 'T', state: 'working', pulled: null }] });
      if (item.heartbeat) {
        const hb = item.heartbeat as { resumedAt: number; sleptMs: number };
        heartbeatFile(config, { at: now, skipped: {}, resumedAt: now + hb.resumedAt, sleptMs: hb.sleptMs });
      }
      const health = watchHealth(config, now);
      assert.equal(health.verdict, item.verdict);
      // watchdog: restart only on dead
      assert.equal(health.restart, item.verdict === 'dead');
      // dead-watch alarm (status, capacity, doctor of MCP) and its line
      assert.equal(watchDeadLine(config, now) !== undefined, item.verdict === 'dead');
      assert.equal(await watchDeadAlarm(new Context(new DiskRunner({ dryRun: true, startTime: now }), config, () => {})) !== undefined, item.verdict === 'dead');
      // status line and board: the same data-freshness predicate
      const tmuxLine = await statusTmuxLine(ctx);
      assert.equal(tmuxLine.startsWith('stale'), !health.dataFresh, tmuxLine);
      assert.equal(snapshotFresh(config, { at: now + item.at }, now), health.dataFresh);
      // doctor
      const checks = await runDoctor(new DiskRunner({ dryRun: false, respond: new FakeTmux().respond, startTime: now }), () => config, scratch.sub('doctor-cwd'), undefined, undefined, scratch.sub('doctor-home'), {});
      const alarm = checks.find(c => c.name === 'watch alarm');
      assert.equal(alarm !== undefined, item.verdict === 'dead');
      const shown = checks.find(c => c.name === 'watch snapshot');
      assert.equal(shown?.status === 'warn', health.verdict === 'stale' || health.verdict === 'dead' || health.verdict === 'degraded' || health.stepWarning !== undefined,
        JSON.stringify(shown));
    });
  }

  it('WATCHHEALTH0305: the stale limit is one constant for every reader', () => {
    assert.equal(judgeWatch({ at: 0, publishedAt: 0 }, WATCH_STALE_MS).verdict, 'ok');
    assert.equal(judgeWatch({ at: 0, publishedAt: 0 }, WATCH_STALE_MS + 1).verdict, 'stale');
    assert.equal(judgeWatch({ at: 0, publishedAt: 0 }, 300 * S).verdict, 'stale');
    assert.equal(judgeWatch({ at: 0, publishedAt: 0 }, 300 * S + 1).verdict, 'dead');
    assert.equal(judgeWatch({ at: undefined, publishedAt: undefined }, 1).verdict, 'unknown');
  });
});
