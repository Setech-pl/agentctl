import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { withCommandStage } from '../src/core/command-stage.ts';
import { withFileLock } from '../src/core/file-lock.ts';
import { addWorktree, checkRetryWorktrees, recoverInterruptedWorktrees } from '../src/core/git.ts';
import { RealRunner, type ExecOptions } from '../src/core/runner.ts';
import { pendingStarts } from '../src/core/start-lock.ts';
import type { ResolvedRepo } from '../src/core/spec.ts';
import { makeConfig, useScratch } from './helpers.ts';

/*
 * STARTRESIDUE0328 (prod 12.12, Mac): an external watchdog killed the watch every ten minutes while it was starting queued tasks. The
 * next watch found "unsafe start residue" worktrees of its own killed starts, waited on "…/agentctl-watch.log.write.lock" and
 * "…/hosts/pc.json.write.lock" whose holder PIDs (after a reboot) belonged to other processes, and kept phantom start reservations.
 */
const scratch = useScratch();

function liveProcess(t: { after: (fn: () => void) => void }): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  return new Promise(resolve => child.once('spawn', () => resolve(child.pid!)));
}

it('STARTRESIDUE0328-LOCK: a write lock whose holder PID now belongs to another process is reclaimed; a live holder keeps it', async t => {
  const dir = scratch.sub('lock');
  const file = path.join(dir, 'agentctl-watch.log.write.lock');
  const pid = await liveProcess(t);
  const old = new Date(Date.now() - 30_000);
  // The killed watch recorded its own start time; the PID is now another (live) process.
  fs.writeFileSync(file, JSON.stringify({ pid, start: 'start-of-the-killed-watch' }));
  fs.utimesSync(file, old, old);
  assert.equal(await withCommandStage(2000, undefined, () => withFileLock(file, async () => 'written', 60_000, true)), 'written');
  assert.equal(fs.existsSync(file), false);
  // A plain-PID lock written before this boot is gone with its process, whatever the PID answers now.
  fs.writeFileSync(file, String(pid));
  const beforeBoot = new Date(Date.now() - (os.uptime() + 3600) * 1000);
  fs.utimesSync(file, beforeBoot, beforeBoot);
  assert.equal(await withCommandStage(2000, undefined, () => withFileLock(file, async () => 'written', 60_000, true)), 'written');
  // The real holder (its own start time) is never robbed.
  const { processIdentity } = await import('../src/core/file-lock.ts');
  fs.writeFileSync(file, JSON.stringify({ pid, start: processIdentity(pid)!.start }));
  fs.utimesSync(file, old, old);
  await assert.rejects(withCommandStage(300, undefined, () => withFileLock(file, async () => 'stolen', 60_000, true)), /Timed out waiting for/);
  fs.rmSync(file, { force: true });
});

it('STARTRESIDUE0328-RESERVE: a start reservation of a killed starter whose PID was recycled no longer holds a slot', async t => {
  const config = makeConfig(scratch.sub('reserve'));
  fs.mkdirSync(config.stateDir, { recursive: true });
  const pid = await liveProcess(t);
  const reservation = { id: 'r1', task: 'ESCORT-FIX-5', window: 'escort-fix-5', agent: 'codex', pid, at: new Date().toISOString() };
  fs.writeFileSync(path.join(config.stateDir, 'start-reservations.json'), JSON.stringify([{ ...reservation, start: 'start-of-the-killed-watch' }]));
  assert.deepEqual(pendingStarts(config), []);
  const { processIdentity } = await import('../src/core/file-lock.ts');
  fs.writeFileSync(path.join(config.stateDir, 'start-reservations.json'), JSON.stringify([{ ...reservation, start: processIdentity(pid)!.start }]));
  assert.equal(pendingStarts(config).length, 1, 'the live starter keeps its reservation');
});

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Git runs for real; `ps` sees no agent or git process (a busy test host must not make the scenario depend on its processes). */
class QuietRunner extends RealRunner {
  override async exec(cmd: string, args: string[], opts: ExecOptions = {}) {
    if (cmd === 'ps') return { code: 0, stdout: '', stderr: '' };
    return super.exec(cmd, args, opts);
  }
}

function fixture(name: string): { repo: ResolvedRepo; receipt: string } {
  const root = scratch.sub(name), source = path.join(root, 'repo');
  fs.mkdirSync(source, { recursive: true });
  git(source, 'init', '-b', 'main');
  fs.writeFileSync(path.join(source, 'package.json'), '{}\n');
  fs.writeFileSync(path.join(source, 'README.md'), 'fixture\n');
  git(source, 'add', '.');
  git(source, 'commit', '-m', 'fixture');
  const worktree = path.join(root, 'wt', `${name}-5`);
  const admin = fs.realpathSync(path.join(source, '.git'));
  return { repo: { path: source, worktree, base: 'main' }, receipt: path.join(admin, `agentctl-checkout-${createHash('sha256').update(worktree).digest('hex')}.json`) };
}

it('STARTRESIDUE0328-CHECKOUT: a start killed before Git registered its worktree leaves an empty directory its retry clears', async () => {
  const { repo, receipt } = fixture('empty');
  const runner = new QuietRunner();
  // What the killed start left: its receipt and the directory Git had just created.
  fs.mkdirSync(repo.worktree, { recursive: true });
  fs.writeFileSync(receipt, JSON.stringify({ worktree: repo.worktree }));
  await recoverInterruptedWorktrees(runner, [repo]);
  await checkRetryWorktrees(runner, [repo]);
  await addWorktree(runner, repo);
  assert.equal(git(repo.worktree, 'rev-parse', 'HEAD'), git(repo.path, 'rev-parse', 'main'));
  assert.equal(fs.existsSync(receipt), false, 'a completed checkout drops its receipt');
});

it('STARTRESIDUE0328-CHECKOUT: a start killed mid-checkout is completed by its retry instead of failing as unsafe residue', async () => {
  const { repo, receipt } = fixture('partial');
  const runner = new QuietRunner();
  git(repo.path, 'worktree', 'add', '--detach', repo.worktree, 'main');
  const registration = git(repo.worktree, 'rev-parse', '--absolute-git-dir');
  fs.writeFileSync(path.join(registration, 'locked'), 'initializing\n');
  fs.writeFileSync(receipt, JSON.stringify({ worktree: repo.worktree }));
  fs.unlinkSync(path.join(repo.worktree, 'README.md'));
  await recoverInterruptedWorktrees(runner, [repo]);
  await checkRetryWorktrees(runner, [repo]);
  assert.equal(fs.readFileSync(path.join(repo.worktree, 'README.md'), 'utf8'), 'fixture\n');
  assert.equal(fs.existsSync(path.join(registration, 'locked')), false);
  assert.equal(fs.existsSync(receipt), false);
});

it('STARTRESIDUE0328-CHECKOUT: a directory without our receipt stays unsafe residue (never attributed, never removed)', async () => {
  const { repo } = fixture('foreign');
  fs.mkdirSync(repo.worktree, { recursive: true });
  fs.writeFileSync(path.join(repo.worktree, 'notes.txt'), 'someone else\n');
  await recoverInterruptedWorktrees(new QuietRunner(), [repo]);
  await assert.rejects(checkRetryWorktrees(new QuietRunner(), [repo]), /unsafe start residue/);
  assert.equal(fs.readFileSync(path.join(repo.worktree, 'notes.txt'), 'utf8'), 'someone else\n');
});
