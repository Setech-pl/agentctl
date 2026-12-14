import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { MCP_TOOLS, publishDegradedMcpSnapshot, publishMcpSnapshot, type McpDeps, type ToolResult } from '../src/core/mcp-tools.ts';
import { saveEntry } from '../src/core/queue.ts';
import type { ExecOptions } from '../src/core/runner.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

/*
 * STATUSTASKS0333 (release gate of 0.27.18, live-mcp-parity: "Cannot read properties of undefined (reading 'some')"): MCP status with
 * format json answered a degraded watch snapshot (heartbeat-only publication "snapshot preparation", or any watch health warning) with
 * snapshot_note, fallback text and disk but no `tasks`, and the 8 s response-budget partial was plain text. Contract: status JSON always
 * carries `tasks`; when the data is not current it is the last known list, each entry and the answer marked stale.
 */
const scratch = useScratch();
/** An answer that is not JSON fails the contract as an assertion, not as a parse error. */
function json(text: string): Record<string, unknown> {
  try { return JSON.parse(text); } catch { assert.fail(`status JSON answered plain text: ${text.slice(0, 200)}`); }
}
const drain = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };

function world(name: string, yaml = '') {
  const config = makeConfig(scratch.sub(name), `capacity: {snapshot: false, codex_refresh: false}\n${yaml}`);
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
  const ctx = new Context(runner, config, () => {});
  const deps: McpDeps = { context: () => ctx, notify: async () => {} };
  const status = async (args: Record<string, unknown> = {}) => json((await MCP_TOOLS.find(t => t.name === 'status')!.run(deps, { format: 'json', ...args })).text) as Record<string, any>;
  return { config, runner, ctx, status };
}

const queued = (ctx: Context, task: string) => saveEntry(ctx, { seq: 1, order: 1, task, status: 'queued', priority: 'normal', agent: 'claude', model: 'opus',
  effort: 'high', after: [], queuedAt: new Date(ctx.runner.now()).toISOString(), spec: `---\ntask: ${task}\nagent: claude\n---\nPrompt.\n` });

type Task = { task: string; state: string; stale?: boolean };

it('STATUSTASKS0333: a degraded heartbeat-only snapshot still answers status JSON with the last known tasks, marked stale', async () => {
  const w = world('heartbeat');
  seedTask(w.config, 'LIVE-1');
  await queued(w.ctx, 'QUEUED-1');
  // The first collection of a fresh watch has not finished: the heartbeat publishes a snapshot with rows only (no capacity, no queue).
  await publishDegradedMcpSnapshot(w.ctx, undefined, 'snapshot preparation', { rows: [] });
  const data = await w.status();
  assert.match(data.snapshot_note, /pominięty etap – snapshot preparation/);
  assert.ok(Array.isArray(data.tasks), `status JSON without tasks: ${JSON.stringify(Object.keys(data))}`);
  assert.equal(data.tasks_stale, true);
  const byTask = new Map((data.tasks as Task[]).map(t => [t.task, t]));
  assert.equal(byTask.get('LIVE-1')?.stale, true);
  assert.equal(byTask.get('QUEUED-1')?.state, 'registered');
  assert.ok((data.tasks as Task[]).every(t => t.stale === true));
});

it('STATUSTASKS0333: a complete snapshot past the watch stale alarm serves its rows as the last known tasks with their time', async () => {
  const w = world('stale', 'watch: {stale_alarm_s: 300}\n');
  seedTask(w.config, 'OLD-1');
  await publishMcpSnapshot(w.ctx);
  const at = new Date(w.runner.now()).toISOString();
  await w.runner.sleep(400_000);
  const data = await w.status();
  assert.ok(Array.isArray(data.tasks), `status JSON without tasks: ${JSON.stringify(Object.keys(data))}`);
  assert.deepEqual((data.tasks as Task[]).map(t => [t.task, t.stale]), [['OLD-1', true]]);
  assert.equal(data.tasks_at, at);
});

it('STATUSTASKS0333: status JSON keeps its task list when the response budget runs out', async () => {
  const config = makeConfig(scratch.sub('budget'), 'capacity: {snapshot: false, codex_refresh: false}\n');
  let release!: () => void;
  const held = new Promise<void>(yes => { release = yes; });
  class BlockedRunner extends DiskRunner {
    override async exec(cmd: string, args: string[], opts?: ExecOptions) { await held; return super.exec(cmd, args, opts); }
  }
  const ctx = new Context(new BlockedRunner({ dryRun: false, respond: new FakeTmux().respond }), config, () => {});
  let now = 0;
  const timers = new Map<() => void, number>();
  const deps: McpDeps = { context: () => ctx, notify: async () => {}, budgetClock: {
    now: () => now, schedule: (fn, ms) => { timers.set(fn, now + ms); return () => { timers.delete(fn); }; },
  } };
  seedTask(config, 'BUSY-1');
  let result: ToolResult | undefined;
  const pending = MCP_TOOLS.find(t => t.name === 'status')!.run(deps, { format: 'json' }).then(r => { result = r; });
  await drain();
  now += 8000; for (const [fn, at] of timers) if (at <= now) { timers.delete(fn); fn(); }
  await drain();
  const answer = result;
  release(); await pending;
  assert.ok(answer, 'the budget answered');
  const data = json(answer.text) as Record<string, any>;
  assert.match(data.partial, /response budget exhausted/);
  assert.deepEqual((data.tasks as Task[]).map(t => [t.task, t.stale]), [['BUSY-1', true]]);
});
