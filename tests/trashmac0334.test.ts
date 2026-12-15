import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { RealRunner, type ExecOptions } from '../src/core/runner.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Run `body` as if on macOS: trash.ts reads process.platform at call time. */
async function asDarwin<T>(body: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: 'darwin' });
  try { return await body(); } finally { Object.defineProperty(process, 'platform', original); }
}

it('TRASHMAC0334: on macOS the residue of a failed start goes to ~/.Trash under a unique name even when osascript ends without a word', async () => {
  const { addWorktree, trashOwnedResidue } = await import('../src/core/git.ts');
  const root = scratch.sub('trashmac'), repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README'), 'fixture\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'fixture');
  const config = makeConfig(root, 'limits: {claude: 2}\n');
  const tmux = new FakeTmux(config.session), real = new RealRunner();
  const calls: string[] = [];
  class FixtureRunner extends DiskRunner {
    override async exec(cmd: string, args: string[], opts: ExecOptions = {}) {
      if (cmd === 'git' || cmd === 'sh') return real.exec(cmd, args, opts);
      // FORT-INT-3 (0.27.18): osascript run by the watch from a detached tmux server ended with no output ("exit 1").
      if (cmd === 'osascript' || cmd === 'trash' || cmd === 'gio') { calls.push(cmd); return { code: 1, stdout: '', stderr: '' }; }
      if (cmd.endsWith('lsof')) return { code: 1, stdout: '', stderr: '' };
      if (cmd === 'ps') return { code: 0, stdout: '', stderr: '' };
      return super.exec(cmd, args, opts);
    }
  }
  const runner = new FixtureRunner({ dryRun: false, respond: tmux.respond.bind(tmux), startTime: Date.now() });
  const ctx = new Context(runner, config, () => {});
  const worktree = path.join(root, 'wt', 'fort-int-3');
  const resolved = { path: repo, worktree, branch: 'fort-int-3', base: 'main' } as never;
  await addWorktree(runner, resolved, 30, 'FORT-INT-3');
  const trash = path.join(os.homedir(), '.Trash');
  fs.mkdirSync(trash, { recursive: true, mode: 0o700 });
  // An earlier item of the same name stays where it is.
  fs.mkdirSync(path.join(trash, 'fort-int-3'));
  fs.writeFileSync(path.join(trash, 'fort-int-3', 'keep'), 'personal\n');

  assert.equal(await asDarwin(() => trashOwnedResidue(ctx, resolved, 'FORT-INT-3')), true);
  assert.deepEqual(calls, [], 'no child process is needed for an item on the home volume');
  assert.ok(!fs.existsSync(worktree));
  const moved = fs.readdirSync(trash).filter(name => name.startsWith('fort-int-3 '));
  assert.equal(moved.length, 1);
  assert.equal(fs.readFileSync(path.join(trash, moved[0]!, 'README'), 'utf8'), 'fixture\n');
  assert.equal(fs.readFileSync(path.join(trash, 'fort-int-3', 'keep'), 'utf8'), 'personal\n');
  assert.doesNotMatch(git(repo, 'worktree', 'list', '--porcelain'), /fort-int-3/);
});
