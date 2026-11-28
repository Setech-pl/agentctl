import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { collectStatus } from '../src/core/status.ts';
import { taskDir } from '../src/core/taskstore.ts';
import { DiskRunner, FakeTmux, makeConfig, REPO_ROOT, seedTask, useScratch } from './helpers.ts';

/*
 * Regression scenarios of ACTL-0275 A. Before 0.27.5 every status collection (watch every interval, MCP status) ran
 * `tmux capture-pane` for every live task window and guessed the state from the screen: 4.6 s for 90 windows under load
 * (spike ACTL-0267 bench). The Claude registry and the transcript settle a working or idle window; the screen is read again
 * only when the files change or disagree, an event arrives, or the capture is a minute old. Only 0.27.4 APIs are imported.
 */
const scratch = useScratch();
const F = path.join(REPO_ROOT, 'tests', 'fixtures', 'native');
const WORKING = '● Running npm test\n\n✻ Thinking… (12s · esc to interrupt)\n';

function world(name: string, windows: number, status: 'busy' | 'idle') {
  const root = scratch.sub(name);
  const config = makeConfig(root);
  const tmux = new FakeTmux();
  const turn = fs.readFileSync(path.join(F, 'claude-turn-done.jsonl'), 'utf8').split('\n').filter(Boolean);
  const started = new Date(Date.now() - 600_000).toISOString();
  const registry = path.join(root, 'claude-home', 'sessions');
  fs.mkdirSync(registry, { recursive: true });
  for (let i = 1; i <= windows; i++) {
    const task = `NC-${i}`, session = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    seedTask(config, task, { windowId: `@${i}`, started, attemptStarted: started, attemptId: `a${i}` });
    const transcript = path.join(root, 'claude-home', 'projects', 'w', `${session}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, `${(status === 'busy' ? turn.slice(0, 3) : turn).join('\n').replaceAll('11111111-2222-4333-8444-555555555555', session)}\n`);
    fs.writeFileSync(path.join(taskDir(config, task.toLowerCase()), 'native-session.json'), JSON.stringify({ sessionId: session, transcript, at: new Date().toISOString(), source: 'session-start' }));
    // Registry entries name live processes: this test's own pid stands in for every Claude process (one file per window).
    fs.writeFileSync(path.join(registry, `${process.pid}${String(i).padStart(3, '0')}.json`), JSON.stringify({ pid: process.pid, sessionId: session, tmux: `agentctl:@${i}.%${i}`, status, statusUpdatedAt: Date.now() }));
    tmux.add(task.toLowerCase(), status === 'busy' ? WORKING : '❯ \n', `@${i}`);
  }
  const runner = new DiskRunner({ dryRun: false, startTime: Date.now(), respond: tmux.respond });
  return { ctx: new Context(runner, config, () => {}), captures: () => runner.queries.filter((q) => q.includes('capture-pane')).length };
}

describe('NATIVE0275-CAPTURE: settled windows are not captured on every status collection', () => {
  it('NATIVE0275-CAPTURE: 12 working Claude windows: the second collection captures none of them', async () => {
    const w = world('busy', 12, 'busy');
    const rows = await collectStatus(w.ctx, { progress: false });
    assert.deepEqual([...new Set(rows.map((r) => r.state))], ['working']);
    const first = w.captures();
    assert.ok(first >= 12);
    const again = await collectStatus(w.ctx, { progress: false });
    assert.deepEqual([...new Set(again.map((r) => r.state))], ['working']);
    assert.equal(w.captures() - first, 0);
  });

  it('NATIVE0275-CAPTURE: idle Claude windows after a finished turn keep their state without another capture', async () => {
    const w = world('idle', 6, 'idle');
    const rows = await collectStatus(w.ctx, { progress: false });
    const first = w.captures();
    const again = await collectStatus(w.ctx, { progress: false });
    assert.deepEqual(again.map((r) => r.state), rows.map((r) => r.state));
    assert.equal(w.captures() - first, 0);
  });
});

describe('STATUS0275-FSYNC: an unchanged idle observation is not rewritten on every collection', () => {
  it('STATUS0275-FSYNC: a working window keeps the same idle-observation.json file across collections', async () => {
    const root = scratch.sub('fsync');
    const config = makeConfig(root); // no session files: the window is captured, as in 0.27.4
    const tmux = new FakeTmux();
    seedTask(config, 'NC-1', { windowId: '@1', attemptId: 'a1' });
    tmux.add('nc-1', WORKING, '@1');
    const ctx = new Context(new DiskRunner({ dryRun: false, startTime: Date.now(), respond: tmux.respond }), config, () => {});
    const file = path.join(taskDir(config, 'nc-1'), 'idle-observation.json');
    await collectStatus(ctx, { progress: false });
    await collectStatus(ctx, { progress: false });
    const before = fs.statSync(file);
    await collectStatus(ctx, { progress: false });
    const after = fs.statSync(file);
    assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs], 'no atomic rewrite (and fsync) of an unchanged observation');
  });
});
