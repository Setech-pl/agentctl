import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import type { CliDeps } from '../src/cli.ts';
import { GATE_MARKER, renderGateWait, waitForGates, writeGateMarker } from '../src/core/gate-wait.ts';
import type { GateMarker } from '../src/core/gate-wait.ts';
import { useScratch } from './helpers.ts';

/* `agentctl gate wait`: one blocking call per <= 10 minutes on the gate of $AGENTCTL_LIVE_CACHE instead of polling it. Fake clock, fake pids. */
const scratch = useScratch();
const SHA = 'a'.repeat(40);

function gate(name: string, pid = 4242, tier = 'quick') {
  const cache = scratch.sub(name);
  const runId = `1795900000000-${pid}`;
  const dir = path.join(cache, 'gate-results', SHA);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, `${tier}-${runId}-5-tests-current.log`);
  fs.writeFileSync(log, Array.from({ length: 30 }, (_, i) => `line ${i + 1}\nGATE_EVENT {"type":"test:pass"}\n\u001b[?25h`).join('\n') + '\n');
  const marker: GateMarker = { pid, tier, sha: SHA, runId, started: '2026-11-28T21:00:00.000Z', result: path.join(dir, `${tier}-${runId}.json`), step: 'tests-current', log };
  writeGateMarker(path.join(cache, `gate-work-${pid}`), marker);
  const finish = (status: 'PASS' | 'FAIL') => fs.writeFileSync(marker.result, JSON.stringify({ status, counts: { pass: 10, fail: status === 'PASS' ? 0 : 1, skip: 0 }, durationMs: 1234, ...(status === 'FAIL' ? { error: 'Error: Tests failed on current' } : {}) }));
  return { cache, marker, finish };
}

function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms: number) => { t += Math.max(ms, 1); }, advance: (ms: number) => { t += ms; } };
}

describe('gate wait', () => {
  it('blocks until the gate ends, then prints its result, the log tail and exit code 0', async () => {
    const g = gate('pass');
    const c = clock();
    let alive = true, polls = 0;
    const result = await waitForGates(g.cache, 600, { now: c.now, alive: () => alive, sleep: async (ms) => { await c.sleep(ms); if (++polls === 3) { alive = false; g.finish('PASS'); } } });
    assert.deepEqual([result.state, result.exitCode, result.runs[0]?.status], ['finished', 0, 'PASS']);
    const text = renderGateWait(result, g.cache, 600).join('\n');
    assert.match(text, /gate quick PASS sha=aaaaaaaaaaaa pass=10 fail=0 skip=0 duration=1234ms/);
    assert.match(text, /line 30\n---\nexit code: 0$/);
    assert.doesNotMatch(text, /line 10\n/);
    assert.doesNotMatch(text, /GATE_EVENT|\u001b/, 'reporter lines and control sequences are left out');
    assert.match(text, /line 11\nline 12\n/);
    assert.equal(polls, 3);
  });

  it('a FAIL ends the wait with exit code 1 and the gate error', async () => {
    const g = gate('fail');
    const c = clock();
    let alive = true;
    const result = await waitForGates(g.cache, 600, { now: c.now, alive: () => alive, sleep: async (ms) => { await c.sleep(ms); alive = false; g.finish('FAIL'); } });
    assert.equal(result.exitCode, 1);
    assert.match(renderGateWait(result, g.cache, 600).join('\n'), /gate quick FAIL[\s\S]*Tests failed on current/);
  });

  it('the timeout returns exit code 124 with the running step and asks for another call', async () => {
    const g = gate('slow');
    const c = clock();
    const result = await waitForGates(g.cache, 30, { now: c.now, sleep: c.sleep, alive: () => true });
    assert.deepEqual([result.state, result.exitCode], ['timeout', 124]);
    const text = renderGateWait(result, g.cache, 30).join('\n');
    assert.match(text, /still running sha=aaaaaaaaaaaa step=tests-current/);
    assert.match(text, /call "agentctl gate wait --timeout 30" again/);
    assert.ok(c.now() - 1_000_000 <= 30_000);
  });

  it('a gate killed without a result ends with exit code 1 after a short grace', async () => {
    const g = gate('killed');
    const c = clock();
    const result = await waitForGates(g.cache, 600, { now: c.now, sleep: c.sleep, alive: () => false });
    assert.equal(result.runs[0]?.status, 'ended-without-result');
    assert.equal(result.exitCode, 1);
  });

  it('with no gate running the newest result answers; an empty cache exits 2', async () => {
    const g = gate('done');
    g.finish('PASS');
    fs.renameSync(path.join(g.cache, 'gate-work-4242', GATE_MARKER), path.join(g.cache, 'gate-work-4242', 'old-marker.json'));
    const c = clock();
    const result = await waitForGates(g.cache, 600, { now: c.now, sleep: c.sleep, alive: () => false, startGraceMs: 4000 });
    assert.deepEqual([result.state, result.exitCode, result.runs[0]?.status], ['none', 0, 'PASS']);
    assert.match(renderGateWait(result, g.cache, 600)[0]!, /no gate is running .*; the newest result:/);
    assert.ok(c.now() - 1_000_000 <= 4000, 'waits only the start grace for a gate to appear');
    const empty = await waitForGates(scratch.sub('empty'), 600, { now: c.now, sleep: c.sleep, startGraceMs: 0 });
    assert.equal(empty.exitCode, 2);
  });

  it('the CLI needs AGENTCTL_LIVE_CACHE (or --cache) and a timeout of at most 600 s', async () => {
    const out: string[] = [], err: string[] = [];
    const deps = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), readStdin: () => '', stdinIsTTY: false, env: {} } as unknown as CliDeps;
    assert.equal(await main(['gate', 'wait', '--timeout', '601'], deps), 1);
    assert.match(err.join(''), /--timeout must be a whole number of seconds from 1 to 600/);
    assert.equal(await main(['gate', 'wait'], deps), 1);
    assert.match(err.join(''), /AGENTCTL_LIVE_CACHE is not set/);
    const g = gate('cli');
    g.finish('PASS');
    fs.renameSync(path.join(g.cache, 'gate-work-4242', GATE_MARKER), path.join(g.cache, 'gate-work-4242', 'old-marker.json'));
    assert.equal(await main(['gate', 'wait', '--timeout', '1', '--cache', g.cache], deps), 0);
    assert.match(out.join(''), /gate quick PASS[\s\S]*exit code: 0/);
  });
});
