import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { readJournal } from '../src/core/journal.ts';
import { commitQueueAdd, planQueueAdd, queueTick, QueueMemory, readQueue, retryEntry } from '../src/core/queue.ts';
import { RealRunner, type ExecOptions } from '../src/core/runner.ts';
import { splitSpecs } from '../src/core/spec.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** HEMS-2-INT-76: an earlier start made the window and began the delivery, then the queue entry failed and the owner retried it. */
async function world(name: string) {
  const root = scratch.sub(name), repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README'), 'fixture\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'fixture');
  const config = makeConfig(root, 'limits: {claude: 2}\n');
  const tmux = new FakeTmux(config.session), real = new RealRunner();
  class FixtureRunner extends DiskRunner {
    override async exec(cmd: string, args: string[], opts: ExecOptions = {}) {
      if (cmd === 'git' || cmd === 'sh') return real.exec(cmd, args, opts);
      if (cmd.endsWith('lsof')) return { code: 1, stdout: '', stderr: '' };
      if (cmd === 'ps') return { code: 0, stdout: '', stderr: '' };
      return super.exec(cmd, args, opts);
    }
  }
  const runner = new FixtureRunner({ dryRun: false, respond: tmux.respond.bind(tmux), startTime: Date.now() });
  const ctx = new Context(runner, config, () => {});
  const memory = new QueueMemory();
  const tick = async () => { const began = await queueTick(ctx, memory, { clickable: false, notify: async () => {} }, {}); await memory.idle(); return began; };
  const worktree = path.join(root, 'wt', 'hems-2-int-76');
  const gate = path.join(root, 'setup-ok');
  const spec = `---\ntask: HEMS-2-INT-76\nagent: claude\nsetup: [${JSON.stringify(`test -f ${gate}`)}]\nrepos: [{path: ${repo}, worktree: ${worktree}, branch: hems-2-int-76}]\n---\nIntegrate.\n`;
  await commitQueueAdd(ctx, (await planQueueAdd(ctx, splitSpecs(spec, 'test'))).items);
  await tick();
  assert.equal(readQueue(config)[0]!.status, 'failed');
  fs.writeFileSync(gate, '');
  // The window of that earlier start, with the delivery already begun (the agent may be working on the prompt).
  const window = tmux.add('hems-2-int-76', '❯ working');
  const record = (windowId: string) => seedTask(config, 'HEMS-2-INT-76', { windowId, promptDelivery: 'needs-attention', deliveryStartedAt: new Date().toISOString(), attemptId: 'attempt-1', repos: [{ path: repo, worktree }] });
  return { config, tmux, ctx, tick, window, record };
}

it('RETRYADOPT0334: a retry adopts the window of its own earlier start instead of refusing "task window already exists"', async () => {
  const w = await world('adopt');
  w.record(w.window.id);
  await retryEntry(w.ctx, 'HEMS-2-INT-76');
  await w.tick();
  assert.deepEqual(readQueue(w.config).map(entry => [entry.task, entry.status, entry.error ?? '']), []);
  assert.deepEqual(w.tmux.windows.filter(window => window.name === 'hems-2-int-76').map(window => window.id), [w.window.id], 'no second window');
  assert.ok(readJournal(w.config).some(event => /retry adopted window @\d+ of its own earlier start/.test(event.text)));
});

it('RETRYADOPT0334: a window whose ownership is not proven is refused with the exact commands to inspect and replace it', async () => {
  const w = await world('foreign');
  w.record('@999');
  await retryEntry(w.ctx, 'HEMS-2-INT-76');
  await w.tick();
  const [entry] = readQueue(w.config);
  assert.equal(entry?.status, 'failed');
  assert.match(entry!.error ?? '', /task window already exists and is not proven to be its own earlier start \(its tmux ID @\d+ is not the @999 of the task's own start\)/);
  assert.match(entry!.error ?? '', new RegExp(`Inspect: agentctl peek HEMS-2-INT-76\\. To replace it after saving any work in it: tmux kill-window -t ${w.window.id} && agentctl queue retry HEMS-2-INT-76`));
  assert.equal(w.tmux.windows.filter(window => window.name === 'hems-2-int-76').length, 1, 'the window is kept');
});
