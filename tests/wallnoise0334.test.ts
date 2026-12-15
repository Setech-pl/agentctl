import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { readJournal } from '../src/core/journal.ts';
import { watchDegradedAlarm } from '../src/core/watch-alarm.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();

it('WALLNOISE0334: a watch flapping around its limits posts one degraded notice to the WALL and one end notice with the duration', async () => {
  const config = makeConfig(scratch.sub('wall'), 'watch: {interval: 15, degraded_alarm_min: 10}\n');
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
  const ctx = new Context(runner, config, () => {});
  fs.mkdirSync(config.stateDir, { recursive: true });
  const posts: { subject: string; body: string }[] = [];
  const hooks = { notify: async () => {}, post: async (subject: string, body: string) => { posts.push({ subject, body }); } };
  // One watch tick a minute: the snapshot is published every tick; `overload` is what the watch's load tracker says.
  const minutes = async (count: number, overloaded: boolean, since: number) => {
    for (let i = 0; i < count; i++) {
      fs.writeFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'), JSON.stringify({ version: 1, at: runner.now(), rows: [] }));
      await watchDegradedAlarm(ctx, overloaded ? { since, reason: '7 przekroczeń czasu etapów w 2 min' } : {}, hooks);
      await runner.sleep(60_000);
    }
  };
  const started = runner.now();
  // Dev 15.12: overloaded for most of each hour, recovering for a couple of minutes in between (agentctl-22…30: one post an hour).
  for (let hour = 0; hour < 6; hour++) {
    await minutes(55, true, runner.now());
    await minutes(5, false, 0);
  }
  assert.deepEqual(posts.map(post => post.subject), ['Watch zdegradowany'], 'one notice while the state did not change for the owner');
  await minutes(12, false, 0);
  assert.deepEqual(posts.map(post => post.subject), ['Watch zdegradowany', 'Watch znowu nadąża']);
  assert.match(posts[1]!.body, /incydent trwał 5 h 55 min/);
  assert.deepEqual(readJournal(config).map(entry => entry.kind), ['watch-degraded', 'watch-recovered']);
  // A new incident more than DEGRADED_WALL_MIN_GAP_MS after the last notice is posted, start and end.
  await minutes(15, true, runner.now());
  await minutes(12, false, 0);
  assert.deepEqual(posts.map(post => post.subject).slice(2), ['Watch zdegradowany', 'Watch znowu nadąża']);
  // One more right after it, within the rate limit: journaled, but neither its start nor its end is posted.
  await minutes(15, true, runner.now());
  await minutes(12, false, 0);
  assert.equal(posts.length, 4);
  assert.equal(readJournal(config).filter(entry => entry.kind === 'watch-degraded').length, 3);
  assert.ok(runner.now() - started > 6 * 60 * 60_000);
});
