import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { computeStats, foldHistory } from '../src/core/history.ts';
import type { HistoryRecord } from '../src/core/history.ts';
import { planResume } from '../src/core/resume.ts';
import { validateLaunch } from '../src/core/safety.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { summarizeSpecs } from '../src/core/summary.ts';
import { parseTaskRecord, recordFromSpec, renderTaskMd } from '../src/core/taskstore.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, specText, useScratch } from './helpers.ts';

/*
 * Owner decision 2026-11-28 20:37: the gpt-6.2 line is banned until revoked. `providers_config.<p>.banned_models` (codex default
 * ["gpt-6.2-*"]) replaces a banned model with the matrix cell of the class, even with model_pin: true or enforce_matrix: false.
 * The BAN0276-MODELS scenarios import only APIs that exist in 0.27.5, so the proof against v0.27.5 fails on the assertions.
 */
const scratch = useScratch();
const repo = scratch.sub('b76/repo');
let n = 0;
const configWith = (yaml = '') => makeConfig(scratch.sub(`b76-${n++}`), `providers: [claude, codex, kimi]\n${yaml}`);
const resolveWith = (header: Record<string, string>, yaml = '') => resolveSpec(splitSpecs(specText(header, repo))[0]!, { config: configWith(yaml), loadProject: () => undefined });
const order = (s: { model: string; effort: string }) => `${s.model}/${s.effort}`;

describe('BAN0276-MODELS: a banned codex model never runs', () => {
  it('BAN0276-MODELS: model_pin: true does not keep gpt-6.2-sol; the preview says banned', () => {
    const spec = resolveWith({ task: 'ACTL-1', agent: 'codex', class: 'hard', model: 'gpt-6.2-sol', effort: 'high', model_pin: 'true' });
    assert.equal(order(spec), 'gpt-6.1-sol/high');
    assert.deepEqual(spec.requested, { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
    assert.match(summarizeSpecs([spec]).join('\n'), /rewritten: codex gpt-6\.2-sol\/high → gpt-6\.1-sol\/high \(banned\)/);
  });

  it('BAN0276-MODELS: enforce_matrix: false and a configured default still do not run gpt-6.2', () => {
    assert.equal(order(resolveWith({ task: 'ACTL-2', agent: 'codex', model: 'gpt-6.2-astra', effort: 'high' }, 'providers_config:\n  codex: {enforce_matrix: false}\n')), 'gpt-6.1-sol/medium');
    assert.equal(order(resolveWith({ task: 'ACTL-3-MERGE', agent: 'codex' }, 'defaults: {model: gpt-6.2-sol, effort: high}\nproviders_config:\n  codex: {enforce_matrix: false}\n')), 'gpt-6.1-sol/medium');
  });

  it('BAN0276-MODELS: the launch guard refuses a banned order', () => {
    assert.throws(() => validateLaunch(configWith(), { task: 'ACTL-4', agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, {}), /gpt-6\.2-sol is banned/);
  });
});

describe('banned_models: configuration, records and resume', () => {
  it('an empty list lifts the ban; a list for another provider bans there', () => {
    assert.equal(order(resolveWith({ task: 'ACTL-5', agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, 'providers_config:\n  codex: {enforce_matrix: false, banned_models: []}\n')), 'gpt-6.2-sol/high');
    const claude = resolveWith({ task: 'ACTL-6', agent: 'claude', model: 'claude-opus-5-5', effort: 'high' }, 'providers_config:\n  claude: {banned_models: ["claude-opus-*"]}\n');
    assert.equal(order(claude), 'claude-sonnet-5-5/medium');
    assert.equal(claude.matrixRewrite?.banned, 'claude-opus-*');
  });

  it('refuses a malformed list and a model_matrix cell that names a banned model', () => {
    assert.throws(() => configWith('providers_config:\n  codex: {banned_models: gpt-6.2-*}\n'), /banned_models must be a list of model-ID globs/);
    assert.throws(() => configWith('model_matrix:\n  hard:\n    codex: {model: gpt-6.2-sol, effort: high}\n'), /model_matrix\.hard\.codex: gpt-6\.2-sol is banned/);
    assert.throws(() => resolveWith({ task: 'ACTL-7', agent: 'claude', model: 'claude-opus-5-5', effort: 'high' }, 'providers_config:\n  claude: {banned_models: ["claude-*"]}\n'), /no allowed model to run instead/);
  });

  it('the task record and the stats keep the banned order and the model that ran', () => {
    const config = configWith();
    const spec = resolveSpec(splitSpecs(specText({ task: 'ACTL-8', agent: 'codex', class: 'sim', model: 'gpt-6.2-sol', effort: 'high', model_pin: 'true' }, repo))[0]!, { config, loadProject: () => undefined });
    const record = parseTaskRecord(renderTaskMd(recordFromSpec(spec, config, 0), 'x'))!;
    assert.deepEqual([record.requested.model, record.model, record.effort, record.bannedRewritten], ['gpt-6.2-sol', 'gpt-6.1-sol', 'high', 'gpt-6.2-*']);
    const base = { v: 1, at: '2026-11-28T21:00:00.000Z', task: 'ACTL-8', cohort: null, project: null, started: '2026-11-28T20:50:00.000Z', reportAt: null, closedAt: null, cancelledAt: null } as unknown as HistoryRecord;
    const rows = foldHistory([{ ...base, event: 'report', requested: record.requested, effective: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, banned_rewritten: 'gpt-6.2-*' } as HistoryRecord]);
    assert.equal(rows[0]?.banned_rewritten, 'gpt-6.2-*');
    assert.equal(computeStats(rows)[0]?.banned_rewritten, 1);
  });

  it('a task started on gpt-6.2-sol resumes on the matrix cell of its class', async () => {
    const config = configWith();
    const tmux = new FakeTmux(config.session);
    const ctx = new Context(new DiskRunner({ dryRun: false, respond: tmux.respond }), config, () => {});
    seedTask(config, 'OLD-1', { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', modelClass: 'merge', windowId: '@77', repos: [{ path: repo, worktree: repo }], requested: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium' } });
    const plan = await planResume(ctx, ['OLD-1']);
    assert.equal(order(plan.items[0]!), 'gpt-6.1-sol/medium');
    assert.match(plan.summary.join('\n'), /rewritten: codex gpt-6\.2-sol\/medium → gpt-6\.1-sol\/medium \(banned\)/);
  });
});
