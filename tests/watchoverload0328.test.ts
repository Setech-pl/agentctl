import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { readJournal } from '../src/core/journal.ts';
import { RealRunner } from '../src/core/runner.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

/*
 * WATCHOVERLOAD0328 (prod 12.12, Mac): eight agents started within three minutes; from then on nearly every watch stage timed out
 * (300–540 an hour), "Timed out waiting for …/agentctl-watch.log.write.lock" failed queue starts, the snapshot never became fresh again
 * and an external watchdog restarted the watch every ten minutes. The modules this fix adds are imported inside the tests, so on the
 * release before the fix each scenario fails on its own instead of the whole file failing to load.
 */
const scratch = useScratch();

it('WATCHOVERLOAD0328-LOG: a watch log line is appended in place, not by reading and rewriting the whole log', async () => {
  const dir = scratch.sub('log');
  const log = path.join(dir, 'agentctl-watch.log');
  fs.writeFileSync(log, 'x'.repeat(2 * 1024 * 1024) + '\n');
  const before = fs.statSync(log);
  await new RealRunner().appendFile(log, 'one more line\n');
  const after = fs.statSync(log);
  // The copy-and-replace wrote a new file (new inode) with the whole old content for every line.
  assert.equal(after.ino, before.ino, 'the same file grows; it is not replaced');
  assert.equal(after.size, before.size + 'one more line\n'.length);
  assert.ok(fs.readFileSync(log, 'utf8').endsWith('x\none more line\n'));
});

it('WATCHOVERLOAD0328: repeated stage timeouts make the watch overloaded; optional stages back off, required ones always run', async () => {
  const { WatchLoad, OVERLOAD_TIMEOUTS, SHEDDABLE_STAGES } = await import('../src/core/watch-load.ts');
  const load = new WatchLoad();
  let now = 1_000_000;
  for (let i = 0; i < OVERLOAD_TIMEOUTS - 1; i++) load.noteSkip('queue', 'timed out after 20000 ms', now);
  load.noteSkip('usage', 'some other error', now);
  assert.equal(load.beginTick(now), undefined, 'below the limit, and a non-timeout error does not count');
  load.noteSkip('disk alerts', 'ETIMEDOUT after 19000ms', now);
  assert.equal(load.beginTick(now += 15_000), 'entered');
  for (const required of ['status collection', 'queue', 'task delivery and reports', 'snapshot preparation', 'transitions']) {
    assert.equal(load.shed(required), false, `${required} is never shed`);
  }
  assert.ok(SHEDDABLE_STAGES.has('usage') && SHEDDABLE_STAGES.has('collisions') && SHEDDABLE_STAGES.has('window decorations'));
  // Runs on the first overloaded tick, then every 2nd tick; a timeout while overloaded doubles the gap.
  const runs = (stage: string, ticks: number): number[] => {
    const ran: number[] = [];
    for (let tick = 0; tick < ticks; tick++) {
      if (tick > 0) { now += 15_000; load.noteSkip('queue', 'timed out after 20000 ms', now); load.beginTick(now); }
      if (!load.shed(stage)) ran.push(tick);
    }
    return ran;
  };
  assert.deepEqual(runs('collisions', 7), [0, 2, 4, 6]);
  load.noteSkip('usage', 'timed out after 20000 ms', now);
  load.shed('usage');
  load.noteSkip('usage', 'timed out after 20000 ms', now);
  const usage = runs('usage', 9).length;
  assert.ok(usage <= 3, `usage backs off after its own timeouts (ran ${usage} of 9 ticks)`);
  assert.ok(load.summary(now)?.reason.includes('przekroczeń czasu'));
  // Two quiet minutes end the overload; every stage runs again.
  assert.equal(load.beginTick(now += 130_000), 'left');
  assert.equal(load.shed('usage'), false);
  // Memory pressure alone (where the system reports it) is overload too.
  load.setPressure('warn');
  assert.equal(load.beginTick(now += 1000), 'entered');
  assert.match(load.reason ?? '', /presja pamięci: warn/);
  const { parsePsi } = await import('../src/core/watch-load.ts');
  assert.equal(parsePsi('some avg10=25.00 avg60=1 avg300=0 total=1\nfull avg10=1.00 avg60=0 avg300=0 total=1\n'), 'warn');
  assert.equal(parsePsi('some avg10=40.00 avg60=1 avg300=0 total=1\nfull avg10=15.00 avg60=0 avg300=0 total=1\n'), 'critical');
  assert.equal(parsePsi('some avg10=0.10 avg60=0 avg300=0 total=1\nfull avg10=0.00 avg60=0 avg300=0 total=1\n'), 'normal');
});

it('WATCHOVERLOAD0328: an overloaded watch still publishes a degraded snapshot, health says degraded (never restart), local starts wait', async () => {
  const { saveWatchLoad, watchOverloadHold } = await import('../src/core/watch-load.ts');
  const { collectionHeartbeat, WatchMemory } = await import('../src/core/watch.ts');
  const { watchHealth } = await import('../src/core/watch-health.ts');
  const config = makeConfig(scratch.sub('publish'), 'watch: {interval: 15}\n');
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
  const ctx = new Context(runner, config, () => {});
  const memory = new WatchMemory();
  const file = path.join(config.stateDir, 'mcp-state-snapshot.json');
  fs.mkdirSync(config.stateDir, { recursive: true });
  const at = runner.now() - 600_000;
  fs.writeFileSync(file, JSON.stringify({ version: 1, at, rows: [{ task: 'KEEP' }], queue: [], capacity: { providers: [] } }));
  for (let i = 0; i < 6; i++) memory.load.noteSkip('snapshot write', 'timed out after 3750 ms', runner.now());
  assert.equal(memory.load.beginTick(runner.now()), 'entered');
  // No stage is running (status collection is not the slow one): the late publication is republished anyway.
  await collectionHeartbeat(ctx, memory, false);
  const published = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([published.degraded, published.at, published.degraded_at, published.rows[0].task], ['overload', at, runner.now(), 'KEEP']);
  assert.match(published.overload.reason, /przekroczeń czasu/);
  const health = watchHealth(config, runner.now());
  assert.equal(health.verdict, 'degraded');
  assert.equal(health.restart, false);
  assert.match(health.overload ?? '', /przekroczeń czasu/);
  await saveWatchLoad(config, memory.load.summary(runner.now()));
  assert.match(watchOverloadHold(config, runner.now()) ?? '', /watch przeciążony.*nowe lokalne starty czekają/);
  // A hold the watch stopped refreshing (it died) does not keep starts waiting.
  assert.equal(watchOverloadHold(config, runner.now() + 121_000), undefined);
});

it('WATCHOVERLOAD0328: the owner hears of a degraded watch once per incident (desktop, journal, WALL) and of its end', async () => {
  const { watchDegradedAlarm } = await import('../src/core/watch-alarm.ts');
  const config = makeConfig(scratch.sub('alarm'), 'watch: {interval: 15, degraded_alarm_min: 5}\n');
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
  const ctx = new Context(runner, config, () => {});
  const file = path.join(config.stateDir, 'mcp-state-snapshot.json');
  fs.mkdirSync(config.stateDir, { recursive: true });
  const publish = (at: number, degraded = false) => fs.writeFileSync(file, JSON.stringify({ version: 1, at, rows: [], ...(degraded ? { degraded: 'overload', degraded_at: runner.now() } : {}) }));
  const notices: string[] = [], posts: string[] = [];
  const hooks = { notify: async (text: string) => { notices.push(text); }, post: async (subject: string) => { posts.push(subject); } };
  const overload = { since: runner.now(), reason: '9 przekroczeń czasu etapów w 2 min' };
  publish(runner.now(), true);
  assert.equal(await watchDegradedAlarm(ctx, overload, hooks), undefined, 'not before degraded_alarm_min');
  await runner.sleep(4 * 60_000);
  publish(runner.now() - 60_000, true);
  assert.equal(await watchDegradedAlarm(ctx, overload, hooks), undefined);
  await runner.sleep(2 * 60_000);
  publish(runner.now() - 60_000, true);
  assert.match(await watchDegradedAlarm(ctx, overload, hooks) ?? '', /WATCH ZDEGRADOWANY .*od 6 min.*nie restartuj/);
  await runner.sleep(60_000);
  assert.equal(await watchDegradedAlarm(ctx, overload, hooks), undefined, 'once per incident');
  assert.deepEqual([notices.length, posts], [1, ['Watch zdegradowany']]);
  publish(runner.now());
  await watchDegradedAlarm(ctx, {}, hooks);
  // WALLNOISE0334: the end is confirmed after ten quiet minutes.
  await runner.sleep(10 * 60_000);
  publish(runner.now());
  await watchDegradedAlarm(ctx, {}, hooks);
  assert.deepEqual(readJournal(config).map(entry => entry.kind), ['watch-degraded', 'watch-recovered']);
  // Data older than watch.stale_alarm_s raises the alarm at once, also without overload.
  publish(runner.now() - 400_000, true);
  assert.match(await watchDegradedAlarm(ctx, {}, hooks) ?? '', /dane sprzed 6 min/);
});
