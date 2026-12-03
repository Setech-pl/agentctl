import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { composerFixture } from './composer-fixture.ts';
import { Context } from '../src/core/context.ts';
import { computeStats, foldHistory } from '../src/core/history.ts';
import type { HistoryRecord } from '../src/core/history.ts';
import { newTasks } from '../src/core/new.ts';
import { launchEnvironment } from '../src/core/safety.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { collectStatus } from '../src/core/status.ts';
import { readTaskRecord } from '../src/core/taskstore.ts';
import { renderStatusTable } from '../src/render.ts';
import { agentHomes } from '../src/core/usage-sources.ts';
import { localDay } from '../src/core/usage-parse.ts';
import { DiskRunner, FakeTmux, makeConfig, makeContext, seedTask, useScratch } from './helpers.ts';

/*
 * SPEED0277-GUARD (owner decision 2026-11-29 07:46: speed must be Standard). In 0.27.6 a Codex task started with whatever speed the
 * Codex config or the model's default service tier gave (gpt-6.2-astra and gpt-6.1-terra default to Fast), and a task running Fast
 * or Ultrafast looked like any working task. Only APIs that exist in 0.27.6 are imported, so the proof fails on the assertions.
 */
const scratch = useScratch();
const FAST = composerFixture('• Working (12s • esc to interrupt)\n\n› \n\n  gpt-6.2-astra high · fast · 98% context left\n');
const ULTRA = composerFixture('• Working (3s • esc to interrupt)\n\n› \n\n  gpt-6.2-sol medium · ultrafast · 97% context left\n');
const STD = composerFixture('• Working (40s • esc to interrupt)\n\n› \n\n  gpt-6.2-astra high · standard · 90% context left\n');

function setup(name: string, yaml = '') {
  const root = scratch.sub(name);
  const repo = scratch.sub(`${name}/app`);
  const config = makeConfig(root, `providers: [claude, codex]\n${yaml}`);
  const tmux = new FakeTmux();
  const runner = new DiskRunner({ dryRun: false, startTime: Date.UTC(2026, 10, 29, 8, 0, 0), respond: tmux.respond });
  const ctx = new Context(runner, config, () => {});
  const live = (task: string, screen: string, extra: Parameters<typeof seedTask>[2] = {}) => {
    const worktree = path.join(root, `wt-${task.toLowerCase()}`);
    fs.mkdirSync(worktree, { recursive: true });
    seedTask(config, task, { agent: 'codex', model: 'gpt-6.2-astra', effort: 'high', repos: [{ path: repo, worktree }], ...extra });
    return tmux.add(task.toLowerCase(), screen);
  };
  const codexOrder = (task: string, host?: string) => ({ task, agent: 'codex' as const, model: 'gpt-6.2-sol', effort: 'medium' as const, ...(host ? { host } : {}) });
  return { root, repo, config, tmux, runner, ctx, live, codexOrder };
}

describe('SPEED0277-GUARD: Codex runs at Standard speed', () => {
  it('SPEED0277-GUARD: every Codex launch forces Standard with the CLI overrides, after the user flags', async () => {
    const root = scratch.sub('launch');
    const repo = scratch.sub('launch/app');
    const config = makeConfig(root, 'providers: [claude, codex]\nagents:\n  codex:\n    flags: [-c, service_tier="fast"]\n');
    const { ctx, runner } = makeContext(config, {
      respond: (cmd, args) => {
        if (cmd === 'tmux' && (args[0] === 'has-session' || args[0] === 'list-windows')) return { code: 1 };
        if (cmd === 'git' && args.includes('--quiet')) return { code: 1 };
        if (cmd === 'git' && args.includes('--verify')) return { code: 0, stdout: 'base-oid' };
        if (cmd === 'tmux' && args[0] === 'capture-pane') return { stdout: composerFixture('› Ask Codex to do anything\n') };
        return undefined;
      },
    });
    const text = `---\ntask: CX-1\nagent: codex\nclass: escalate\nrepos:\n  - {path: ${repo}, worktree: ${repo}-wt1}\n---\nGo.\n`;
    await newTasks(ctx, splitSpecs(text).map((raw) => resolveSpec(raw, { config, loadProject: () => undefined })));
    const script = runner.written.get(path.join(config.stateDir, 'cx-1/start.sh'))!;
    assert.match(script, /exec codex .*-c 'service_tier="fast"' -c 'service_tier="default"' -c features\.fast_mode=false -c features\.ultrafast_mode=false/);
  });

  it('SPEED0277-GUARD: a Fast footer makes the task needs-attention with "speed fast, expected standard"; status shows the speed', async () => {
    const s = setup('fast');
    s.live('CX-2', FAST);
    const row = (await collectStatus(s.ctx, { progress: false })).find((r) => r.task === 'CX-2')!;
    assert.equal(row.state, 'needs-attention');
    assert.match(row.hint ?? '', /speed fast, expected standard/);
    assert.equal((row as { speed?: string }).speed, 'fast');
    assert.match(renderStatusTable([row]).join('\n'), /codex\/gpt-6\.2-astra\/high \[fast\]/);
    assert.equal(readTaskRecord(s.config, 'cx-2')?.speed, 'fast');
  });

  it('SPEED0277-GUARD: no further Codex start on that host until a Standard reading; Claude still starts', async () => {
    const s = setup('hold');
    const w = s.live('CX-3', ULTRA);
    await collectStatus(s.ctx, { progress: false });
    assert.throws(() => launchEnvironment(s.config, s.codexOrder('CX-4'), {}), /codex speed ultrafast w CX-3 na local, oczekiwano standard/);
    assert.doesNotThrow(() => launchEnvironment(s.config, { task: 'CL-1', agent: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' }, {}));
    w.screen = STD;
    const row = (await collectStatus(s.ctx, { progress: false })).find((r) => r.task === 'CX-3')!;
    assert.notEqual(row.state, 'needs-attention');
    assert.doesNotThrow(() => launchEnvironment(s.config, s.codexOrder('CX-4'), {}));
  });

  it('SPEED0277-GUARD: the session log of the task gives the speed when the footer shows none', async () => {
    const s = setup('log');
    s.live('CX-5', composerFixture('• Working (5s • esc to interrupt)\n\n› \n'));
    const id = '019a0000-0000-7000-8000-000000000005';
    fs.writeFileSync(path.join(s.config.stateDir, 'cx-5', 'sessions.json'), JSON.stringify({ codex: [{ id }] }));
    const dir = path.join(agentHomes(s.config).codex, 'sessions', ...localDay(s.runner.now()).split('-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `rollout-2026-11-29T08-00-00-${id}.jsonl`), [
      JSON.stringify({ timestamp: '2026-11-29T08:00:00.000Z', type: 'session_meta', payload: { id, cwd: s.root, cli_version: '0.172.0' } }),
      JSON.stringify({ timestamp: '2026-11-29T08:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-6.2-astra', effort: 'high', service_tier: 'priority' } }),
    ].join('\n') + '\n');
    const row = (await collectStatus(s.ctx, { progress: false })).find((r) => r.task === 'CX-5')!;
    assert.equal(row.state, 'needs-attention');
    assert.match(row.hint ?? '', /speed fast, expected standard/);
  });

  it('SPEED0277-GUARD: providers_config.codex.allowed_speeds is accepted and widens the guard; stats count the speeds', async () => {
    const s = setup('allowed', 'providers_config:\n  codex: {allowed_speeds: [standard, fast]}\n');
    s.live('CX-6', FAST);
    const row = (await collectStatus(s.ctx, { progress: false })).find((r) => r.task === 'CX-6')!;
    assert.notEqual(row.state, 'needs-attention');
    assert.throws(() => makeConfig(scratch.sub('bad-speeds'), 'providers_config:\n  codex: {allowed_speeds: [turbo]}\n'), /allowed_speeds must be a non-empty list/);
    const base = { v: 1, at: '2026-11-29T09:00:00.000Z', cohort: null, project: null, started: '2026-11-29T08:00:00.000Z', reportAt: null, closedAt: null, cancelledAt: null, event: 'report', requested: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium' }, effective: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium' } };
    const groups = computeStats(foldHistory([{ ...base, task: 'A-1', speed: 'standard' }, { ...base, task: 'A-2', speed: 'fast' }] as unknown as HistoryRecord[]));
    assert.deepEqual((groups[0] as { speeds?: Record<string, number> }).speeds, { standard: 1, fast: 1 });
  });
});
