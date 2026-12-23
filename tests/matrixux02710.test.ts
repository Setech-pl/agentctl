import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { summarizeSpecs } from '../src/core/summary.ts';
import { inferClass } from '../src/core/matrix.ts';
import { collectCapacity } from '../src/core/capacity.ts';
import { makeConfig, makeContext, specText, useScratch } from './helpers.ts';

/*
 * MATRIXUX02710 (WALL agentctl-713/-714): chats ordering gpt-6.2-astra got "rewritten: … → gpt-6.2-sol/medium (matrix)" because astra is only the
 * cell of the explicit class escalate, and nothing told them so; `equivalents`/capacity still listed gpt-6.1-sol. These scenarios use only APIs that
 * exist in 0.27.9, so the proof against v0.27.9 fails on the assertions.
 */
const scratch = useScratch();
const repo = scratch.sub('mux/repo');
let n = 0;
const configWith = (yaml = '') => makeConfig(scratch.sub(`mux-${n++}`), `providers: [claude, codex]\ncapacity: {snapshot: false, codex_refresh: false}\n${yaml}`);
const resolveWith = (header: Record<string, string>) => resolveSpec(splitSpecs(specText(header, repo))[0]!, { config: configWith(), loadProject: () => undefined });
const order = (s: { model: string; effort: string }) => `${s.model}/${s.effort}`;

describe('MATRIXUX02710: escalate is reachable by alias and task name, a rewrite names the class, equivalents show the dispatch cells', () => {
  it('MATRIXUX02710: class aliases architecture, migration and audit mean escalate', () => {
    for (const alias of ['architecture', 'migration', 'audit']) {
      const spec = resolveWith({ task: `VS-${alias.toUpperCase()}-1`, agent: 'codex', class: alias });
      assert.equal(spec.class, 'escalate', alias);
      assert.equal(order(spec), 'gpt-6.3-astra/high', alias);
    }
  });

  it('MATRIXUX02710: the task name infers escalate from ARCH, ARCHITECTURE, AUDIT, MIGRATION, MIGRATE, ESCALATE (feature otherwise)', () => {
    for (const task of ['NC-ARCH-1', 'VS65-ARCHITECTURE', 'HEMS-AUDIT-2', 'DB-MIGRATION', 'DB-MIGRATE-3', 'X-ESCALATE']) assert.equal(inferClass(task), 'escalate', task);
    assert.equal(inferClass('NC-ARCHIVE-1'), 'feature', 'only whole words count');
    assert.equal(inferClass('NC-AUDIT-REVIEW'), 'review', 'review keeps its precedence');
    // CLASSNAME0342: the class the name suggests never picks the order; class: escalate does.
    const inferred = resolveWith({ task: 'VS65-ARCH-1', agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' });
    assert.equal(order(inferred), 'gpt-6.2-sol/medium', 'an ARCH task without class: is judged as feature');
    assert.match(summarizeSpecs([inferred]).join('\n'), /the task name suggests class escalate; not applied.*Set class: escalate/);
    const fromName = resolveWith({ task: 'VS65-AUDIT-1', agent: 'codex', class: 'escalate' });
    assert.equal(order(fromName), 'gpt-6.3-astra/high', 'class: escalate runs its restricted cell');
  });

  it('MATRIXUX02710: a rewritten order that is the cell of another class names that class in the preview', () => {
    const astra = resolveWith({ task: 'VS65-TOOL-1', agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' });
    assert.equal(order(astra), 'gpt-6.2-sol/medium');
    assert.match(summarizeSpecs([astra]).join('\n'), /rewritten: codex gpt-6\.3-astra\/high → gpt-6\.2-sol\/medium \(matrix\); gpt-6\.3-astra\/high is the cell of class escalate: use class: escalate or model_pin: true/);
    const hard = resolveWith({ task: 'VS65-TOOL-2', agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
    assert.match(summarizeSpecs([hard]).join('\n'), /is the cell of class hard, sim, visual, design: use class: hard or model_pin: true/);
    const plain = resolveWith({ task: 'VS65-TOOL-3', agent: 'codex', model: 'gpt-5.5-mini', effort: 'low' });
    assert.doesNotMatch(summarizeSpecs([plain]).join('\n'), /is the cell of class/);
  });

  it('MATRIXUX02710: capacity lists the v1.9 dispatch cells (gpt-6.2-sol), not the translation table (gpt-6.1-sol)', async () => {
    const { ctx } = makeContext(configWith(), { dryRun: true });
    const capacity = await collectCapacity(ctx);
    const codex = capacity.providers.find((p) => p.provider === 'codex')!;
    const models = codex.models.map((m) => `${m.model}/${m.effort}`);
    assert.ok(models.includes('gpt-6.2-sol/medium'), models.join(', '));
    assert.ok(!models.some((m) => m.startsWith('gpt-6.1-sol')), models.join(', '));
  });
});
