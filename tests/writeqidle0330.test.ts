import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { McpWriteLoop, mcpRequestDir, readMcpRequests, type McpRequest } from '../src/core/mcp-requests.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

/*
 * WRITEQIDLE0330 (full gate of 0.27.17 hung for hours in tests/writeq0298-loop.test.ts under Node 26 on a busy host): McpWriteLoop.idle()
 * waited for "no pass running and no job", but a running loop starts a new pass from its poll timer while a pass is still reading the
 * request folder. When a pass took longer than the poll interval, every pass ended with the next one already started and idle() never
 * returned. idle() waits for the pass running when it is called and for every scheduled request, not for passes the poll starts later.
 */
const scratch = useScratch();
const notifier = { notify: async () => {} };

function world(name: string, apply: (r: McpRequest) => Promise<{ text: string }>) {
  const config = makeConfig(scratch.sub(name));
  const ctx = new Context(new DiskRunner({ dryRun: false, respond: new FakeTmux().respond }), config, () => {});
  fs.mkdirSync(mcpRequestDir(config), { recursive: true });
  return { config, loop: new McpWriteLoop(ctx, notifier, apply, { pollMs: 10 }) };
}

// WRITEQHANG0333: the loop no longer keeps the process alive, so the timer that bounds the wait does (and is cleared once it settled).
// The bound only catches the hang (idle() that never returns); a loaded host with slow fsyncs must not fail it (0.27.19 release gate).
const HANG_MS = 30_000;
const within = <T>(promise: Promise<T>, ms: number): Promise<boolean> => new Promise<boolean>(resolve => {
  const timer = setTimeout(() => resolve(false), ms);
  void promise.then(() => { clearTimeout(timer); resolve(true); });
});

it('WRITEQIDLE0330: idle() of a running loop returns while each pass is slower than the poll interval', async t => {
  const w = world('slow-pass', async () => ({ text: 'ok' }));
  const readdir = fs.promises.readdir;
  // Every pass reads the folder for 25 ms; the poll fires every 10 ms (a loaded host).
  t.mock.method(fs.promises, 'readdir', async (...args: Parameters<typeof readdir>) => {
    await new Promise(resolve => setTimeout(resolve, 25));
    return readdir(...args);
  });
  w.loop.start();
  try {
    assert.ok(await within(w.loop.idle(), HANG_MS), 'idle() never returned');
  } finally { await w.loop.stop(); }
});

it('WRITEQIDLE0330: idle() still waits for a request that is being applied', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const applying = new Promise<void>(resolve => { started = resolve; });
  const w = world('running-job', async () => { started(); await gate; return { text: 'ok' }; });
  const request: McpRequest = { id: '00000000-0000-4000-8000-000000000001', seq: 1, tool: 'close', args: { task: 'IDLE-1' }, scope: null, key: '1',
    label: 'IDLE-1', task: 'IDLE-1', requestedAt: new Date(Date.UTC(2026, 11, 13, 12)).toISOString(), status: 'pending' };
  fs.writeFileSync(path.join(mcpRequestDir(w.config), `${request.id}.json`), JSON.stringify(request));
  w.loop.start();
  try {
    assert.ok(await within(applying, HANG_MS), 'the request was applied');
    const idle = w.loop.idle();
    assert.equal(await within(idle, 100), false, 'idle() returned before the running request settled');
    release();
    assert.ok(await within(idle, HANG_MS));
    assert.equal(readMcpRequests(w.config)[0]?.status, 'done');
  } finally { release(); await w.loop.stop(); }
});
