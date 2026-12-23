import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it, mock } from 'node:test';
import { commandStageRemaining } from '../src/core/command-stage.ts';
import { Context } from '../src/core/context.ts';
import { planResume, resumeTasks } from '../src/core/resume.ts';
import type { ExecOptions } from '../src/core/runner.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
const SELF = ['/usr/bin/env', '/opt/node/bin/node', '--experimental-strip-types', '--no-warnings', '/opt/agentctl/bin/agentctl.ts'];

it('PROTECT0334: a resume whose admission used up its command budget still protects its event and launch scripts and starts', async () => {
  const root = scratch.sub('protect');
  const config = makeConfig(root, '');
  const tmux = new FakeTmux();
  let armed = false;
  /** Like RealRunner, a command whose start-phase budget is used up fails before it runs. */
  class BudgetRunner extends DiskRunner {
    override async exec(cmd: string, args: string[], opts: ExecOptions = {}) {
      if (armed && cmd === 'tmux' && args.includes('list-windows')) {
        // MERGE-TRAIN-NC-3: the admission (start.lock held by busy queue starts, the window listing) takes the whole 30 s.
        armed = false;
        mock.timers.setTime(Date.now() + 30_500);
      }
      if (commandStageRemaining() <= 0) return { code: 1, stdout: '', stderr: 'ETIMEDOUT or interrupted before launch' };
      return super.exec(cmd, args, opts);
    }
  }
  const runner = new BudgetRunner({ dryRun: false, respond: tmux.respond });
  const ctx = new Context(runner, config, () => {});
  const worktree = path.join(root, 'wt', 'merge-train-nc-3');
  fs.mkdirSync(worktree, { recursive: true });
  const record = seedTask(config, 'MERGE-TRAIN-NC-3', { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high', repos: [{ path: path.join(root, 'app'), worktree }] });
  const plan = await planResume(ctx, ['MERGE-TRAIN-NC-3']);
  assert.deepEqual(plan.items.map(item => item.task), ['MERGE-TRAIN-NC-3']);
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    armed = true;
    const results = await resumeTasks(ctx, plan, { self: SELF as never });
    assert.equal(armed, false, 'the admission listed the windows');
    assert.deepEqual(results.map(result => [result.task, result.outcome === 'failed' ? result.detail : 'ok']), [['MERGE-TRAIN-NC-3', 'ok']]);
  } finally { mock.timers.reset(); }
  const dir = path.join(config.stateDir, record.window);
  assert.equal(fs.statSync(path.join(dir, 'codex-notify.sh')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'start.sh')).mode & 0o777, 0o700);
  assert.ok(tmux.windows.some(window => window.name === record.window));
});
