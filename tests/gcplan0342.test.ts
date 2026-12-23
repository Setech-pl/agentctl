import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { gcView, planGc, renderGc } from '../src/core/gc.ts';
import { MCP_TOOLS } from '../src/core/mcp-tools.ts';
import { readJournal } from '../src/core/journal.ts';
import { applyAcceptedWrites } from '../src/core/queue.ts';
import { readTaskRecord } from '../src/core/taskstore.ts';
import { fakeWatcher, seedTask } from './helpers.ts';
import { gcFixture } from './field0253-gc-fixture.ts';

/*
 * GCPLAN0342 (prod 21–22.12, chat:nc): gc_preview took 3–15 minutes on a loaded host, and the gc that followed said "GC preview plan expired"
 * (the plan lived preview.ttl_s, 10 minutes from ready). The preview said 0 B for a run that then freed 40.75 GiB (sizes not cached yet counted
 * as 0), and the result only counted its failures. Fake git and worktree folders; no agent, no network.
 */
const notifier = { notify: async () => {} };
const tool = (name: string) => MCP_TOOLS.find(t => t.name === name)!;
const requestId = (text: string) => /request_id: ([a-f0-9-]{36})/.exec(text)?.[1];

test('GCPLAN0342: a gc_preview plan lives an hour, shows measured sizes, applies what is still eligible and names every failure', async () => {
  const { config, runner, ctx } = gcFixture('gcplan', 3, false);
  const trees = [0, 1, 2].map(i => readTaskRecord(config, `gc-${i}`)!.repos[0]!.worktree);
  for (const tree of trees) fs.writeFileSync(path.join(tree, 'build.bin'), Buffer.alloc(64 * 1024));
  fakeWatcher(config);
  const deps = { context: () => ctx, notify: async () => {}, budgetClock: { now: () => 0, schedule: () => () => {} } };
  const gc = tool('gc');

  const id = requestId((await gc.run(deps, {})).text);
  assert.ok(id);
  await applyAcceptedWrites(ctx, notifier, {});
  const view = JSON.parse((await tool('gc_preview').run(deps, { request_id: id })).text);
  assert.ok(view.freeBytes >= 3 * 64 * 1024, `the watcher's plan measures what it would free (got ${view.freeBytes} B)`);
  assert.equal(view.partial_result, undefined);

  // The plan was ready 20 minutes ago (a slow preview, a human reading it): it is still the plan to confirm.
  await runner.sleep(20 * 60_000);
  fs.writeFileSync(path.join(config.stateDir, 'queue-worker.json'), JSON.stringify({ pid: process.pid, at: runner.now(), interval: config.watch.interval }));
  const prepared = await gc.run(deps, { request_id: id });
  assert.doesNotMatch(prepared.text, /expired/, prepared.text);
  const token = /preview_token: (\S+)/.exec(prepared.text)?.[1];
  assert.ok(token, prepared.text);
  assert.ok(Number(/preview_ttl_s: (\d+)/.exec(prepared.text)?.[1]) >= 3600, prepared.text);

  // Before the confirm, GC-2 is opened again (no longer eligible), and the removal of GC-1 fails.
  seedTask(config, 'GC-2', { ...readTaskRecord(config, 'gc-2')!, closed: false });
  const exec = runner.exec.bind(runner);
  runner.exec = async (cmd, args, opts) => cmd === 'git' && args.includes('remove') && args.includes(trees[1]!)
    ? { code: 1, stdout: '', stderr: "fatal: cannot remove: Device or resource busy" } : exec(cmd, args, opts);
  await runner.sleep(20 * 60_000);
  // The watcher is alive at the confirm (its heartbeat at the fake clock): the confirm is handed to it.
  fs.writeFileSync(path.join(config.stateDir, 'queue-worker.json'), JSON.stringify({ pid: process.pid, at: runner.now(), interval: config.watch.interval }));
  assert.match((await gc.run(deps, { confirm: true, preview_token: token })).text, /^Accepted/);
  await applyAcceptedWrites(ctx, notifier, {});
  const summary = readJournal(config).filter(e => e.kind === 'mcp-applied' && /^gc\b(?!_)/.test(e.text)).at(-1)?.text ?? '';
  assert.match(summary, /^gc: 1 worktree usunięto/, summary);
  assert.match(summary, new RegExp(`niepowodzeń: worktree GC-1 ${trees[1]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: .*busy`), summary);
  assert.match(summary, /pominięto 2 pozycji z podglądu.*worktree GC-2 .*; archive GC-2 /, summary);
  assert.equal(fs.existsSync(trees[2]!), true, 'the task opened again keeps its worktree');
});

test('GCPLAN0342: a plan from cached sizes only never shows unmeasured items as a plain 0 B', async () => {
  const { ctx } = gcFixture('gcplan-cached', 2, false);
  const plan = await planGc(ctx, { cachedSizes: true });
  assert.equal(plan.unmeasured, 2);
  const text = renderGc(plan).join('\n');
  assert.match(text, /^Could free at least 0 B \(2 items not measured yet, counted as 0/m, text);
  assert.match(gcView(plan).summary, /co najmniej .*2 pozycji jeszcze niezmierzonych/);
  const measured = await planGc(ctx, { cachedSizes: true, measureUnknown: true });
  assert.equal(measured.unmeasured, undefined);
});
