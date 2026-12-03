import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runDoctor } from '../src/core/doctor.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();

it('DOCTOR0278-COLLAPSE: tasks without a report fold into one count line; verbose lists each', async () => {
  const config = makeConfig(scratch.sub('doc'), 'capacity: {snapshot: false, codex_refresh: false}\n');
  for (const id of ['NR-1', 'NR-2', 'NR-3']) seedTask(config, id, {});
  const tmux = new FakeTmux();
  const runner = new DiskRunner({ dryRun: false, startTime: Date.now(), respond: (cmd, args, opts) => cmd === 'git' ? { code: 0, stdout: '' } : tmux.respond(cmd, args, opts) });
  const checks = await runDoctor(runner, () => config, null);
  assert.deepEqual(checks.filter(c => /^report /.test(c.name)).map(c => c.name), []);
  assert.match(checks.find(c => c.name === 'reports')?.detail ?? '', /^3 tasks without a report \(NR-1, NR-2, NR-3\); agentctl doctor --verbose lists them$/);
  const verbose = await runDoctor(runner, () => config, null, undefined, undefined, undefined, undefined, { verbose: true });
  assert.deepEqual(verbose.filter(c => /^report /.test(c.name)).map(c => c.name).sort(), ['report NR-1', 'report NR-2', 'report NR-3']);
});
