import assert from 'node:assert/strict';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { readHostsCache, writeHostsCache } from '../src/core/hosts.ts';
import { commitQueueAdd, describeQueue, planQueueAdd, queueTick, QueueMemory, readQueue } from '../src/core/queue.ts';
import type { ExecOptions } from '../src/core/runner.ts';
import { splitSpecs } from '../src/core/spec.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();

it('HOSTSTARVE0334: a PC start held by an old host sample takes its own bounded sample instead of waiting for the shed watch stages', async () => {
  const root = scratch.sub('starve'), work = path.join(root, 'remote-work');
  // A strict host (load_threshold). A degraded watch sheds "remote host samples" and "host sampling"; the queue's own refresh samples the
  // local machine and every host together and writes them only when all finished, and the overloaded Mac's local probe never finishes.
  const config = makeConfig(root, `providers: [claude, codex]\nlimits: {claude: 3, codex: 3}\nhosts:\n  pc:\n    ssh: owner@fake-pc\n    work_dir: ${work}\n    repos: {app: /home/owner/src/app}\n    providers: [claude]\n    load_threshold: 8\n`);
  const tmux = new FakeTmux(config.session);
  const ssh: string[] = [];
  class FakeSsh extends DiskRunner {
    override async exec(cmd: string, args: string[], opts: ExecOptions = {}) {
      if (cmd === 'ssh') { ssh.push(args.at(-1)!); return { code: 0, stdout: '', stderr: '' }; }
      if (args[0] === '--version' || cmd === 'ps' || cmd === 'nvidia-smi') return new Promise<never>(() => {});
      return super.exec(cmd, args, opts);
    }
  }
  const runner = new FakeSsh({ dryRun: false, respond: tmux.respond.bind(tmux) });
  const ctx = new Context(runner, config, () => {});
  const old = new Date(runner.now() - 10 * 60_000).toISOString();
  await writeHostsCache(runner, [
    { name: 'local', state: 'reachable', probedAt: old },
    { name: 'pc', state: 'reachable', probedAt: old, capabilitiesAt: old, load: 1, cpus: 8, disk: { workDir: work, freeKb: 256 * 1024 ** 2, totalKb: 1024 ** 3 } },
  ]);
  const raws = splitSpecs('---\ntask: LOAD-HANG-OBSTACLES-1\nhost: pc\nagent: claude\nrepos: [{path: app, base: origin/main, branch: obstacles}]\n---\nGo.');
  const added = await commitQueueAdd(ctx, (await planQueueAdd(ctx, raws)).items);
  assert.equal(added[0]!.host, 'pc');
  const before = describeQueue(config, readQueue(config), [], [], runner.now())[0]!.condition.text;
  assert.match(before, /\[pc\] brak świeżej próbki hosta/);
  const tickStarted = runner.now();
  await queueTick(ctx, new QueueMemory(), { notify: async () => {} });
  const pc = readHostsCache()?.hosts.find(host => host.name === 'pc');
  assert.ok(pc && Date.parse(pc.probedAt) >= tickStarted && Date.parse(pc.capabilitiesAt ?? '') >= tickStarted, `the start sampled its host itself (${pc?.probedAt})`);
  assert.ok(ssh.length > 0, 'the PC was asked over ssh');
  assert.ok(readHostsCache()?.hosts.some(host => host.name === 'local' && host.probedAt === old), 'the other samples are kept as they were');
  const after = describeQueue(config, readQueue(config), [], [], runner.now())[0]?.condition.text ?? 'started';
  assert.doesNotMatch(after, /brak świeżej próbki hosta/);
});
