import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { loadGlobalConfig } from '../src/core/config.ts';
import { Context } from '../src/core/context.ts';
import { MCP_TOOLS } from '../src/core/mcp-tools.ts';
import type { McpDeps, McpToolDef, ToolResult } from '../src/core/mcp-tools.ts';
import type { ExecOptions, ExecResult, RecordingOptions } from '../src/core/runner.ts';
import { DiskRunner, FakeTmux, useScratch } from './helpers.ts';
import { makeWorld, setClaudePlan } from './usage-world.ts';

/*
 * ACTL-0275 B: `usage` read fast path. On prod 0.26.5 the MCP `usage` read spent its whole budget in the status collection and the
 * token aggregation and answered only with the durable queue. The watch now keeps <state_dir>/usage-snapshot.json; MCP and CLI
 * `usage` build the report from it without a status collection, a session-log read or the Claude probe.
 * The USAGE0275-FAST scenario writes the snapshot file itself (no new import), so the proof against v0.27.4 fails on the answer.
 */
const scratch = useScratch();
const NOW = Date.parse('2026-11-02T12:00:00.000Z');
const tool = (name: string): McpToolDef => MCP_TOOLS.find((t) => t.name === name) as McpToolDef;

/** A runner whose tmux never answers: every status collection hangs until the response budget runs out. */
class BlockedTmuxRunner extends DiskRunner {
  private readonly expireBudget: () => void;

  constructor(options: RecordingOptions, expireBudget: () => void) {
    super(options);
    this.expireBudget = expireBudget;
  }

  override async exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    if (cmd === 'tmux') {
      // Only a request that reaches the blocked collection runs out of budget.
      this.expireBudget();
      return new Promise<ExecResult>(() => {});
    }
    return super.exec(cmd, args, opts);
  }
}

function setup(name: string, blocked: boolean) {
  const w = makeWorld(scratch, name, 'capacity: {claude_usage_probe: false, codex_refresh: false}\n');
  const tmux = new FakeTmux();
  let expire: (() => void) | undefined;
  const options = { dryRun: false, startTime: NOW, respond: tmux.respond };
  const runner = blocked ? new BlockedTmuxRunner(options, () => expire?.()) : new DiskRunner(options);
  const deps: McpDeps = {
    context: (out) => new Context(runner, loadGlobalConfig(path.dirname(w.config.path)), out),
    notify: async () => {},
    budgetClock: { now: () => NOW, schedule: (fn) => { expire = fn; return () => { expire = undefined; }; } },
  };
  const call = (n: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const def = tool(n);
    return def.run(deps, z.object(def.input).parse(args) as never);
  };
  const wt = w.worktree('nc-1');
  w.task('NC-1', wt, { started: '2026-11-01T09:00:00.000Z', cohort: 'sprint' });
  w.claudeSession(wt, 'sess-1', '2026-11-01T10:00:00.000Z');
  tmux.add('nc-1', '● Working\n  esc to interrupt\n');
  return { ...w, runner, deps, call };
}

const plan = (provider: string, percent: number | null) => ({ provider, available: percent !== null, readAt: percent === null ? null : NOW - 60_000, planType: null, windows: percent === null ? [] : [{ kind: 'session', label: '5h', minutes: 300, usedPercent: percent, resetsAt: NOW + 3_600_000 }], maxPercent: percent, note: percent === null ? 'no reading' : '', stale: false });
/** The file the watch writes (format version 1), written by hand so the scenario needs nothing new to import. */
function writeSnapshot(stateDir: string, ageMs: number): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'usage-snapshot.json'), JSON.stringify({
    version: 1, at: NOW - ageMs, collectMs: 31_000, providers: ['claude', 'codex'], horizonDay: '2026-09-28',
    plans: { claude: plan('claude', 62), codex: plan('codex', null) },
    tasks: [{ task: 'NC-1', agent: 'claude', model: 'opus', cohort: 'sprint', sessions: 1, buckets: { '2026-11-01|claude-opus-5-5': { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 300 } }, row: { state: 'working', closed: false, cancelled: false, window: 'alive' } }],
  }));
}
const report = (r: ToolResult) => JSON.parse(r.text.slice(r.text.search(/[[{]\s*\n/))) as { tasks: { task: string; fresh: number; state: string }[]; plans: Record<string, { maxPercent: number | null }> };

describe('USAGE0275-FAST: usage is served from the watch usage snapshot', () => {
  it('USAGE0275-FAST: a blocked status collection does not push usage to the queue fallback', async () => {
    const t = setup('fast-blocked', true);
    writeSnapshot(t.config.stateDir, 30_000);
    const r = await t.call('usage');
    assert.doesNotMatch(r.text, /Partial result|Durable queue/);
    assert.match(r.text, /^From the watch usage snapshot, 30 s old/);
    const data = report(r);
    assert.equal(data.plans.claude?.maxPercent, 62);
    assert.deepEqual(data.tasks.map((x) => [x.task, x.fresh, x.state]), [['NC-1', 1500, 'working']]);
  });

  it('USAGE0275-FAST: an old snapshot still answers when the budget runs out, with its age, instead of the queue', async () => {
    const t = setup('fast-old', true);
    writeSnapshot(t.config.stateDir, 3_600_000);
    const r = await t.call('usage');
    assert.match(r.text, /^Partial result: \d+ s response budget exhausted; the last usage snapshot of the watch follows\.\nFrom the watch usage snapshot, 3600 s old/);
    assert.doesNotMatch(r.text, /Durable queue/);
    assert.match(r.text, /claude\s+62%/);
  });
});

describe('ACTL-0275 B: the watch writes the usage snapshot', () => {
  it('the snapshot report equals the full collection for the same rows, and since beyond the horizon takes the full path', async () => {
    const { refreshUsageSnapshot, usageFromSnapshot, readUsageSnapshot, usageSnapshotRefresh } = await import('../src/core/usage-snapshot.ts');
    const { collectUsage } = await import('../src/core/usage-report.ts');
    const { listTaskRecords } = await import('../src/core/taskstore.ts');
    const t = setup('fast-equal', false);
    setClaudePlan(t.config.path, NOW, { session: 62, week: 41 });
    const ctx = t.deps.context(() => {});
    const rows = [{ task: 'NC-1', state: 'working', closed: false, cancelled: false, window: 'alive' }] as never[];
    assert.equal(await refreshUsageSnapshot(ctx, listTaskRecords(ctx.config), rows), true);
    assert.equal(usageSnapshotRefresh(ctx.config), undefined);
    assert.equal(await refreshUsageSnapshot(ctx, listTaskRecords(ctx.config), rows), false, 'within USAGE_REFRESH_MS nothing is collected again');
    const snap = readUsageSnapshot(ctx.config)!;
    assert.equal(snap.at, NOW);
    const fast = usageFromSnapshot(ctx, { since: '30d' })!;
    const full = await collectUsage(ctx, { since: '30d', rows });
    assert.deepEqual(fast.report.tasks, full.tasks);
    assert.deepEqual(fast.report.providers, full.providers);
    assert.deepEqual(fast.report.cohorts, full.cohorts);
    assert.equal(fast.report.plans.claude?.maxPercent, full.plans.claude?.maxPercent);
    assert.equal(fast.rowsFrom, 'usage snapshot');
    assert.equal(usageFromSnapshot(ctx, { since: '60d' }), undefined, 'older than the 35-day horizon: full path');
    assert.equal(usageFromSnapshot(ctx, { since: '7d', maxAgeMs: -1 }), undefined);
  });

  it('a running refresh is not started twice and the watch stage does not wait for it', async () => {
    const { refreshUsageSnapshot, usageSnapshotRefresh } = await import('../src/core/usage-snapshot.ts');
    const { listTaskRecords } = await import('../src/core/taskstore.ts');
    const t = setup('fast-once', false);
    const ctx = t.deps.context(() => {});
    const first = refreshUsageSnapshot(ctx, listTaskRecords(ctx.config), undefined);
    assert.ok(usageSnapshotRefresh(ctx.config));
    assert.equal(await refreshUsageSnapshot(ctx, listTaskRecords(ctx.config), undefined, true), false);
    assert.equal(await first, true);
  });

  it('the CLI-style read keeps working without a snapshot (full path)', async () => {
    const { usageFromSnapshot } = await import('../src/core/usage-snapshot.ts');
    const t = setup('fast-none', false);
    assert.equal(usageFromSnapshot(t.deps.context(() => {}), {}), undefined);
    const r = await t.call('usage', { since: '30d' });
    assert.match(r.text, /^Plan limits - /);
  });
});

export type { ExecResult };
