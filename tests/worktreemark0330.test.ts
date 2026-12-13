import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { addWorktree } from '../src/core/git.ts';
import { RealRunner, type ExecOptions } from '../src/core/runner.ts';
import { useScratch } from './helpers.ts';

/*
 * WORKTREEMARK0330 (release gate, live-mcp-parity): a `git worktree add` that timed out left its directory, and recording the owner
 * marker asked git for the common directory a second time. That probe timed out as well and its "cannot locate git directory" error
 * replaced "git worktree add failed", so the queue showed the wrong cause and its fix hint.
 */
const scratch = useScratch();
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

it('WORKTREEMARK0330: a timed-out worktree add reports its own error and marks its residue without asking git for the common directory again', async () => {
  const source = scratch.sub('worktreemark0330/repo');
  git(source, 'init', '-b', 'main');
  fs.writeFileSync(path.join(source, 'README'), 'fixture\n');
  git(source, 'add', '.');
  git(source, 'commit', '-m', 'fixture');
  const worktree = path.join(scratch.sub('worktreemark0330'), 'wt', 'mark-5');
  let probes = 0;
  class StallingRunner extends RealRunner {
    override async exec(cmd: string, args: string[], opts: ExecOptions = {}) {
      // After the start lock resolved the common directory, every further probe times out like the stalled host did.
      if (cmd === 'git' && args.includes('--git-common-dir') && ++probes > 1) return { code: 124, stdout: '', stderr: 'ETIMEDOUT' };
      if (cmd === 'git' && args.includes('worktree') && args.includes('add')) {
        fs.mkdirSync(worktree, { recursive: true });
        fs.writeFileSync(path.join(worktree, 'partial'), 'checkout in progress');
        return { code: 124, stdout: '', stderr: 'spawnSync git ETIMEDOUT' };
      }
      return super.exec(cmd, args, opts);
    }
  }
  await assert.rejects(addWorktree(new StallingRunner(), { path: source, worktree, branch: 'mark-5', base: 'main' }, 2, 'MARK-5'),
    (error: Error & { hint?: string }) => /git worktree add failed/.test(error.message) && /git\.timeout_s/.test(error.hint ?? '') && !/cannot locate git directory/.test(error.message));
  assert.equal(probes, 1);
  // The residue is still attributable to its task, so the retry can recover it.
  const markers = fs.readdirSync(path.join(source, '.git')).filter(name => name.startsWith('agentctl-owner-'));
  assert.equal(markers.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(source, '.git', markers[0]!), 'utf8')).task, 'MARK-5');
});
