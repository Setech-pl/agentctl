import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { summarizeSpecs } from '../src/core/summary.ts';
import { makeConfig, specText, useScratch } from './helpers.ts';

/*
 * EFFICIENCY0278: the "Execution efficiency" section of AGENTS.md, its EN/PL template for dispatched repositories, and the preview
 * warning for a task prompt above 3 KB (standing rules belong in AGENTS.md).
 */
const scratch = useScratch();
let n = 0;
const preview = (prompt: string) => {
  const root = scratch.sub(`eff-${n++}`);
  const config = makeConfig(root, 'providers: [claude, codex]\n');
  const spec = resolveSpec(splitSpecs(specText({ task: `EFF-${n}`, agent: 'claude' }, `${root}/repo`, prompt))[0]!, { config, loadProject: () => undefined });
  return summarizeSpecs([spec]).join('\n');
};
const block = (file: string) => fs.readFileSync(file, 'utf8').split('## Execution efficiency')[1]!.split('\n').filter(line => line.startsWith('- ')).join('\n');

describe('EFFICIENCY0278: execution efficiency rules and the long-prompt warning', () => {
  it('EFFICIENCY0278: a prompt above 3 KB gets one preview warning pointing at AGENTS.md; a short one none', () => {
    assert.match(preview('x'.repeat(3100)), /warning: {2}prompt 3\.0 KB > 3 KB; move standing rules to the repository's AGENTS\.md/);
    assert.doesNotMatch(preview('Do the thing.'), /warning: {2}prompt/);
    // Bytes, not characters: Polish text counts its two-byte letters.
    assert.match(preview('ż'.repeat(1600)), /prompt 3\.1 KB > 3 KB/);
  });

  it('EFFICIENCY0278: AGENTS.md and the EN template carry the same rules; the PL template has as many', () => {
    const rules = block('AGENTS.md');
    assert.equal(rules.split('\n').length, 7);
    assert.equal(block('docs/en/agents-md-efficiency.md'), rules);
    assert.equal(fs.readFileSync('docs/pl/agents-md-efficiency.md', 'utf8').split('\n').filter(line => line.startsWith('- ')).length, 7);
  });
});
