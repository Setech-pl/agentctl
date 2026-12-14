import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { DiskRunner, FakeTmux, fakeWatcher, makeConfig, seedTask, useScratch } from './helpers.ts';
import { liveWindows } from '../src/core/plan.ts';
import { collectLimits, renderLimits } from '../src/core/limits.ts';
import { checkHostLimit } from '../src/core/host-limits.ts';
import { collectStatus } from '../src/core/status.ts';
import { renderStatusTable } from '../src/render.ts';

/*
 * RRSLOT0331 (prod 14.12): tasks with a complete report kept their provider and host slots until someone closed them (2 Claude,
 * 2 Codex and 3 GLM slots while 12 tasks waited): the slot was released only when the screen read idle, so a window with a
 * background shell or a spinner left on screen held it forever. A pulled report releases at once, an unpulled one after
 * limits.report_ready_grace_m (default 30 min); the window, worktree and report stay.
 */
const scratch = useScratch();
const working = fs.readFileSync(new URL('./fixtures/screen-claude-sonnet-high-running.txt', import.meta.url), 'utf8');

function world(name: string, yaml = '') {
  const config = makeConfig(scratch.sub(name), `capacity: {snapshot: false, codex_refresh: false}\nlimits: {claude: 1${yaml}}\n`);
  fakeWatcher(config);
  const tmux = new FakeTmux();
  const runner = new DiskRunner({ dryRun: false, startTime: Date.now(), respond: tmux.respond });
  return { config, tmux, runner, ctx: new Context(runner, config, () => {}) };
}

function readyTask(w: ReturnType<typeof world>, opts: { pulled?: boolean; ageMin?: number; perf?: boolean } = {}) {
  const now = w.runner.now();
  const reportAt = now - (opts.ageMin ?? 1) * 60_000;
  const record = seedTask(w.config, 'READY', { attemptStarted: new Date(reportAt - 3600_000).toISOString(), ...(opts.pulled ? { pulled: new Date(reportAt + 1000).toISOString() } : {}), ...(opts.perf ? { perf: { exclusive: true } as never } : {}) });
  fs.mkdirSync(path.dirname(record.report), { recursive: true });
  fs.writeFileSync(record.report, 'Werdykt: PASS\n<!-- agentctl:report-end -->\n');
  fs.utimesSync(record.report, reportAt / 1000, reportAt / 1000);
  // The agent's screen never reads idle again: a spinner left by a background shell.
  w.tmux.add('ready', working);
  return record;
}

it('RRSLOT0331: a pulled report releases its provider and host slot at once, whatever the screen shows', async () => {
  const w = world('pulled');
  readyTask(w, { pulled: true });
  const live = await liveWindows(w.ctx);
  const slot = live.find(s => s.window === 'ready')!;
  assert.deepEqual([slot.counted, slot.released], [false, 'pulled']);
  const load = collectLimits(w.config, live).providers.find(p => p.agent === 'claude')!;
  assert.deepEqual([load.used, load.free, load.released], [0, 1, ['READY']]);
  assert.equal(checkHostLimit({ ...w.config, localHost: { limits: { claude: 1 }, maxTotal: 1 } } as never, { agent: 'claude' }, live), undefined);
  assert.match(renderLimits(collectLimits(w.config, live)).join('\n'), /report-ready \(not counted\) \(READY\)/);
  const rows = await collectStatus(w.ctx, { progress: false });
  assert.equal(rows[0]!.slotReleased, 'pulled');
  assert.match(renderStatusTable(rows).join('\n'), /working · report-ready \(not counted\)/);
});

it('RRSLOT0331: an unpulled complete report counts until the grace passes, then stops counting; the window stays', async () => {
  const fresh = world('fresh');
  readyTask(fresh, { ageMin: 5 });
  const live = await liveWindows(fresh.ctx);
  assert.equal(live.find(s => s.window === 'ready')!.counted, undefined);
  const rows = await collectStatus(fresh.ctx, { progress: false });
  const load = collectLimits(fresh.config, live, fresh.runner.now(), false, rows).providers.find(p => p.agent === 'claude')!;
  assert.equal(load.used, 1);
  assert.match(renderLimits(collectLimits(fresh.config, live, fresh.runner.now(), false, rows)).join('\n'), /report-ready READY \(counted until [\d-]+ \d\d:\d\d\)/);

  const old = world('grace');
  readyTask(old, { ageMin: 31 });
  const after = await liveWindows(old.ctx);
  assert.deepEqual([after.find(s => s.window === 'ready')!.counted, after.find(s => s.window === 'ready')!.released], [false, 'grace']);
  assert.equal(collectLimits(old.config, after).providers.find(p => p.agent === 'claude')!.used, 0);
  assert.ok(old.tmux.windows.some(win => win.name === 'ready'), 'the window is left alone');
});

it('RRSLOT0331: the grace is configurable; report_ready_grace_m: off and count_report_ready: true keep the old counting', async () => {
  const short = world('short', ', report_ready_grace_m: 2');
  readyTask(short, { ageMin: 5 });
  assert.equal((await liveWindows(short.ctx)).find(s => s.window === 'ready')!.released, 'grace');
  const off = world('off', ', report_ready_grace_m: off');
  readyTask(off, { pulled: true, ageMin: 120 });
  assert.equal(collectLimits(off.config, await liveWindows(off.ctx)).providers.find(p => p.agent === 'claude')!.used, 1);
  const all = world('all', ', count_report_ready: true');
  readyTask(all, { pulled: true, ageMin: 120 });
  assert.equal(collectLimits(all.config, await liveWindows(all.ctx)).providers.find(p => p.agent === 'claude')!.used, 1);
  assert.equal(world('default').config.reportReadyGraceM, 30);
  assert.throws(() => makeConfig(scratch.sub('bad'), 'limits: {report_ready_grace_m: -1}\n'), /report_ready_grace_m/);
});

it('PERFSLOT0332: a report released while its screen still works frees the slot, never the exclusive perf reservation', async () => {
  const w = world('perf');
  readyTask(w, { pulled: true, perf: true });
  const live = await liveWindows(w.ctx);
  const slot = live.find(s => s.window === 'ready')!;
  assert.deepEqual([slot.counted, slot.released, slot.perf, slot.reportReady], [false, 'pulled', true, undefined]);
  const host = { ...w.config, localHost: { limits: { claude: 2 }, maxTotal: 2 } } as never;
  // The slot is free for an ordinary start, but the window may still run its benchmark: perf stays exclusive.
  assert.equal(checkHostLimit(host, { agent: 'claude' }, live), 'host local limit reached: exclusive perf reservation');
  assert.match(checkHostLimit(host, { agent: 'claude', perf: true }, live.map(s => s.window === 'ready' ? { ...s, perf: false } : s)) ?? '', /perf waiting for 1 running task/);
  assert.equal(collectLimits(w.config, live).providers.find(p => p.agent === 'claude')!.working.length, 0);
});
