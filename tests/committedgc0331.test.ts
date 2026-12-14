import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { applyGc, gcView, planGc, renderGc } from '../src/core/gc.ts';
import { readJournal } from '../src/core/journal.ts';
import { RealRunner, type ExecOptions } from '../src/core/runner.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

/*
 * COMMITTEDGC0331 (dev preview 14.12: 147 finished worktrees, ~18.6 GB, with 0 dirty files but commits ahead of a parent task branch):
 * the only way to free them was force_dirty per task ID. committed: true / --committed takes every clean finished worktree whose
 * commits are on a named branch; the branches stay, only the worktrees go, and the preview lists them first.
 */
const scratch = useScratch();
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function world() {
  const root = scratch.sub('committed'), repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README'), 'fixture\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'fixture');
  // The parent task's branch, and three finished child tasks built on it.
  git(repo, 'branch', 'parent-1');
  const config = makeConfig(root, '');
  const real = new RealRunner();
  class FixtureRunner extends DiskRunner {
    override async exec(cmd: string, args: string[], opts: ExecOptions = {}) {
      if (cmd === 'git') return real.exec(cmd, args, opts);
      if (cmd.endsWith('lsof')) return { code: 1, stdout: '', stderr: '' };
      if (cmd === 'ps') return { code: 0, stdout: '', stderr: '' };
      return super.exec(cmd, args, opts);
    }
  }
  const runner = new FixtureRunner({ dryRun: false, respond: new FakeTmux(config.session).respond, startTime: Date.now() });
  const ctx = new Context(runner, config, () => {});
  const child = (task: string, opts: { detached?: boolean; dirty?: boolean } = {}) => {
    const wt = path.join(root, 'wt', task.toLowerCase()), branch = task.toLowerCase();
    git(repo, 'worktree', 'add', '-b', branch, wt, 'parent-1');
    fs.writeFileSync(path.join(wt, `${branch}.txt`), `${task}\n`);
    git(wt, 'add', '.');
    git(wt, 'commit', '-m', task);
    if (opts.detached) git(wt, 'checkout', '--detach', 'HEAD');
    if (opts.detached) { fs.writeFileSync(path.join(wt, 'more.txt'), 'more\n'); git(wt, 'add', '.'); git(wt, 'commit', '-m', 'detached work'); }
    if (opts.dirty) fs.writeFileSync(path.join(wt, 'notes.txt'), 'unsaved\n');
    seedTask(config, task, { repos: [{ path: repo, worktree: wt, branch, base: 'parent-1' }], closed: true });
    return { wt, branch, head: git(wt, 'rev-parse', 'HEAD') };
  };
  return { root, repo, config, ctx, child };
}

it('COMMITTEDGC0331: committed: true removes clean finished worktrees whose commits stay on their branches; the branches stay', async () => {
  const w = world();
  const a = w.child('CHILD-A'), b = w.child('CHILD-B');
  const detached = w.child('CHILD-D', { detached: true }), dirty = w.child('CHILD-X', { dirty: true });

  const plain = await planGc(w.ctx, {});
  assert.equal(plain.items.filter(i => i.kind === 'worktree').length, 0);
  assert.match(plain.skipped.find(s => s.target === a.wt)!.reason, /requires force_dirty: \[CHILD-A\].*committed: true \/ --committed \(branches kept\)/);

  const plan = await planGc(w.ctx, { committed: true });
  const selected = plan.items.filter(i => i.kind === 'worktree');
  assert.deepEqual(selected.map(i => i.task).sort(), ['CHILD-A', 'CHILD-B']);
  assert.deepEqual(selected.map(i => i.keepBranch).sort(), ['child-a', 'child-b']);
  assert.match(selected[0]!.detail, /0 dirty files, 1 unpushed commits vs parent-1; branch child-\w kept with its commits/);
  assert.match(plan.skipped.find(s => s.target === detached.wt)!.reason, /detached checkout: its commits would be lost/);
  assert.match(plan.skipped.find(s => s.target === dirty.wt)!.reason, /1 dirty files/);
  assert.deepEqual(gcView(plan).categories.find(c => c.category === 'committed worktrees (branches kept)')?.count, 2);
  assert.match(renderGc(plan).join('\n'), /committed worktrees \(branches kept\)/);

  // A commit after the preview keeps that worktree; the others go, their branches stay at the same commits.
  fs.writeFileSync(path.join(b.wt, 'late.txt'), 'late\n'); git(b.wt, 'add', '.'); git(b.wt, 'commit', '-m', 'late');
  const result = await applyGc(w.ctx, plan);
  assert.deepEqual(result.done.filter(i => i.kind === 'worktree').map(i => i.task), ['CHILD-A']);
  assert.match(result.failed.find(f => f.item.task === 'CHILD-B')!.reason, /changed since preview/);
  assert.equal(fs.existsSync(a.wt), false);
  assert.equal(git(w.repo, 'rev-parse', `refs/heads/${a.branch}`), a.head, 'the branch keeps every commit');
  assert.ok(fs.existsSync(b.wt) && fs.existsSync(detached.wt) && fs.existsSync(path.join(dirty.wt, 'notes.txt')));
  assert.match(readJournal(w.config).map(e => e.text).join('\n'), /committed worktree removal: .*child-a \(0 dirty files, 1 commits kept on branch child-a at [0-9a-f]{40}\)/);

  // A plan made without committed cannot remove such a worktree.
  const refused = await applyGc(w.ctx, { ...plan, committed: false, items: plan.items.filter(i => i.task === 'CHILD-B') });
  assert.equal(refused.done.length, 0);
});
