import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { archiveDir, currentRecords, snapshotRecords } from '../src/core/taskstore.ts';
import { WatchMemory, watchTick } from '../src/core/watch.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
const notifier = {notify: async () => {}};
const DAY = 24 * 3_600_000;

it('RETAIN0291: watch archives tasks closed more than archive_after_h ago, once an hour', async () => {
  const config = makeConfig(scratch.sub('retain'), 'watch: {interval: 1}\n');
  const runner = new DiskRunner({dryRun: false, respond: new FakeTmux().respond});
  const old = new Date(runner.now() - 2 * DAY).toISOString();
  const recent = new Date(runner.now() - 3_600_000).toISOString();
  for (let i = 0; i < 40; i++) seedTask(config, `OLD-${i}`, {closed: true, closedAt: old});
  seedTask(config, 'RECENT-1', {closed: true, closedAt: recent});
  seedTask(config, 'CANCELLED-OLD', {cancelled: true, cancelledAt: old});
  seedTask(config, 'OPEN-1');
  const ctx = new Context(runner, config, () => {});
  const memory = new WatchMemory();
  await watchTick(ctx, memory, notifier);
  const scan = await snapshotRecords(config);
  assert.equal(scan.archived.length, 41, 'tasks closed or cancelled two days ago move to the archive folder');
  assert.deepEqual(scan.current.map(r => r.task).sort(), ['OPEN-1', 'RECENT-1']);
  assert.ok(fs.existsSync(path.join(archiveDir(config), 'old-0')));
  // The next tick within the hour does not archive again, even a task that became old meanwhile.
  seedTask(config, 'OLD-LATE', {closed: true, closedAt: old});
  await watchTick(ctx, memory, notifier);
  assert.equal((await snapshotRecords(config)).archived.length, 41);
});

it('RETAIN0291: archive_after_h: 0 turns automatic archiving off; negative values are refused', async () => {
  const config = makeConfig(scratch.sub('retain-off'), 'watch: {interval: 1, archive_after_h: 0}\n');
  const runner = new DiskRunner({dryRun: false, respond: new FakeTmux().respond});
  seedTask(config, 'OLD-0', {closed: true, closedAt: new Date(runner.now() - 3 * DAY).toISOString()});
  await watchTick(new Context(runner, config, () => {}), new WatchMemory(), notifier);
  assert.equal((await snapshotRecords(config)).archived.length, 0);
  assert.throws(() => makeConfig(scratch.sub('retain-bad'), 'watch: {archive_after_h: -1}\n'), /archive_after_h/);
});

it('RETAIN0291: the watch inventory reads the state folder only, never the archive folder', async () => {
  const config = makeConfig(scratch.sub('retain-scan'));
  seedTask(config, 'LIVE-1');
  seedTask(config, 'GONE-1', {closed: true});
  fs.mkdirSync(archiveDir(config), {recursive: true});
  fs.renameSync(path.join(config.stateDir, 'gone-1'), path.join(archiveDir(config), 'gone-1'));
  const live = await currentRecords(config, true);
  assert.deepEqual(live.current.map(r => r.task), ['LIVE-1']);
  assert.deepEqual(live.archived, []);
  assert.equal((await snapshotRecords(config)).archived.length, 1, 'history readers still see the archive');
});
