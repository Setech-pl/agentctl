import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { DiskRunner, FakeTmux, makeConfig, runCli, useScratch } from './helpers.ts';

/*
 * WATCHDOG0328 (prod 12.12, Mac): an external launchd watchdog judged the watch by the age of the snapshot's data. Under overload the
 * watch published only degraded snapshots, so the data age kept growing (356 s → 5404 s) and the watchdog killed the live watch every
 * ten minutes, in the middle of queue starts. The verdict a watchdog must use, and a reference script that follows it.
 */
const scratch = useScratch();
const SCRIPT = path.resolve(import.meta.dirname, '..', 'docs', 'examples', 'agentctl-watchdog.sh');

function instance(name: string) {
  const config = makeConfig(scratch.sub(name), 'watch: {stale_alarm_s: 300}\n');
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux(config.session).respond });
  fs.mkdirSync(config.stateDir, { recursive: true });
  const snapshot = (fields: Record<string, unknown>) => fs.writeFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'), JSON.stringify({ version: 1, rows: [], ...fields }));
  return { config, runner, snapshot };
}

it('WATCHDOG0328: an overloaded watch with old data but fresh publications is degraded (exit 1), never a restart', async () => {
  const { watchHealthReport } = await import('../src/core/watch-health.ts');
  const w = instance('degraded');
  const now = w.runner.now();
  w.snapshot({ at: now - 5404_000, degraded: 'overload', degraded_at: now - 20_000, overload: { since: now - 3600_000, reason: '9 przekroczeń czasu etapów w 2 min', shed: ['usage'] } });
  const report = watchHealthReport(w.config, now, () => true, { pid: 4242 });
  assert.deepEqual([report.verdict, report.exitCode, report.restart], ['degraded', 1, false]);
  assert.equal(report.dataAgeS, 5404);
  assert.match(report.overload ?? '', /przekroczeń/);
  assert.match(report.note ?? '', /do not restart/);
  const cli = await runCli(w.config, w.runner, ['watch', '--health', '--json']);
  assert.equal(cli.code, 1);
  assert.equal(JSON.parse(cli.stdout.trim()).verdict, 'degraded');
});

it('WATCHDOG0328: stale waits while the watch process runs; a stale watch whose process is gone, or a long silence, is dead (exit 4)', async () => {
  const { watchHealthReport } = await import('../src/core/watch-health.ts');
  const w = instance('dead');
  const now = w.runner.now();
  w.snapshot({ at: now - 200_000 });
  assert.deepEqual([watchHealthReport(w.config, now, () => true, { pid: 4242 }).verdict, watchHealthReport(w.config, now, () => true, { pid: 4242 }).exitCode], ['stale', 3]);
  const gone = watchHealthReport(w.config, now, () => false, { pid: 4242 });
  assert.deepEqual([gone.verdict, gone.exitCode, gone.restart], ['dead', 4, true]);
  w.snapshot({ at: now - 400_000 });
  assert.equal(watchHealthReport(w.config, now, () => true, { pid: 4242 }).verdict, 'dead');
  w.snapshot({ at: now - 5_000 });
  assert.deepEqual([watchHealthReport(w.config, now, () => true).verdict, watchHealthReport(w.config, now, () => true).exitCode], ['ok', 0]);
});

function fakeAgentctl(dir: string): string {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'agentctl'), [
    '#!/bin/sh',
    'if [ "$1 $2" = "watch --health" ]; then echo "verdict $FAKE_CODE"; exit "$FAKE_CODE"; fi',
    'if [ "$1 $2 $3" = "watch --tmux --restart" ]; then echo restarted >>"$RESTARTS"; exit 0; fi',
    'exit 9',
  ].join('\n'), { mode: 0o755 });
  return bin;
}

it('WATCHDOG0328: the reference watchdog restarts only a dead watch, then holds off for the grace period and backs off', () => {
  assert.ok(fs.existsSync(SCRIPT), 'docs/examples/agentctl-watchdog.sh is shipped');
  const dir = scratch.sub('script');
  const bin = fakeAgentctl(dir), restarts = path.join(dir, 'restarts');
  const t0 = 1_800_000_000;
  const run = (code: number, at: number) => {
    const r = spawnSync('sh', [SCRIPT], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, WATCHDOG_STATE: path.join(dir, 'state'), FAKE_CODE: String(code), RESTARTS: restarts, AGENTCTL_WATCHDOG_NOW: String(at) }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return fs.existsSync(restarts) ? fs.readFileSync(restarts, 'utf8').split('\n').filter(Boolean).length : 0;
  };
  assert.equal(run(1, t0), 0, 'degraded: alive, not restarted');
  assert.equal(run(3, t0 + 120), 0, 'stale: wait');
  assert.equal(run(2, t0 + 240), 0, 'unknown: nothing to judge');
  assert.equal(run(124, t0 + 360), 0, 'the health check itself timed out: do nothing');
  assert.equal(run(4, t0 + 480), 1, 'dead: restart');
  assert.equal(run(4, t0 + 600), 1, 'within the grace period after a restart');
  assert.equal(run(4, t0 + 480 + 600), 2, 'still dead after the grace period: second restart');
  assert.equal(run(4, t0 + 1080 + 900), 2, 'the second wait is doubled (1200 s)');
  assert.equal(run(4, t0 + 1080 + 1200), 3);
  assert.equal(run(0, t0 + 5000), 3, 'ok resets the back-off');
  assert.equal(run(4, t0 + 5100), 4, 'a later death is restarted at once: ok reset the back-off');
  assert.equal(run(4, t0 + 5100 + 599), 4, 'then the grace period holds again');
  assert.equal(run(4, t0 + 5100 + 600), 5, 'single grace, not the old doubled wait');
  const log = fs.readFileSync(path.join(dir, 'state', 'watchdog.log'), 'utf8');
  assert.match(log, /degraded \(alive, not restarted\)/);
  assert.match(log, /restart held back/);
});
