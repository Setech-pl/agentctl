import assert from 'node:assert/strict';
import { it } from 'node:test';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { summarizeSpecs } from '../src/core/summary.ts';
import { makeConfig, specText, useScratch } from './helpers.ts';

/*
 * CLASSNAME0342 (prod 21–22.12, chat:nc): CITY-SCREENS-SMOKE-1 had no `class:`, its name made it class smoke, and Codex (which enforces the
 * matrix) ran it as gpt-6-luna. A class read from the task name now never changes the model or effort; the preview warns about it, and an
 * explicit `class:` keeps the matrix as before. Spec resolution only; no agent runs.
 */
const scratch = useScratch();
const repo = scratch.sub('c342/repo');
let n = 0;
const resolveWith = (header: Record<string, string>) => resolveSpec(splitSpecs(specText(header, repo))[0]!,
  { config: makeConfig(scratch.sub(`c342-${n++}`), 'providers: [claude, codex, kimi]\n'), loadProject: () => undefined });
const order = (s: { model: string; effort: string }) => `${s.model}/${s.effort}`;

it('CLASSNAME0342: a task named …-SMOKE-1 without class: keeps its order; the preview only warns about the suggested class', () => {
  const ordered = resolveWith({ task: 'CITY-SCREENS-SMOKE-1', agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium' });
  assert.equal(order(ordered), 'gpt-6.2-sol/medium');
  assert.equal(ordered.matrixRewrite, undefined);
  const preview = summarizeSpecs([ordered]).join('\n');
  assert.match(preview, /warning: {2}the task name suggests class smoke; not applied .*Set class: smoke/);
  assert.doesNotMatch(preview, /rewritten|REQUESTED→APPLIED|gpt-6-luna/);

  const unordered = resolveWith({ task: 'CITY-SCREENS-SMOKE-1', agent: 'codex' });
  assert.notEqual(unordered.model, 'gpt-6-luna', 'the name never picks the smoke cell');
  assert.equal(unordered.modelClass, 'feature');
  assert.equal(unordered.nameClass, 'smoke');
});

it('CLASSNAME0342: an explicit class: smoke keeps running the smoke cell, with no warning', () => {
  const explicit = resolveWith({ task: 'CITY-SCREENS-SMOKE-1', agent: 'codex', class: 'smoke' });
  assert.equal(order(explicit), 'gpt-6-luna/medium');
  assert.equal(explicit.nameClass, undefined);
  assert.doesNotMatch(summarizeSpecs([explicit]).join('\n'), /suggests class/);
});
