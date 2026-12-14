import assert from 'node:assert/strict';
import { it } from 'node:test';
import { BANNED_MODELS_DEFAULT, MATRIX_V19_CODEX, explicitOnlyModel } from '../src/core/matrix.ts';
import { GENERATED_MODEL_MATRIX } from '../src/core/model-matrix.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { summarizeSpecs } from '../src/core/summary.ts';
import { makeConfig, specText, useScratch } from './helpers.ts';

/*
 * ASTRA0333 (owner decision 2026-12-14): of the Codex Astra models only gpt-6.3-astra may run. gpt-6-astra, gpt-6.1-astra and
 * gpt-6.2-astra are banned by default (providers_config.codex.banned_models; a user value replaces the default), the escalate cell is
 * gpt-6.3-astra/high (data/model-matrix.yaml and MATRIX_V19_CODEX), and gpt-6.3-astra stays explicit-only.
 */
const scratch = useScratch();
const repo = scratch.sub('astra/repo');
let n = 0;
const resolveWith = (header: Record<string, string>, yaml = '') => {
  const config = makeConfig(scratch.sub(`astra-${n++}`), `providers: [claude, codex]\ncapacity: {snapshot: false, codex_refresh: false}\n${yaml}`);
  return resolveSpec(splitSpecs(specText(header, repo))[0]!, { config, loadProject: () => undefined });
};
const order = (s: { model: string; effort: string }) => `${s.model}/${s.effort}`;

it('ASTRA0333: the escalate cell is gpt-6.3-astra/high in the shipped matrix and the v1.9 Codex overlay; older Astra models are banned by default', () => {
  assert.equal(MATRIX_V19_CODEX.escalate?.model, 'gpt-6.3-astra');
  assert.equal(MATRIX_V19_CODEX.escalate?.effort, 'high');
  assert.match(JSON.stringify(GENERATED_MODEL_MATRIX), /"escalate":\{[^}]*"codex":"gpt-6\.3-astra\/high"/);
  assert.deepEqual([...BANNED_MODELS_DEFAULT.codex].sort(), ['gpt-6-astra', 'gpt-6.1-astra', 'gpt-6.2-astra']);
});

it('ASTRA0333: a spec ordering gpt-6.2-astra in class escalate runs gpt-6.3-astra/high and the preview names the ban', () => {
  for (const yaml of ['', 'providers_config: {codex: {enforce_matrix: false}}\n']) {
    const spec = resolveWith({ task: 'A-1', agent: 'codex', class: 'escalate', model: 'gpt-6.2-astra', effort: 'high' }, yaml);
    assert.equal(order(spec), 'gpt-6.3-astra/high', yaml);
    assert.equal(spec.matrixRewrite?.banned, 'gpt-6.2-astra', yaml);
    assert.match(summarizeSpecs([spec]).join('\n'), /rewritten: codex gpt-6\.2-astra\/high → gpt-6\.3-astra\/high \(banned\)/, yaml);
  }
  // model_pin does not keep a banned model; gpt-6-astra and gpt-6.1-astra are banned too.
  for (const model of ['gpt-6-astra', 'gpt-6.1-astra', 'gpt-6.2-astra']) {
    const pinned = resolveWith({ task: 'A-2', agent: 'codex', class: 'escalate', model, effort: 'high', model_pin: 'true' });
    assert.equal(order(pinned), 'gpt-6.3-astra/high', model);
  }
});

it('ASTRA0333: a user banned_models value replaces the default list', () => {
  const kept = resolveWith({ task: 'A-3', agent: 'codex', model: 'gpt-6.2-astra', effort: 'high', model_pin: 'true' }, 'providers_config: {codex: {banned_models: []}}\n');
  assert.equal(order(kept), 'gpt-6.2-astra/high');
  assert.equal(kept.matrixRewrite?.banned, undefined);
});

it('ASTRA0333: gpt-6.3-astra stays explicit-only: never a default, an unpinned order outside escalate runs the class cell', () => {
  assert.equal(explicitOnlyModel('codex', 'gpt-6.3-astra'), true);
  assert.throws(() => resolveWith({ task: 'A-4', agent: 'codex' }, 'defaults: {model: gpt-6.3-astra}\nproviders_config: {codex: {enforce_matrix: false}}\n'), /gpt-6\.3-astra.*explicit model/);
  assert.equal(order(resolveWith({ task: 'A-5', agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' })), 'gpt-6.2-sol/medium');
  assert.equal(order(resolveWith({ task: 'A-6', agent: 'codex', model: 'gpt-6.3-astra', effort: 'high', model_pin: 'true' })), 'gpt-6.3-astra/high');
});
