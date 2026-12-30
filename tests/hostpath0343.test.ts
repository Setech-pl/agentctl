import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { writeHostsCache } from '../src/core/hosts.ts';
import type { HostHealth } from '../src/core/hosts.ts';
import { commitQueueAdd, describeQueue, planQueueAdd } from '../src/core/queue.ts';
import { splitSpecs } from '../src/core/spec.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();

/** A Mac dispatcher (this process's HOME) and a PC whose home is /home/pc-owner; both have claude, the PC has no codex CLI. */
async function world(name: string) {
  const root = scratch.sub(name), clone = path.join(root, 'app');
  fs.mkdirSync(clone, { recursive: true });
  const config = makeConfig(root, `providers: [claude, codex]\nlimits: {claude: 5, codex: 5}\nplacement: {default: auto, prefer: [pc, local]}\nhosts:\n  pc:\n    ssh: owner@fake-pc\n    work_dir: /home/pc-owner/work\n    repos: {app: /home/pc-owner/src/app}\n    providers: [claude, codex]\n    load_threshold: 20\n`);
  const tmux = new FakeTmux(config.session);
  const runner = new DiskRunner({ dryRun: false, respond: tmux.respond.bind(tmux) });
  const ctx = new Context(runner, config, () => {});
  const at = new Date(runner.now()).toISOString();
  const claude = { id: 'claude' as const, command: 'claude', present: true, loggedIn: 'in' as const };
  const codex = { id: 'codex' as const, command: 'codex', present: false, loggedIn: 'unknown' as const };
  const pc: HostHealth = { name: 'pc', state: 'reachable', home: '/home/pc-owner', probedAt: at, capabilitiesAt: at, load: 0, cpus: 16, clis: [claude, codex], tmux: { present: true },
    disk: { workDir: '/home/pc-owner/work', freeKb: 200 * 1024 ** 2, totalKb: 1024 ** 3 }, repos: [{ name: 'app', path: '/home/pc-owner/src/app', present: true }] };
  await writeHostsCache(runner, [pc, { name: 'local', state: 'reachable', home: os.homedir(), probedAt: at, capabilitiesAt: at, load: 1, cpus: 8, clis: [claude, { ...codex, present: true }] }]);
  const spec = (task: string, extra = '', prompt = 'Fix it.') => `---\ntask: ${task}\nagent: claude\n${extra}repos: [{path: ${clone}, branch: ${task.toLowerCase()}}]\n---\n${prompt}`;
  return { config, ctx, runner, spec, clone };
}

it('HOSTPATH0343: automatic placement never sends an order naming /Users/… paths of the Mac to the PC; the preview names the paths', async () => {
  const w = await world('paths');
  const mac = os.homedir();
  // REVIEW-CLUTTER-PUSH-1 (21.12): the prompt and the header named the Mac worktree and report; the PC got them.
  const review = w.spec('REVIEW-CLUTTER-PUSH-1', `report: ${mac}/reports/REVIEW-CLUTTER-PUSH-1.md\n`, `Review the worktree ${mac}/Projects/wt/agentctl-clutter-push (do not push). Write the report to ${mac}/reports/REVIEW-CLUTTER-PUSH-1.md.`);
  const plain = w.spec('PLAIN-1');
  const plan = await planQueueAdd(w.ctx, splitSpecs(`${review}\n${plain}`));
  const summary = plan.summary.join('\n');
  assert.match(summary, new RegExp(`REVIEW-CLUTTER-PUSH-1: host auto skips \\[pc\\] ścieżki z innego hosta: ${mac.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/Projects/wt/agentctl-clutter-push \\(prompt\\) → local`));
  // The report path is the one thing a remote start translates (REMOTEREPORT0279): it is not counted.
  assert.doesNotMatch(summary, /\[pc\] ścieżki z innego hosta: [^\n]*reports\/REVIEW-CLUTTER-PUSH-1\.md/);
  assert.doesNotMatch(summary, /PLAIN-1: host auto skips/);
  const entries = await commitQueueAdd(w.ctx, plan.items);
  const views = describeQueue(w.config, entries, [], [], w.runner.now());
  const byTask = (task: string) => views.find(v => v.entry.task === task)!;
  assert.equal(byTask('PLAIN-1').entry.host, 'pc', JSON.stringify(byTask('PLAIN-1').condition));
  assert.equal(byTask('REVIEW-CLUTTER-PUSH-1').entry.host, undefined, JSON.stringify(byTask('REVIEW-CLUTTER-PUSH-1').condition));
  assert.match(byTask('REVIEW-CLUTTER-PUSH-1').entry.placementReason ?? '', /^\[local\]/);

  // The reverse: an order naming the PC's paths never starts on the Mac; with no host left it waits and says why.
  w.config.placement.prefer = ['local', 'pc'];
  const onPc = await commitQueueAdd(w.ctx, (await planQueueAdd(w.ctx, splitSpecs(w.spec('PC-PATHS-1', '', 'Read /home/pc-owner/data/bench.csv.')))).items);
  assert.equal(describeQueue(w.config, onPc, [], [], w.runner.now())[0]!.entry.host, 'pc');
  const nowhere = await planQueueAdd(w.ctx, splitSpecs(w.spec('BOTH-1', '', `Compare ${mac}/a.txt with /home/pc-owner/b.txt.`)));
  assert.match(nowhere.summary.join('\n'), /BOTH-1: host auto skips \[pc\] .*; \[local\] ścieżki z innego hosta: \/home\/pc-owner\/b\.txt \(prompt\) → no host/);
  const held = describeQueue(w.config, await commitQueueAdd(w.ctx, nowhere.items), [], [], w.runner.now())[0]!;
  assert.equal(held.condition.kind, 'hold');
  assert.match(held.condition.text, /\[pc\] ścieżki z innego hosta: .*a\.txt \(prompt\).*\[local\] ścieżki z innego hosta: \/home\/pc-owner\/b\.txt/);
});

it('HOSTPATH0343-PERF: automatic placement keeps off a host inside a perf reservation window, as `new` does, also while the perf start itself is held', async () => {
  const w = await world('perf');
  const entries = await commitQueueAdd(w.ctx, (await planQueueAdd(w.ctx, splitSpecs(`${w.spec('PERF-PC-2', 'host: pc\n').replace('agent: claude', 'agent: codex')}\n${w.spec('AUTO-2')}`))).items);
  // PERF-PC-2 waits for the PC to drain (perfWaitSince) and its own start is held (no codex CLI on the PC): the window still holds the PC.
  const perf = { ...entries.find(e => e.task === 'PERF-PC-2')!, perf: true, perfWaitSince: new Date(w.runner.now() - 60_000).toISOString() };
  const auto = entries.find(e => e.task === 'AUTO-2')!;
  const view = describeQueue(w.config, [perf, auto], [], [], w.runner.now()).find(v => v.entry.task === 'AUTO-2')!;
  assert.equal(view.entry.host, undefined, JSON.stringify(view.condition));
  assert.match(view.entry.placementReason ?? '', /^\[local\]/);
  // After perf.wait_max the window is over and the PC is preferred again.
  const expired = { ...perf, perfWaitSince: new Date(w.runner.now() - w.config.perf.waitMaxMs - 1000).toISOString() };
  assert.equal(describeQueue(w.config, [expired, auto], [], [], w.runner.now()).find(v => v.entry.task === 'AUTO-2')!.entry.host, 'pc');
});
