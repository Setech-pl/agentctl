import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { newTasks } from '../src/core/new.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { readTaskRecord } from '../src/core/taskstore.ts';
import { tmuxLoss } from '../src/core/tmux-loss.ts';
import { FakeTmux, makeConfig, makeContext, specText, useScratch } from './helpers.ts';

const scratch = useScratch();

it('STARTLOSS0334: no TASK.md state written during a normal claude start reads as a tmux loss before its window exists', async () => {
  const config = makeConfig(scratch.sub('startloss'));
  const repo = scratch.sub('startloss-repo');
  fs.mkdirSync(path.join(repo, '.git'));
  const fake = new FakeTmux();
  const w = makeContext(config, { respond: fake.respond });
  const spec = resolveSpec(splitSpecs(specText({ task: 'T1', agent: 'claude' }, repo))[0]!, { config, loadProject: () => undefined });
  const judged: string[] = [];
  const write = w.runner.writeFile.bind(w.runner);
  // The watch reads TASK.md without the start lock: judge every state the start writes, as the watch would when tmux lists no window.
  w.runner.writeFile = async (file: string, content: string) => {
    await write(file, content);
    if (path.basename(file) !== 'TASK.md' || fake.windows.some(window => window.name === spec.window)) return;
    const record = readTaskRecord(config, spec.window);
    if (!record) return;
    const hint = await tmuxLoss(w.ctx, record, false, false, false, true);
    judged.push(`${record.promptDelivery ?? '(none)'}: ${hint ?? 'no loss'}`);
  };
  await newTasks(w.ctx, [spec], { self: ['/usr/bin/env', process.execPath, '/agentctl.js'] });
  assert.ok(judged.length > 0, 'the start wrote TASK.md before its window existed');
  assert.deepEqual(judged.filter(line => !line.endsWith('no loss')), [], judged.join('\n'));
  assert.ok(fake.windows.some(window => window.name === spec.window));
});
