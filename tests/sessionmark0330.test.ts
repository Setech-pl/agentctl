import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Context } from '../src/core/context.ts';
import { checkLaunchHealth, LaunchHealthMemory } from '../src/core/launch-health.ts';
import { deadSessions, NO_SAVED_SESSION } from '../src/core/session-check.ts';
import { taskDir } from '../src/core/taskstore.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

/*
 * SESSIONMARK0330 (review of CODEXSESSION0328): the watch's launch check marked the task's session dead whenever the last screen of ANY
 * ended window contained "No saved session found" or "session … not found" — also an agent that worked for hours and showed that text
 * in its conversation. The next resume then dropped the conversation and started afresh. Only a refusal at launch marks a session dead.
 */
const scratch = useScratch();
const notifier = { notify: async () => {} };
const SESSION = '03c48c88-0000-4000-8000-000000000003';
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);

function world(name: string, fields: Record<string, unknown>) {
  const root = scratch.sub(name);
  const config = makeConfig(root, 'limits: {codex: 0}\n');
  const tmux = new FakeTmux(config.session);
  const runner = new DiskRunner({ dryRun: false, startTime: NOW, respond: tmux.respond });
  const ctx = new Context(runner, config, () => {});
  const repo = scratch.sub(`${name}/repo`);
  const pane = tmux.add('sessionmark-1', `ERROR: No saved session found with ID ${SESSION}\nsession ${SESSION} not found\n$ `);
  pane.exitCode = 1;
  const record = seedTask(config, 'SESSIONMARK-1', { agent: 'codex', windowId: pane.id, repos: [{ path: repo, worktree: repo }], ...fields });
  fs.mkdirSync(taskDir(config, record.window), { recursive: true });
  fs.writeFileSync(path.join(taskDir(config, record.window), 'sessions.json'), JSON.stringify({ codex: [{ id: SESSION }] }));
  return { config, ctx, record };
}

test('SESSIONMARK0330: a long-running agent whose ended window shows the refusal text keeps its session', async t => {
  const hoursAgo = new Date(NOW - 3 * 3_600_000).toISOString();
  const w = world('long-running', { launchAt: hoursAgo, started: hoursAgo, promptDelivery: 'sent' });
  const health = new LaunchHealthMemory();
  t.after(() => health.close());
  await checkLaunchHealth(w.ctx, health, notifier);
  assert.deepEqual(deadSessions(w.config, w.record.window), [], 'a session is not dead because its conversation mentions a refusal');
});

test('SESSIONMARK0330: the agent refusing the session at launch still marks it dead', async t => {
  const w = world('refused-at-launch', { launchAt: new Date(NOW).toISOString(), promptDelivery: 'launching' });
  const health = new LaunchHealthMemory();
  t.after(() => health.close());
  await checkLaunchHealth(w.ctx, health, notifier);
  assert.deepEqual(deadSessions(w.config, w.record.window), [SESSION]);
});

test('SESSIONMARK0330: the refusal pattern stays on one line', () => {
  assert.match(`session ${SESSION} not found`, NO_SAVED_SESSION);
  assert.doesNotMatch('the session ended.\nThe file was not found', NO_SAVED_SESSION);
  assert.doesNotMatch('session recording is on; config file not found', NO_SAVED_SESSION);
});
