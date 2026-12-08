import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { journalPath, readJournal } from '../src/core/journal.ts';
import { McpWriteLoop, mcpRequestResources, readMcpRequests, recordMcpRequest } from '../src/core/mcp-requests.ts';
import { applyMcpRequest, auditPath, MCP_TOOLS, type McpDeps } from '../src/core/mcp-tools.ts';
import { saveEntry } from '../src/core/queue.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, specText, useScratch } from './helpers.ts';

const scratch = useScratch();
const notifier = {notify: async () => {}};

function fixture(name: string) {
  const config = makeConfig(scratch.sub(name), 'mcp: {allow: [queue, queue_rm, cancel]}\n');
  const runner = new DiskRunner({dryRun: false, respond: new FakeTmux().respond});
  const ctx = new Context(runner, config, () => {});
  const deps: McpDeps = {context: out => new Context(runner, config, out), notify: async () => {},
    budgetClock: {now: () => 0, schedule: () => () => {}}};
  const call = (tool: string, args: Record<string, unknown>, client = deps) => MCP_TOOLS.find(t => t.name === tool)!.run(client, args as never);
  fs.mkdirSync(config.stateDir, {recursive: true});
  fs.writeFileSync(path.join(config.stateDir, 'queue-worker.json'), JSON.stringify({pid: process.pid, at: runner.now()}));
  return {config, ctx, deps, call};
}

it('WRITEQ0298B-FIFO: prefix, cohort cancel and replacement reserve all affected task resources', async () => {
  const {config, ctx, call} = fixture('fifo');
  seedTask(config, 'ABC-123', {cohort: 'Batch'});
  const repo = scratch.sub('fifo-repo');
  const queueSpec = specText({task: 'ABC-456', agent: 'claude'}, repo, 'Prompt.');
  await saveEntry(ctx, {seq: 1, order: 1, task: 'ABC-456', cohort: 'Batch', priority: 'normal', status: 'queued',
    queuedAt: new Date(ctx.runner.now()).toISOString(), agent: 'claude', model: 'sonnet', effort: 'high', after: [], spec: queueSpec});
  for (const [tool, args] of [
    ['queue_rm', {task: 'abc-4'}],
    ['cancel', {cohort: 'Batch'}],
    ['queue', {spec: queueSpec, replace: true}],
  ] as const) {
    const preview = await call(tool, args);
    assert.ok(!preview.isError, preview.text);
    const accepted = await call(tool, {confirm: true, preview_token: /preview_token: ([a-f0-9-]+)/.exec(preview.text)?.[1]});
    assert.match(accepted.text, /^Accepted:/);
  }
  const [prefix, cohort, replacement] = readMcpRequests(config);
  for (const [request, expected] of [[prefix, ['ABC-456']], [cohort, ['ABC-123', 'ABC-456']], [replacement, ['ABC-456']]] as const) {
    const resources = mcpRequestResources(request!);
    for (const id of expected) assert.ok(resources.includes(`task:${id}`), JSON.stringify(resources));
  }
});

it('WRITEQ0298B-AUDIT: sync confirms and at least twenty concurrent applying writers retain every audit line', async t => {
  const {config, call, deps} = fixture('audit');
  const file = auditPath(config);
  const rename = fs.promises.rename;
  let injected = false;
  t.mock.method(fs.promises, 'rename', async (from: string, to: string) => {
    if (to === file && !injected) {
      injected = true;
      await call('cancel', {task: 'SYNC', confirm: true});
    }
    return rename(from, to);
  });
  const denied = (i: number) => applyMcpRequest(deps, {
    id: 'test', seq: i, tool: 'queue_rm', args: {task: `AUDIT-${i}`}, key: '', label: '', scope: null,
    requestedAt: new Date().toISOString(), status: 'applying',
  }).catch(() => undefined);
  const applying = Array.from({length: 24}, (_, i) => denied(i));
  if (!injected) await call('cancel', {task: 'SYNC', confirm: true});
  await Promise.all(applying);
  const entries = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(entries.filter(e => e.tool === 'cancel').length, injected ? 2 : 1);
  for (let i = 0; i < 24; i++) assert.equal(entries.filter(e => e.task === `AUDIT-${i}`).length, 2);
});

it('WRITEQ0298B-REPLAY: SIGKILL after claim or after apply leaves exactly one final event', {timeout: 75_000}, async () => {
  for (const point of ['claim', 'event', 'published']) {
    const {config, ctx} = fixture(point);
    const {request} = await recordMcpRequest(ctx, {tool: 'queue_rm', args: {task: 'X'}, task: 'X', key: '', label: 'X', scope: null});
    const marker = path.join(config.stateDir, 'applied');
    const child = fork(new URL('./fixtures/writeq-crash.ts', import.meta.url), [config.path, point, marker], {stdio: ['ignore', 'inherit', 'inherit', 'ipc']});
    const exited = once(child, 'exit');
    try {
      assert.equal(await Promise.race([once(child, 'message').then(([message]) => message), exited.then(() => 'exited')]), point);
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    assert.equal(fs.existsSync(marker), point !== 'claim');
    for (let restart = 0; restart < 2; restart++) {
      const loop = new McpWriteLoop(ctx, notifier, async () => assert.fail('must not repeat interrupted writes'));
      loop.start();
      await loop.idle();
      await loop.stop();
    }
    const final = readMcpRequests(config).find(r => r.id === request.id);
    assert.equal(final?.status, point === 'claim' ? 'failed' : 'done');
    assert.equal(readJournal(config, -1).filter(e => e.kind === (point === 'claim' ? 'mcp-failed' : 'mcp-applied')).length, 1, journalPath(config));
  }
});
