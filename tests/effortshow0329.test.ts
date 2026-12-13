import assert from 'node:assert/strict';
import { it } from 'node:test';
import { MCP_TOOLS } from '../src/core/mcp-tools.ts';
import { planQueueAdd } from '../src/core/queue.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { summarizeSpecs } from '../src/core/summary.ts';
import { fakeWatcher, makeConfig, makeContext, specText, useScratch } from './helpers.ts';

/*
 * EFFORTSHOW0329: the matrix silently rewrote the requested effort (codex high → medium, medium → low): previews showed only the applied order
 * on the head line and the confirm answer said nothing. Both now say requested → applied and why.
 */
const scratch = useScratch();

it('EFFORTSHOW0329: new/queue previews and the queue confirm show requested → applied effort and why', async () => {
  const repo = scratch.sub('effortshow/repo');
  const config = makeConfig(scratch.sub('effortshow'), 'providers: [claude, codex]\ncapacity: {snapshot: false, codex_refresh: false}\nmcp: {allow: [queue]}\n');
  const { ctx } = makeContext(config);
  const high = specText({ task: 'NC-FIX-1', agent: 'codex', class: 'bugfix', effort: 'high' }, repo);
  const medium = specText({ task: 'NC-GATE-2', agent: 'codex', class: 'gate', effort: 'medium' }, repo);
  const spec = resolveSpec(splitSpecs(high)[0]!, { config, loadProject: () => undefined });
  assert.equal(spec.effort, 'medium');
  assert.match(summarizeSpecs([spec])[0]!, /^NC-FIX-1 {2}codex\/gpt-6\.2-sol\/medium {2}REQUESTED→APPLIED: effort high → medium \(matrix class bugfix\)$/);
  const plan = await planQueueAdd(ctx, splitSpecs(high + medium));
  const text = plan.summary.join('\n');
  assert.match(text, /NC-FIX-1 {2}codex\/gpt-6\.2-sol\/medium {2}priority normal {2}REQUESTED→APPLIED: effort high → medium \(matrix class bugfix\)/);
  assert.match(text, /NC-GATE-2 {2}codex\/gpt-6\.2-sol\/low {2}priority normal {2}REQUESTED→APPLIED: effort medium → low \(matrix class gate\)/);

  fakeWatcher(config);
  const queue = MCP_TOOLS.find(tool => tool.name === 'queue')!;
  const deps = { context: () => ctx, notify: async () => {} };
  const preview = await queue.run(deps, { spec: high });
  assert.match(preview.text, /REQUESTED→APPLIED: effort high → medium/);
  const token = /preview_token: (\S+)/.exec(preview.text)?.[1];
  assert.ok(token, preview.text);
  const done = await queue.run(deps, { confirm: true, preview_token: token });
  assert.equal(done.isError, undefined, done.text);
  assert.match(done.text, /NC-FIX-1: codex gpt-6\.2-sol\/medium; REQUESTED→APPLIED: effort high → medium \(matrix class bugfix\)/);
});
