import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { summarizeSpecs } from '../src/core/summary.ts';
import { makeConfig, specText, useScratch } from './helpers.ts';

/*
 * Owner decision 2026-11-28: agents that poll a gate every 15-20 s spend a turn per poll. The preview warns when a prompt polls more
 * often than every 5 minutes and suggests one blocking wait of at most 10 minutes per call (`agentctl gate wait --timeout 600`).
 * Only APIs that exist in 0.27.5 are imported, so the proof against v0.27.5 fails on the assertions.
 */
const scratch = useScratch();
const repo = scratch.sub('p76/repo');
let n = 0;
const preview = (prompt: string) => {
  const config = makeConfig(scratch.sub(`p76-${n++}`), 'providers: [claude, codex]\n');
  const spec = resolveSpec(splitSpecs(specText({ task: `POLL-${n}`, agent: 'claude' }, repo, prompt))[0]!, { config, loadProject: () => undefined });
  return { warnings: spec.warnings ?? [], text: summarizeSpecs([spec]).join('\n') };
};

describe('POLL0276-WARN: the preview flags prompts that poll more often than every 5 minutes', () => {
  it('POLL0276-WARN: a sleep 15 loop and "poll every 30 s" are flagged with the blocking-wait advice', () => {
    const loop = preview('Run `npm run gate -- full` in the background and check it: `while ! test -f done; do sleep 15; done`.');
    assert.match(loop.text, /polls more often than every 5 minutes \("sleep 15"\)/);
    assert.match(loop.text, /agentctl gate wait --timeout 600/);
    assert.match(preview('Poll every 30 s until the tests finish.').text, /"Poll every 30 s"/);
    assert.match(preview('Odpytuj bramkę co 20 s.').text, /polls more often than every 5 minutes/);
  });

  it('POLL0276-WARN: waits of 5 minutes or more and ceilings like "sleep ≤ 10 min" are not flagged', () => {
    for (const prompt of ['Run gates in the foreground (poll with sleep ≤ 10 min per call).', 'Poll them yourself with waits ≥ 5 min per call.', 'Check the gate every 5 minutes.', 'sleep 300 && tail -5 gate.log', 'Do the thing.']) {
      assert.equal(preview(prompt).warnings.some((w) => w.includes('polls more often')), false, prompt);
    }
  });
});
