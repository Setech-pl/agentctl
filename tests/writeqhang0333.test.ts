import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { McpWriteLoop, mcpRequestDir, readMcpRequests, type McpRequest } from '../src/core/mcp-requests.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

/*
 * WRITEQHANG0333 (full gate of 0.27.18 hung ~30 min in tests/writeq0298-loop.test.ts on Node 22): a write-loop test waited for its
 * requests with a 2 s wall-clock budget, which ran out on a loaded host. The assertion threw before loop.stop(), and the loop's poll timer
 * and folder watch kept the test process alive for ever. The loop no longer holds its process open (the watch lives by its own tick loop),
 * and the loop tests wait for events instead of a wall-clock budget.
 */
const scratch = useScratch();

/** What keeps this process's event loop alive, by kind (a deterministic count, no clock). */
function keepAlive(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const kind of process.getActiveResourcesInfo()) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return counts;
}

it('WRITEQHANG0333: a running write loop that nobody stopped does not keep its process alive', async () => {
  const config = makeConfig(scratch.sub('unref'));
  const ctx = new Context(new DiskRunner({ dryRun: false, respond: new FakeTmux().respond }), config, () => {});
  fs.mkdirSync(mcpRequestDir(config), { recursive: true });
  const request: McpRequest = { id: '00000000-0000-4000-8000-000000000333', seq: 1, tool: 'close', args: { task: 'HANG-1' }, scope: null, key: '1',
    label: 'HANG-1', task: 'HANG-1', requestedAt: new Date(Date.UTC(2026, 11, 14, 12)).toISOString(), status: 'pending' };
  fs.writeFileSync(path.join(mcpRequestDir(config), `${request.id}.json`), JSON.stringify(request));
  const loop = new McpWriteLoop(ctx, { notify: async () => {} }, async () => ({ text: 'ok' }), { pollMs: 10 });
  const before = keepAlive();
  loop.start();
  try {
    await loop.idle();
    assert.equal(readMcpRequests(config)[0]?.status, 'done');
    const after = keepAlive();
    for (const kind of ['Timeout', 'FSEventWrap']) {
      assert.equal(after.get(kind) ?? 0, before.get(kind) ?? 0, `the running loop holds the process open with a ${kind}`);
    }
  } finally { await loop.stop(); }
});
