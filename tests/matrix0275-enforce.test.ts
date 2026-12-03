import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { makeConfig, specText, useScratch } from './helpers.ts';

/*
 * Regression scenarios of ACTL-0275 C (MODEL-MATRIX v1.7, owner decision 2026-11-28; values updated to v1.8 in 0.27.6 and to v1.9 in 0.27.7): before 0.27.5 a Codex spec ran whatever model/effort it
 * named (or the configured default), outside the matrix of its class. Only APIs that exist in 0.27.4 are imported, so the proof against
 * v0.27.4 fails on the assertions, not on a missing export.
 */
const scratch = useScratch();
const repo = scratch.sub('m75e/repo');
let n = 0;
const resolveWith = (yaml: string, header: Record<string, string>) => {
  const config = makeConfig(scratch.sub(`m75e-${n++}`), `providers: [claude, codex, kimi]\n${yaml}`);
  return resolveSpec(splitSpecs(specText(header, repo))[0]!, { config, loadProject: () => undefined });
};
const order = (s: { model: string; effort: string }) => `${s.model}/${s.effort}`;

describe('MATRIX0275-ENFORCE: codex specs run the MODEL-MATRIX v1.7 cell of their class', () => {
  it('MATRIX0275-ENFORCE: a codex feature spec with gpt-6.1-sol/high runs the feature cell gpt-6.2-sol/medium; requested keeps the order', () => {
    const spec = resolveWith('', { task: 'ACTL-1', agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
    assert.equal(order(spec), 'gpt-6.2-sol/medium');
    assert.deepEqual(spec.requested, { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
  });

  it('MATRIX0275-ENFORCE: hard and sim run gpt-6.2-sol/high, merge gpt-6.2-sol/medium, escalate gpt-6.2-astra/high (v1.9)', () => {
    assert.equal(order(resolveWith('', { task: 'H-1', agent: 'codex', class: 'hard' })), 'gpt-6.2-sol/high');
    assert.equal(order(resolveWith('', { task: 'S-1', agent: 'codex', class: 'sim' })), 'gpt-6.2-sol/high');
    assert.equal(order(resolveWith('', { task: 'M-1', agent: 'codex', class: 'merge' })), 'gpt-6.2-sol/medium');
    assert.equal(order(resolveWith('', { task: 'E-1', agent: 'codex', class: 'escalate' })), 'gpt-6.2-astra/high');
    assert.equal(order(resolveWith('', { task: 'R-1', agent: 'codex', class: 'report' })), 'gpt-6-luna/low');
  });

  it('MATRIX0275-ENFORCE: a task name gives the class when the spec has none', () => {
    assert.equal(order(resolveWith('', { task: 'NC-9-MERGE-TRAIN', agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' })), 'gpt-6.2-sol/medium');
    assert.equal(order(resolveWith('', { task: 'ACTL-0272-INTEGRATION', agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' })), 'gpt-6.2-sol/medium');
  });

  it('MATRIX0275-ENFORCE: model_pin: true keeps the order outside the matrix', () => {
    const spec = resolveWith('', { task: 'ACTL-2', agent: 'codex', model: 'gpt-6.1-sol', effort: 'high', model_pin: 'true' });
    assert.equal(order(spec), 'gpt-6.1-sol/high');
    assert.equal(spec.matrixPinned, true);
  });

  it('MATRIX0275-ENFORCE: config model_matrix overrides a cell and enforce_matrix switches a provider', () => {
    const custom = resolveWith('model_matrix:\n  feature:\n    codex: {model: gpt-6.1-sol, effort: high}\n', { task: 'ACTL-3', agent: 'codex' });
    assert.equal(order(custom), 'gpt-6.1-sol/high');
    const off = resolveWith('providers_config:\n  codex: {enforce_matrix: false}\n', { task: 'ACTL-4', agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
    assert.equal(order(off), 'gpt-6.1-sol/high');
    // claude does not enforce by default; switched on, an opus/high feature runs the claude feature cell
    assert.equal(order(resolveWith('', { task: 'ACTL-5', agent: 'claude', model: 'claude-opus-5-5', effort: 'high' })), 'claude-opus-5-5/high');
    assert.equal(order(resolveWith('providers_config:\n  claude: {enforce_matrix: true}\n', { task: 'ACTL-6', agent: 'claude', model: 'claude-opus-5-5', effort: 'high' })), 'claude-sonnet-5-5/medium');
  });
});
