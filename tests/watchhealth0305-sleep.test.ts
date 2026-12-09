import assert from 'node:assert/strict';
import fs from 'node:fs';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { statusTmuxLine } from '../src/core/statusline.ts';
import { watchDeadAlarm, watchDeadLine } from '../src/core/watch-alarm.ts';
import { watchHeartbeatPath, watchSnapshotPath } from '../src/core/watch-snapshot.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();

// Uses only what v0.27.10 already has: the same files and entry points, so it fails there on behaviour, not on a missing module.
it('WATCHHEALTH0305-SLEEP: a watch that reported waking from sleep is not a dead watch (alarm, status line)', async () => {
  const config = makeConfig(scratch.sub('slept'));
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
  const ctx = new Context(runner, config, () => {});
  const now = runner.now();
  fs.mkdirSync(config.stateDir, { recursive: true });
  // The last publication is 400 s old on the wall clock; 395 s of that the machine slept (Thermal Emergency Sleep).
  fs.writeFileSync(watchSnapshotPath(config), JSON.stringify({ version: 1, at: now - 400_000, rows: [{ task: 'T', state: 'working', pulled: null }] }));
  fs.writeFileSync(watchHeartbeatPath(config), JSON.stringify({ at: now, skipped: {}, resumedAt: now - 1000, sleptMs: 395_000 }));
  assert.equal(watchDeadLine(config, now), undefined, 'no dead-watch line over a sleep');
  assert.equal(await watchDeadAlarm(ctx), undefined);
  assert.equal((await statusTmuxLine(ctx)).startsWith('stale'), false, 'no stale marker over a sleep');
  // Without the report the same file is a dead watch: the alarm still works.
  fs.rmSync(watchHeartbeatPath(config));
  assert.match(watchDeadLine(config, now) ?? '', /WATCH NIE DZIAŁA/);
});
