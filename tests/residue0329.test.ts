import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { commitQueueAdd, planQueueAdd, queueTick, QueueMemory, readQueue, retryEntry } from '../src/core/queue.ts';
import { RealRunner, type ExecOptions } from '../src/core/runner.ts';
import { splitSpecs } from '../src/core/spec.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

it('RESIDUE0329: the checkout of a task\'s own failed setup goes to the Trash on retry and the task starts again under its ID; foreign residue prints the exact fix', async () => {
  const root = scratch.sub('residue0329'), repo = scratch.sub('residue0329/repo');
  const trash = process.platform === 'darwin' ? path.join(os.homedir(), '.Trash') : path.join(os.homedir(), '.local/share/Trash/files');
  fs.mkdirSync(trash, { recursive: true });
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README'), 'fixture\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'fixture');
  const config = makeConfig(root, 'limits: {claude: 2}\n');
  const tmux = new FakeTmux(config.session), real = new RealRunner();
  const moves: string[] = [];
  class FixtureRunner extends DiskRunner {
    override async exec(cmd: string, args: string[], opts: ExecOptions = {}) {
      if (cmd === 'git' || cmd === 'sh') return real.exec(cmd, args, opts);
      if (cmd === 'osascript' || cmd === 'gio') {
        const target = args.at(-1)!, destination = path.join(trash, `${moves.length}-${path.basename(target)}`);
        moves.push(target);
        fs.renameSync(target, destination);
        return { code: 0, stdout: pathToFileURL(destination).href, stderr: '' };
      }
      if (cmd.endsWith('lsof')) return { code: 1, stdout: '', stderr: '' };
      if (cmd === 'ps') return { code: 0, stdout: '', stderr: '' };
      return super.exec(cmd, args, opts);
    }
  }
  const runner = new FixtureRunner({ dryRun: false, respond: tmux.respond.bind(tmux), startTime: Date.now() });
  const ctx = new Context(runner, config, () => {});
  const memory = new QueueMemory();
  const tick = async () => { const began = await queueTick(ctx, memory, { clickable: false, notify: async () => {} }, {}); await memory.idle(); return began; };
  const worktree = path.join(root, 'wt', 'neon-city-backend-escort-fix-5');
  // The setup changes a tracked file and fails: the checkout is no longer a clean registered worktree (unsafe start residue on retry).
  const setup = `test -f ${path.join(root, 'fixed')} || { echo broken >> README; exit 1; }`;
  const spec = `---\ntask: ESCORT-FIX-5\nagent: claude\nsetup: [${JSON.stringify(setup)}]\nrepos: [{path: ${repo}, worktree: ${worktree}, branch: escort-fix-5}]\n---\nFix the escort.\n`;
  await commitQueueAdd(ctx, (await planQueueAdd(ctx, splitSpecs(spec, 'test'))).items);
  await tick();
  assert.equal(readQueue(config)[0]!.status, 'failed', readQueue(config)[0]!.error ?? '');
  assert.ok(fs.existsSync(worktree));
  fs.writeFileSync(path.join(root, 'fixed'), '');

  // Without the ownership marker (or with another directory in its place) nothing is moved; the error says the exact command.
  const markers = fs.readdirSync(path.join(repo, '.git')).filter(name => name.startsWith('agentctl-owner-'));
  assert.equal(markers.length, 1);
  const marker = path.join(repo, '.git', markers[0]!);
  fs.renameSync(marker, `${marker}.away`);
  await assert.rejects(retryEntry(ctx, 'ESCORT-FIX-5'), (e: Error & { hint?: string }) =>
    /unsafe start residue/.test(e.message) && e.hint!.includes(`worktree prune && agentctl queue retry ESCORT-FIX-5`) && e.hint!.includes(worktree));
  assert.deepEqual(moves, []);
  fs.renameSync(`${marker}.away`, marker);

  // Its own residue: moved to the Trash, the Git registration set aside, and the task starts again under the same ID.
  await retryEntry(ctx, 'ESCORT-FIX-5');
  assert.deepEqual(moves, [worktree]);
  assert.doesNotMatch(git(repo, 'worktree', 'list', '--porcelain'), new RegExp(`worktree ${worktree}\\n`));
  assert.deepEqual(await tick(), ['ESCORT-FIX-5']);
  assert.ok(fs.existsSync(path.join(worktree, 'README')));
  assert.equal(fs.readFileSync(path.join(worktree, 'README'), 'utf8'), 'fixture\n');
});
