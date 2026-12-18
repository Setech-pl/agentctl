import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { newTasks } from '../src/core/new.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { collectStatus } from '../src/core/status.ts';
import { readTaskRecord } from '../src/core/taskstore.ts';
import { FakeTmux, makeConfig, makeContext, specText, useScratch } from './helpers.ts';

/*
 * LAUNCHGAP0339 (release gate of 0.27.20, live-phone LP-4, also on v0.27.19 under load): `agentctl new` writes TASK.md with
 * prompt_delivery: launching before tmux opens the window (5 s on a loaded PC). A watch sweep in that gap had no window, no launch_at and
 * no tmux loss for the record, so the row fell through to "dead": the watch journalled "LP-4: okno zniknęło bez raportu", and the phone
 * got that ahead of "LP-4: raport gotowy – Werdykt: FAIL".
 */
const scratch = useScratch();

it('LAUNCHGAP0339: a start whose window is not open yet is never classified as a vanished window', async () => {
  const config = makeConfig(scratch.sub('launchgap'));
  const repo = scratch.sub('launchgap-repo');
  fs.mkdirSync(path.join(repo, '.git'));
  const fake = new FakeTmux();
  const w = makeContext(config, { respond: fake.respond });
  const spec = resolveSpec(splitSpecs(specText({ task: 'LP-4', agent: 'claude' }, repo))[0]!, { config, loadProject: () => undefined });
  const judged: string[] = [];
  const write = w.runner.writeFile.bind(w.runner);
  // Judge every TASK.md state the start writes while tmux lists no window for it, the way the watch's status collection reads it.
  w.runner.writeFile = async (file: string, content: string) => {
    await write(file, content);
    if (path.basename(file) !== 'TASK.md' || fake.windows.some(window => window.name === spec.window)) return;
    const record = readTaskRecord(config, spec.window);
    if (!record?.started) return;
    const rows = await collectStatus(w.ctx, { progress: false, archived: false, verifyWatchLoss: true });
    const row = rows.find(r => r.task === spec.task);
    judged.push(`${record.promptDelivery ?? '(none)'}: ${row ? row.state : 'starting (no row)'}`);
  };
  await newTasks(w.ctx, [spec], { self: ['/usr/bin/env', process.execPath, '/agentctl.js'] });
  assert.ok(judged.length > 0, 'the start wrote a started TASK.md before its window existed');
  assert.deepEqual(judged.filter(line => /\b(dead|orphan)$/.test(line)), [], judged.join('\n'));
  assert.ok(fake.windows.some(window => window.name === spec.window));
  // Once the window is up the task has a row again (the starter's reservation is released).
  assert.ok((await collectStatus(w.ctx, { progress: false, archived: false })).some(r => r.task === spec.task && r.state !== 'dead'));
});
