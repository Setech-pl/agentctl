import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { newTasks } from '../src/core/new.ts';
import type { ExecOptions } from '../src/core/runner.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { makeConfig, makeContext, useScratch } from './helpers.ts';

/*
 * CODEXVERSION0328 (prod 12.12, Mac after a reboot): "codex CLI version check failed (exit 1): ETIMEDOUT after 5000ms" failed queued
 * starts; "tmux not found or not working (ETIMEDOUT after 5s)" too. The checks had a fixed 5 s budget and no retry.
 */
const scratch = useScratch();

function attempt(name: string, yaml: string, codexAnswers: Array<{ code: number; stdout?: string; stderr?: string }>) {
  const root = scratch.sub(name);
  const config = makeConfig(root, yaml);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const checks: number[] = [];
  const respond = (cmd: string, args: string[], opts: ExecOptions) => {
    if (cmd === 'codex' && args[0] === '--version') {
      checks.push(opts.timeoutMs ?? -1);
      return codexAnswers.shift() ?? { code: 0, stdout: 'codex-cli 0.166.0\n' };
    }
    return undefined;
  };
  const { ctx } = makeContext(config, { respond });
  const text = `---\ntask: ESCORT-ROUTES-PL-B-2\nagent: codex\nrepos:\n  - {path: ${repo}, worktree: ${path.join(root, 'wt')}}\n---\nGo.\n`;
  const specs = splitSpecs(text).map(raw => resolveSpec(raw, { config }));
  return { ctx, specs, checks };
}

const reason = async (run: Promise<unknown>): Promise<string> => run.then(() => '', (error: Error) => error.message);

it('CODEXVERSION0328: a version check that times out under load is tried once more with a 20 s budget instead of failing the start', async () => {
  const a = attempt('retry', '', [{ code: 1, stderr: 'ETIMEDOUT after 20000ms' }]);
  const failure = await reason(newTasks(a.ctx, a.specs));
  assert.doesNotMatch(failure, /version check failed/, `the start went past the check (${failure || 'started'})`);
  assert.deepEqual(a.checks, [20_000, 20_000]);
});

it('CODEXVERSION0328: the budget is tool_check_timeout_s; a real failure is not retried; two timeouts say what was tried', async () => {
  const a = attempt('config', 'tool_check_timeout_s: 45\n', [{ code: 1, stderr: 'ETIMEDOUT after 45000ms' }, { code: 1, stderr: 'ETIMEDOUT after 45000ms' }]);
  assert.match(await reason(newTasks(a.ctx, a.specs)), /codex CLI version check failed .*ETIMEDOUT.*2 attempts, 45 s each; tool_check_timeout_s/);
  assert.deepEqual(a.checks, [45_000, 45_000]);
  const b = attempt('broken', '', [{ code: 127, stderr: 'codex: command not found' }]);
  assert.match(await reason(newTasks(b.ctx, b.specs)), /codex CLI version check failed \(exit 127\)/);
  assert.equal(b.checks.length, 1, 'a missing CLI is not a timeout');
});

it('CODEXVERSION0328: a successful check is reused by the next start of the same process for ten minutes', async () => {
  const a = attempt('cache', '', []);
  await reason(newTasks(a.ctx, a.specs));
  const first = a.checks.length;
  const again = splitSpecs(`---\ntask: ESCORT-FIX-6\nagent: codex\nrepos:\n  - {path: ${a.specs[0]!.repos[0]!.path}, worktree: ${a.specs[0]!.repos[0]!.worktree}-6}\n---\nGo.\n`).map(raw => resolveSpec(raw, { config: a.ctx.config }));
  await reason(newTasks(a.ctx, again));
  assert.equal(first, 1);
  assert.equal(a.checks.length, 1, 'no second `codex --version`');
});
