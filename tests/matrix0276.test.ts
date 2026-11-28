import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { makeConfig, specText, useScratch } from './helpers.ts';

/*
 * Regression scenario of MODEL-MATRIX v1.8 (owner decision 2026-11-28 20:37: the gpt-6.2 line is banned until revoked). In 0.27.5 the
 * Codex column of v1.7 dispatched hard and sim to gpt-6.2-sol/high and merge to gpt-6.2-sol/medium. Only APIs that exist in 0.27.5
 * are imported, so the proof against v0.27.5 fails on the assertions.
 */
const scratch = useScratch();
const repo = scratch.sub('m76/repo');
let n = 0;
const resolveWith = (header: Record<string, string>, yaml = '') => {
  const config = makeConfig(scratch.sub(`m76-${n++}`), `providers: [claude, codex, kimi]\n${yaml}`);
  return resolveSpec(splitSpecs(specText(header, repo))[0]!, { config, loadProject: () => undefined });
};
const order = (s: { model: string; effort: string }) => `${s.model}/${s.effort}`;

describe('MATRIX0276-V18: the Codex column of MODEL-MATRIX v1.8 has no gpt-6.2 model', () => {
  it('MATRIX0276-V18: hard and sim run gpt-6.1-sol/high, merge gpt-6.1-sol/medium, escalate gpt-6-astra/high, feature gpt-6.1-sol/medium', () => {
    assert.equal(order(resolveWith({ task: 'H-1', agent: 'codex', class: 'hard' })), 'gpt-6.1-sol/high');
    assert.equal(order(resolveWith({ task: 'S-1', agent: 'codex', class: 'sim' })), 'gpt-6.1-sol/high');
    assert.equal(order(resolveWith({ task: 'M-1', agent: 'codex', class: 'merge' })), 'gpt-6.1-sol/medium');
    assert.equal(order(resolveWith({ task: 'E-1', agent: 'codex', class: 'escalate' })), 'gpt-6-astra/high');
    assert.equal(order(resolveWith({ task: 'F-1', agent: 'codex', class: 'feature' })), 'gpt-6.1-sol/medium');
  });

  it('MATRIX0276-V18: a merge train named by its task runs gpt-6.1-sol/medium', () => {
    assert.equal(order(resolveWith({ task: 'NC-9-MERGE-TRAIN', agent: 'codex' })), 'gpt-6.1-sol/medium');
    assert.equal(order(resolveWith({ task: 'ACTL-0276-INTEGRATION', agent: 'codex' })), 'gpt-6.1-sol/medium');
  });

  it('MATRIX0276-V18: no class of the dispatch matrix gives codex a gpt-6.2 model', () => {
    for (const cls of ['report', 'simple', 'gate', 'smoke', 'feature', 'bugfix', 'review', 'merge', 'hard', 'sim', 'visual', 'visual-compare', 'design', 'creative', 'escalate']) {
      let model = '';
      try { model = resolveWith({ task: `C-${cls.toUpperCase()}`, agent: 'codex', class: cls }).model; } catch (e) { assert.match(String(e), /has no codex model/); continue; }
      assert.doesNotMatch(model, /^gpt-6\.2/, `class ${cls}`);
    }
  });
});
