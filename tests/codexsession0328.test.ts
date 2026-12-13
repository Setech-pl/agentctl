import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { planResume, resumeTasks } from '../src/core/resume.ts';
import type { ExecOptions, ExecResult } from '../src/core/runner.ts';
import { readTaskRecord, taskDir } from '../src/core/taskstore.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

/*
 * CODEXSESSION0328 (prod 12.12, after a reboot of the Mac): all five Codex tasks were resumed with `codex resume 01a26a66-…`, died with
 * "ERROR: No saved session found with ID 01a26a66-…" (pane exit 1), and the watch retried them with the same dead session ID.
 */
const scratch = useScratch();
const DEAD = '01a26a66-0000-4000-8000-000000000001', LIVE = '02b37b77-0000-4000-8000-000000000002';

function world(name: string, agent: 'codex' | 'claude') {
  const root = scratch.sub(name);
  const config = makeConfig(root, 'capacity: {snapshot: false, codex_refresh: false}\nlimits: {claude: 3, codex: 3}\n');
  const tmux = new FakeTmux();
  const respond = (cmd: string, args: string[], opts: ExecOptions): Partial<ExecResult> | undefined =>
    cmd === 'git' ? { code: 0, stdout: args.includes('rev-parse') ? 'a'.repeat(40) + '\n' : '' } : tmux.respond(cmd, args, opts);
  const runner = new DiskRunner({ dryRun: false, startTime: Date.now(), respond });
  const ctx = new Context(runner, config, () => {});
  const worktree = path.join(root, 'wt'), home = path.join(root, `${agent}-home`);
  fs.mkdirSync(worktree, { recursive: true });
  const env: Record<string, string> = agent === 'codex' ? { CODEX_HOME: home } : { CLAUDE_CONFIG_DIR: home };
  const record = seedTask(config, 'ESCORT-FIX-6', { agent, model: agent === 'codex' ? 'gpt-6.1-sol' : 'sonnet', effort: 'high', env, repos: [{ path: path.join(root, 'repo'), worktree }] });
  fs.mkdirSync(taskDir(config, record.window), { recursive: true });
  fs.writeFileSync(path.join(taskDir(config, record.window), 'sessions.json'), JSON.stringify({ [agent]: [{ id: DEAD }] }));
  return { root, config, tmux, runner, ctx, worktree, home, record };
}

it('CODEXSESSION0328: a Codex session that no longer exists is not resumed; the task starts afresh in its worktree with a recovery note', async () => {
  const w = world('codex-dead', 'codex');
  // The Codex home holds other sessions, not this one (lost with the reboot).
  const day = path.join(w.home, 'sessions', '2026', '12', '12');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-12-12T10-00-00-${LIVE}.jsonl`), '{}\n');
  const plan = await planResume(w.ctx, ['ESCORT-FIX-6']);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0]!.sessionId, undefined, 'the dead ID is not passed to codex resume');
  assert.match(plan.summary.join('\n'), /fresh start, original prompt \(session 01a26a66 is gone\)/);
  const results = await resumeTasks(w.ctx, plan);
  assert.equal(results.length, 1);
  const scripts = fs.readdirSync(taskDir(w.config, w.record.window)).map(f => path.join(taskDir(w.config, w.record.window), f))
    .filter(f => fs.statSync(f).isFile()).map(f => fs.readFileSync(f, 'utf8')).join('\n');
  assert.doesNotMatch(scripts, new RegExp(`resume'?\\s+'?${DEAD}`), 'no launch resumes the dead session');
  // What was queued for the agent (written to TASK.md as the pending prompt, then delivered).
  const prompt = [...w.runner.written.values(), ...w.runner.calls.map(call => JSON.stringify(call)), readTaskRecord(w.config, w.record.window)?.pendingPrompt ?? ''].join('\n');
  assert.match(prompt, /previous attempt of this task died.*01a26a66-.*inspect `git status` and `git log`, recover and keep any uncommitted work/s);
  assert.match(prompt, /previous attempt of this task died[\s\S]*Do ESCORT-FIX-6\./, 'the original task (TASK.md) follows the note');
});

it('CODEXSESSION0328: a Codex session that exists is resumed by its ID', async () => {
  const w = world('codex-live', 'codex');
  const day = path.join(w.home, 'sessions', '2026', '12', '12');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-12-12T10-00-00-${DEAD}.jsonl`), '{}\n');
  const plan = await planResume(w.ctx, ['ESCORT-FIX-6']);
  assert.equal(plan.items[0]!.sessionId, DEAD);
});

it('CODEXSESSION0328: a session the agent refused ("No saved session found") is never tried again, even if a file says otherwise', async () => {
  const w = world('codex-refused', 'codex');
  const day = path.join(w.home, 'sessions', '2026', '12', '12');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-12-12T10-00-00-${DEAD}.jsonl`), '{}\n');
  // What resume or the watch's launch check records when Codex answers "ERROR: No saved session found with ID …".
  fs.writeFileSync(path.join(taskDir(w.config, w.record.window), 'dead-sessions.json'), JSON.stringify([DEAD]));
  const plan = await planResume(w.ctx, ['ESCORT-FIX-6']);
  assert.equal(plan.items[0]!.sessionId, undefined);
  assert.equal(plan.items[0]!.originalPrompt, true);
  const { NO_SAVED_SESSION } = await import('../src/core/session-check.ts');
  assert.match(`ERROR: No saved session found with ID ${DEAD}`, NO_SAVED_SESSION);
  assert.match(`No conversation found with session ID: ${DEAD}`, NO_SAVED_SESSION);
});

it('CODEXSESSION0328: Claude resume has the same check (projects/<project>/<id>.jsonl)', async () => {
  const w = world('claude-dead', 'claude');
  fs.mkdirSync(path.join(w.home, 'projects', 'other-project'), { recursive: true });
  let plan = await planResume(w.ctx, ['ESCORT-FIX-6']);
  assert.equal(plan.items[0]!.sessionId, undefined, 'a Claude session file that is gone is not resumed');
  assert.equal(plan.items[0]!.originalPrompt, true);
  const project = path.join(w.home, 'projects', w.worktree.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, `${DEAD}.jsonl`), '{}\n');
  plan = await planResume(w.ctx, ['ESCORT-FIX-6']);
  assert.equal(plan.items[0]!.sessionId, DEAD);
});
