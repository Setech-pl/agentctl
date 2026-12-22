import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { summarizeSpecs } from '../src/core/summary.ts';
import { computeStats, foldHistory } from '../src/core/history.ts';
import type { HistoryRecord } from '../src/core/history.ts';
import { parseTaskRecord, recordFromSpec, renderTaskMd } from '../src/core/taskstore.ts';
import { inferClass } from '../src/core/matrix.ts';
import { makeConfig, specText, useScratch } from './helpers.ts';

/*
 * ACTL-0275 C: MODEL-MATRIX v1.7 enforcement (owner decision 2026-11-28). Codex enforces the matrix by default: a spec whose
 * model/effort is outside the cell of its class (class: or inferred from the task name) runs the cell, unless model_pin: true.
 */
const scratch = useScratch();
const repo = scratch.sub('m75/repo');
const resolveWith = (yaml: string, header: Record<string, string>) => {
  const config = makeConfig(scratch.sub(`m75-${Math.random().toString(36).slice(2)}`), `providers: [claude, codex, kimi]\n${yaml}`);
  return resolveSpec(splitSpecs(specText(header, repo))[0]!, { config, loadProject: () => undefined });
};
const order = (s: { model: string; effort: string }) => `${s.model}/${s.effort}`;

describe('ACTL-0275 C: matrix preview, inference, config and stats', () => {
  it('the preview shows the inferred class and the rewrite', () => {
    const spec = resolveWith('', { task: 'ACTL-7-REVIEW', agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
    const lines = summarizeSpecs([spec]).join('\n');
    assert.match(lines, /class: {4}feature \(no class: in the spec\)/);
    assert.match(lines, /warning: {2}the task name suggests class review; not applied/);
    assert.match(lines, /rewritten: codex gpt-6\.1-sol\/high → gpt-6\.2-sol\/medium \(matrix\)/);
    const explicit = resolveWith('', { task: 'ACTL-8', agent: 'codex', class: 'bugfix' });
    assert.doesNotMatch(summarizeSpecs([explicit]).join('\n'), /inferred|rewritten/);
    const pinned = resolveWith('', { task: 'ACTL-9', agent: 'codex', model: 'gpt-6.3-astra', model_pin: 'true' });
    assert.match(summarizeSpecs([pinned]).join('\n'), /model_pin: codex gpt-6\.3-astra\/high kept outside the matrix \(class feature\)/);
  });

  it('infers the class from the task name', () => {
    const cases: [string, string][] = [['NC-12-REVIEW', 'review'], ['ACTL-0275-REV', 'review'], ['ACTL-0226-FIX-2', 'bugfix'], ['HOTFIX-0194', 'bugfix'],
      ['NC-MERGE-TRAIN-3', 'merge'], ['ACTL-0272-INTEGRATION', 'merge'], ['ACTL-PERF-1', 'gate'], ['NC-7-GATE', 'gate'], ['NC-7-REPORT', 'report'],
      ['NC-7-SMOKE', 'smoke'], ['NC-7-SIM', 'sim'], ['NC-7-DESIGN', 'design'], ['ACTL-0275B-HOOKS', 'feature'], ['PREFIXED', 'feature']];
    for (const [task, cls] of cases) assert.equal(inferClass(task), cls, task);
  });

  it('a spec with review_of is a review', () => {
    const spec = resolveWith('', { task: 'NC-30', agent: 'codex', review_of: 'NC-29' });
    assert.equal(spec.modelClass, 'review');
    assert.equal(spec.classInferred, true);
  });

  it('refuses a malformed model_matrix and enforce_matrix', () => {
    assert.throws(() => resolveWith('model_matrix:\n  nope:\n    codex: {model: x, effort: high}\n', { task: 'X-1', agent: 'codex' }), /model_matrix\.nope: unknown class/);
    assert.throws(() => resolveWith('model_matrix:\n  feature:\n    codex: {model: x, effort: turbo}\n', { task: 'X-1', agent: 'codex' }), /model_matrix\.feature\.codex\.effort must be one of/);
    assert.throws(() => resolveWith('providers_config:\n  codex: {enforce_matrix: yes-please}\n', { task: 'X-1', agent: 'codex' }), /enforce_matrix must be true or false/);
    assert.throws(() => resolveWith('', { task: 'X-1', agent: 'codex', model_pin: 'maybe' }), /model_pin must be boolean/);
  });

  it('the task record and the history keep the original and the effective order', () => {
    const config = makeConfig(scratch.sub('m75-record'), 'providers: [claude, codex]\n');
    const spec = resolveSpec(splitSpecs(specText({ task: 'ACTL-10', agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, repo))[0]!, { config, loadProject: () => undefined });
    const record = parseTaskRecord(renderTaskMd(recordFromSpec(spec, config, 0), 'x'))!;
    assert.deepEqual([record.requested.model, record.requested.effort, record.model, record.effort, record.modelClass, record.matrixRewritten], ['gpt-6.1-sol', 'high', 'gpt-6.2-sol', 'medium', 'feature', true]);
    const base = { v: 1, at: '2026-11-28T10:00:00.000Z', task: 'ACTL-10', cohort: null, project: null, started: '2026-11-28T09:00:00.000Z', reportAt: null, closedAt: null, cancelledAt: null } as unknown as HistoryRecord;
    const rows = foldHistory([{ ...base, event: 'report', requested: record.requested, effective: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'medium' }, model_class: 'feature', matrix_rewritten: true } as HistoryRecord]);
    assert.equal(rows[0]?.matrix_rewritten, true);
    assert.equal(rows[0]?.model_class, 'feature');
    assert.deepEqual(rows[0]?.requested, { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
    assert.equal(computeStats(rows)[0]?.matrix_rewritten, 1);
    assert.ok(fs.existsSync(path.dirname(repo)));
  });
});
