import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { liveWindows } from '../src/core/plan.ts';
import { commitQueueAdd, describeQueue, planQueueAdd, queueTick, queueViews, QueueMemory, readQueue } from '../src/core/queue.ts';
import { splitSpecs } from '../src/core/spec.ts';
import { FakeTmux, makeConfig, makeContext, seedTask, specText, useScratch } from './helpers.ts';

const scratch = useScratch();
const QUEUED = 40;

/** Counts the synchronous and asynchronous free-space reads; `freeGb` is what every volume reports. */
function countStatfs(t: { mock: { method: typeof test.mock.method } }, freeGb: () => number) {
  const calls = { sync: 0, async: 0 };
  const sample = () => ({ bsize: 1024 ** 3, bavail: freeGb(), blocks: 1024, bfree: freeGb() });
  t.mock.method(fs, 'statfsSync', () => { calls.sync++; return sample(); });
  t.mock.method(fs.promises, 'statfs', async () => { calls.async++; return sample(); });
  return calls;
}

/** QUEUED independent queued local tasks on one repository, each with its own worktree, all on one volume. */
async function queued(name: string, yaml = '') {
  const config = makeConfig(scratch.sub(name), `limits: {claude: 1}\ndisk: {min_free_start_gb: 1, min_free_state_gb: 1}\n${yaml}`);
  const tmux = new FakeTmux();
  const { ctx } = makeContext(config, { respond: tmux.respond });
  const repo = scratch.sub(`${name}/repo`);
  fs.mkdirSync(`${repo}/.git`, { recursive: true });
  const text = Array.from({ length: QUEUED }, (_, i) => specText({ task: `PS-${i}`, agent: 'claude' }, repo).replace(`${repo}-wt`, `${repo}-wt-${i}`)).join('');
  const plan = await planQueueAdd(ctx, splitSpecs(text, 'fixture'));
  await commitQueueAdd(ctx, plan.items);
  assert.equal(readQueue(config).length, QUEUED);
  return { config, ctx, tmux };
}

test('PLACESTATFS0336: a queue view reads the free space of a volume once, not once per queued entry', async t => {
  const f = await queued('view');
  const calls = countStatfs(t, () => 256);
  const views = describeQueue(f.config, readQueue(f.config), await liveWindows(f.ctx), []);
  assert.equal(views.length, QUEUED);
  assert.ok(calls.sync <= 1, `one synchronous statfs for the one device, got ${calls.sync} for ${QUEUED} queued entries`);
});

test('PLACESTATFS0336: the watch/MCP queue path samples free space asynchronously, once per device, and still holds on a low disk', async t => {
  const f = await queued('watch');
  let free = 256;
  const calls = countStatfs(t, () => free);
  const views = await queueViews(f.ctx);
  assert.equal(calls.sync, 0, 'no synchronous statfs on the watch path');
  assert.ok(calls.async >= 1 && calls.async <= 2, `one asynchronous read per device, got ${calls.async}`);
  assert.ok(views.every(v => !/dysk/.test(v.condition.text)), views.map(v => v.condition.text).join('\n'));
  free = 0.5;
  calls.async = 0;
  const low = await queueViews(f.ctx);
  assert.equal(calls.sync, 0);
  assert.ok(calls.async >= 1 && calls.async <= 2);
  assert.ok(low.every(v => /wstrzymane: dysk 0 GB < 1 GB/.test(v.condition.text)), low.map(v => v.condition.text).join('\n'));
});

test('PLACESTATFS0336: a watch queue tick with a full window limit does no synchronous statfs for its queued entries', async t => {
  const f = await queued('tick');
  // The one claude window is taken: nothing starts, the tick still describes every queued entry (held orders).
  const busy = f.tmux.add('busy', 'Working (esc to interrupt)\n');
  seedTask(f.config, 'BUSY', { windowId: busy.id });
  const calls = countStatfs(t, () => 256);
  await queueTick(f.ctx, new QueueMemory(), { notify: async () => {} });
  assert.equal(calls.sync, 0, `synchronous statfs calls in one tick with ${QUEUED} queued entries`);
  assert.ok(calls.async <= 2 * 3, `asynchronous reads stay per device, got ${calls.async}`);
  assert.equal(readQueue(f.config).filter(e => e.status === 'queued').length, QUEUED, 'nothing started');
});
