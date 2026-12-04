import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { autoGcCandidates } from '../src/core/auto-gc.ts';
import { AutoGcRun } from '../src/core/auto-gc-run.ts';
import { Context } from '../src/core/context.ts';
import { planGc, renderGc } from '../src/core/gc.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();

it('GCINSTANCE0279: gc and auto-gc never remove the cwd/install of a running agentctl process or a configured instance (gc.protect), node_modules included; the preview says "protected: instance"', async () => {
  const root = scratch.sub('gc-instance');
  // devtest: the dev instance's worktree (gc.protect); running: the install of a running agentctl process; free: an ordinary finished worktree.
  const [devtest, running, free] = ['devtest', 'running', 'free'].map(name => ({ path: scratch.sub(`gc-instance/${name}-repo`), worktree: scratch.sub(`gc-instance/${name}-wt`), base: 'main' }));
  const config = makeConfig(root, `gc: {protect: [${devtest!.worktree}]}\n`);
  seedTask(config, 'DONE', { closed: true, repos: [devtest!, running!, free!] });
  // Two stale node_modules store entries; the dev worktree's node_modules is a symlink into the first.
  const store = path.join(path.dirname(config.path), 'nm-store', `agentctl-${'a'.repeat(16)}`);
  const [linked, unused] = ['1', '2'].map(n => path.join(store, `${n.repeat(64)}-${'b'.repeat(16)}`));
  for (const entry of [linked!, unused!]) {
    fs.mkdirSync(path.join(entry, 'node_modules', 'yaml'), { recursive: true });
    const old = new Date(Date.now() - 30 * 86_400_000);
    fs.utimesSync(entry, old, old);
  }
  fs.symlinkSync(path.join(linked!, 'node_modules'), path.join(devtest!.worktree, 'node_modules'));
  const tmux = new FakeTmux();
  const runner = new DiskRunner({ dryRun: false, startTime: Date.now(), respond: (cmd, args, opts) => {
    if (cmd === 'ps') return { stdout: `  4242 node ${running!.worktree}/bin/agentctl.ts watch --supervise\n  4243 /usr/bin/vim notes.md\n` };
    if (cmd === 'lsof') return { stdout: 'p4242\nfcwd\nn/nonexistent-watch-cwd\n' };
    if (cmd !== 'git') return tmux.respond(cmd, args, opts);
    if (args.includes('status') || args.includes('rev-list')) return { stdout: args.includes('rev-list') ? '0' : '' };
    if (args.includes('@{upstream}')) return { code: 1 };
    if (args.includes('--abbrev-ref')) return { stdout: 'agent/done' };
    return {};
  } });
  const ctx = new Context(runner, config, () => {});
  const plan = await planGc(ctx, { cachedSizes: true });
  const targets = plan.items.map(i => i.target);
  assert.ok(targets.includes(free!.worktree), 'an ordinary finished worktree is still a candidate');
  assert.ok(targets.includes(unused!), 'an unused store entry is still a candidate');
  for (const kept of [devtest!.worktree, running!.worktree, linked!]) {
    assert.ok(!targets.includes(kept), `${kept} must not be removed`);
    assert.match(plan.skipped.find(s => s.target === kept)?.reason ?? '', /^protected: instance \(/, kept);
  }
  assert.match(renderGc(plan, { verbose: true } as never).join('\n'), /protected: instance/);
  const auto = await autoGcCandidates(ctx, new AutoGcRun(ctx, config.disk.autoGc), 'node-modules', 7 * 86_400_000);
  assert.deepEqual(auto.items.map(i => i.target), [unused!]);
  assert.match(auto.skipped.find(s => s.target === linked)?.reason ?? '', /^protected: instance/);
});
