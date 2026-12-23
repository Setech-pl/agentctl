import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateLaunch } from '../src/core/safety.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { summarizeSpecs } from '../src/core/summary.ts';
import { makeConfig, specText, useScratch } from './helpers.ts';

/*
 * Regression scenarios of MODEL-MATRIX v1.9 (owner decision 2026-11-29 07:46: OpenAI recommendations adopted, the gpt-6.2 ban
 * revoked) and of the effort pin. In 0.27.6 the Codex column was v1.8 (gpt-6.1-sol everywhere, gpt-6.2-* banned by default) and an
 * effort above high ran as ordered. Only APIs that exist in 0.27.6 are imported, so the proof against v0.27.6 fails on the assertions.
 */
const scratch = useScratch();
const repo = scratch.sub('m77/repo');
let n = 0;
const configWith = (yaml = '') => makeConfig(scratch.sub(`m77-${n++}`), `providers: [claude, codex, kimi]\n${yaml}`);
const resolveWith = (header: Record<string, string>, yaml = '') => resolveSpec(splitSpecs(specText(header, repo))[0]!, { config: configWith(yaml), loadProject: () => undefined });
const order = (s: { model: string; effort: string }) => `${s.model}/${s.effort}`;

const V19: Record<string, string> = {
  report: 'gpt-6-luna/low', simple: 'gpt-6-luna/medium', gate: 'gpt-6.2-sol/low', smoke: 'gpt-6-luna/medium', 'visual-compare': 'gpt-6.1-terra/medium',
  feature: 'gpt-6.2-sol/medium', bugfix: 'gpt-6.2-sol/medium', merge: 'gpt-6.2-sol/medium', creative: 'gpt-6.2-sol/medium', review: 'gpt-6.2-sol/medium',
  hard: 'gpt-6.2-sol/high', sim: 'gpt-6.2-sol/high', visual: 'gpt-6.2-sol/high', design: 'gpt-6.2-sol/high', escalate: 'gpt-6.3-astra/high',
};

describe('MATRIX0277-V19: the Codex column of MODEL-MATRIX v1.9', () => {
  it('MATRIX0277-V19: every class dispatches its v1.9 cell', () => {
    for (const [cls, cell] of Object.entries(V19)) assert.equal(order(resolveWith({ task: `C-${cls.toUpperCase()}`, agent: 'codex', class: cls })), cell, `class ${cls}`);
  });

  it('MATRIX0277-V19: a fix, a merge train and a report run their v1.9 cells by class: (CLASSNAME0342: the task name alone runs feature)', () => {
    assert.equal(order(resolveWith({ task: 'NC-4-FIX-2', agent: 'codex', class: 'bugfix' })), 'gpt-6.2-sol/medium');
    assert.equal(order(resolveWith({ task: 'NC-9-MERGE-TRAIN', agent: 'codex', class: 'merge' })), 'gpt-6.2-sol/medium');
    assert.equal(order(resolveWith({ task: 'ACTL-1-REPORT', agent: 'codex', class: 'report' })), 'gpt-6-luna/low');
    assert.equal(order(resolveWith({ task: 'ACTL-1-REPORT', agent: 'codex' })), 'gpt-6.2-sol/medium');
  });

  it('MATRIX0277-V19: the gpt-6.2 line is not banned by default; a configured ban still works', () => {
    const pinned = resolveWith({ task: 'ACTL-2', agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', model_pin: 'true' });
    assert.equal(order(pinned), 'gpt-6.2-sol/high');
    assert.equal(pinned.matrixRewrite, undefined);
    assert.doesNotThrow(() => validateLaunch(configWith(), { task: 'ACTL-3', agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' }, {}));
    const banned = resolveWith({ task: 'ACTL-4', agent: 'codex', model: 'gpt-6.1-sol', effort: 'medium', model_pin: 'true' }, 'providers_config:\n  codex: {banned_models: ["gpt-6.1-*"]}\n');
    assert.equal(order(banned), 'gpt-6.2-sol/medium');
  });
});

describe('EFFORT0277-PIN: Codex effort above high only with effort_pin and a reason', () => {
  it('EFFORT0277-PIN: xhigh, max and ultra without effort_pin run high; the preview says so', () => {
    for (const effort of ['xhigh', 'max', 'ultra']) {
      const spec = resolveWith({ task: `ACTL-5-${effort.toUpperCase()}`, agent: 'codex', class: 'hard', model: 'gpt-6.2-sol', effort, model_pin: 'true' });
      assert.equal(order(spec), 'gpt-6.2-sol/high', effort);
      assert.match(summarizeSpecs([spec]).join('\n'), new RegExp(`rewritten: codex effort ${effort} → high \\(no effort_pin\\)`));
    }
    assert.equal(order(resolveWith({ task: 'ACTL-6', agent: 'codex', class: 'hard' }, 'model_matrix:\n  hard:\n    codex: {model: gpt-6.2-sol, effort: xhigh}\n')), 'gpt-6.2-sol/high');
  });

  it('EFFORT0277-PIN: effort_pin with a one-line reason keeps xhigh; a pin without a reason is refused', () => {
    const spec = resolveWith({ task: 'ACTL-7', agent: 'codex', class: 'hard', model: 'gpt-6.2-sol', effort: 'xhigh', model_pin: 'true', effort_pin: 'true', effort_pin_reason: 'proof search over 40 files' });
    assert.equal(order(spec), 'gpt-6.2-sol/xhigh');
    assert.match(summarizeSpecs([spec]).join('\n'), /effort_pin: codex effort xhigh kept: proof search over 40 files/);
    assert.throws(() => resolveWith({ task: 'ACTL-8', agent: 'codex', effort: 'xhigh', effort_pin: 'true' }), /effort_pin: true needs effort_pin_reason/);
    assert.throws(() => resolveWith({ task: 'ACTL-9', agent: 'codex', effort: 'ultra', model_pin: 'true', effort_pin: 'true', effort_pin_reason: 'x' }), /effort ultra cannot be pinned/);
  });

  it('EFFORT0277-PIN: other providers keep their efforts (Kimi hard stays max)', () => {
    assert.equal(order(resolveWith({ task: 'ACTL-10', agent: 'kimi', class: 'hard' })), 'k3/max');
  });
});
