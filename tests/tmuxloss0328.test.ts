import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { readJournal } from '../src/core/journal.ts';
import { waitForReady } from '../src/core/ready.ts';
import { planResume, resumeTasks } from '../src/core/resume.ts';
import type { ExecOptions, ExecResult } from '../src/core/runner.ts';
import { Tmux } from '../src/core/tmux.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

/*
 * TMUXLOSS0328 (prod 12.12 ~15:07Z, Mac): the tmux server went with all six task windows (and the watch inside it); the owner saw only
 * "WATCH NIE DZIAŁA, ostatnia próbka 17 min temu". Then resume said "Resumed" for all six, and wrote "okno zakończyło pracę po wznowieniu"
 * for an agent that was running: a `tmux list-windows` that failed under load was read as "the window is gone".
 */
const scratch = useScratch();

it('TMUXLOSS0328-READY: a failed window listing under load is not "the window ended" while the agent starts', async () => {
  const tmux = new FakeTmux('agentctl');
  tmux.add('slow-1', 'READY> ');
  let failures = 2;
  const respond = (cmd: string, args: string[], opts: ExecOptions): Partial<ExecResult> | undefined =>
    cmd === 'tmux' && args[0] === 'list-windows' && failures-- > 0 ? { code: 1, stderr: 'ETIMEDOUT after 5000ms' } : tmux.respond(cmd, args, opts);
  const runner = new DiskRunner({ dryRun: false, respond });
  const result = await waitForReady(runner, new Tmux(runner, 'agentctl'), 'slow-1', { pattern: 'READY>', timeoutMs: 10_000, trackExit: true, intervalMs: 1 });
  assert.equal(result.exitCode, undefined, 'no exit was seen');
  assert.equal(result.ready, true);
  // A server that is really gone still ends the wait at once.
  const gone = new DiskRunner({ dryRun: false, respond: (cmd: string) => cmd === 'tmux' ? { code: 1, stderr: 'no server running on /tmp/tmux-1000/default' } : undefined });
  assert.equal((await waitForReady(gone, new Tmux(gone, 'agentctl'), 'slow-1', { pattern: 'READY>', timeoutMs: 10_000, trackExit: true, intervalMs: 1 })).exitCode, null);
});

it('TMUXLOSS0328-RESUME: resume reports each task truthfully and a failed task does not stop the others', async () => {
  const root = scratch.sub('resume');
  const config = makeConfig(root, 'capacity: {snapshot: false, codex_refresh: false}\nlimits: {claude: 3}\n');
  const tmux = new FakeTmux();
  const respond = (cmd: string, args: string[], opts: ExecOptions): Partial<ExecResult> | undefined => {
    if (cmd === 'git') return { code: 0, stdout: args.includes('rev-parse') ? 'a'.repeat(40) + '\n' : '' };
    if (cmd === 'tmux' && ['new-window', 'new-session'].includes(args[0]!) && args.includes('broken-1')) return { code: 1, stderr: 'server exited unexpectedly' };
    return tmux.respond(cmd, args, opts);
  };
  const runner = new DiskRunner({ dryRun: false, startTime: Date.now(), respond });
  const ctx = new Context(runner, config, () => {});
  for (const task of ['BROKEN-1', 'GOOD-1']) {
    const worktree = path.join(root, `wt-${task}`);
    fs.mkdirSync(worktree, { recursive: true });
    seedTask(config, task, { repos: [{ path: path.join(root, 'repo'), worktree }] });
  }
  const plan = await planResume(ctx, ['BROKEN-1', 'GOOD-1']);
  assert.deepEqual(plan.items.map(item => item.task), ['BROKEN-1', 'GOOD-1']);
  const results = await resumeTasks(ctx, plan);
  const { resumeOutcomeText } = await import('../src/core/resume.ts');
  const outcome = Object.fromEntries(results.map(r => [r.task, (r as { outcome?: string }).outcome]));
  assert.equal(outcome['BROKEN-1'], 'failed');
  assert.ok(['running', 'pending'].includes(outcome['GOOD-1'] ?? ''), `GOOD-1 was resumed (${outcome['GOOD-1']})`);
  const text = resumeOutcomeText(results).join('\n');
  assert.match(text, /NOT resumed BROKEN-1: .*tmux could not make the window/);
  assert.doesNotMatch(text, /Resumed: .*BROKEN-1/);
  assert.ok(tmux.windows.some(w => w.name === 'good-1'));
});

it('TMUXLOSS0328: a lost tmux server is one incident told once (desktop, journal, WALL); its later tasks join silently', async () => {
  const { tmuxServerLossTick, SERVER_LOST } = await import('../src/core/tmux-loss.ts');
  const config = makeConfig(scratch.sub('server'));
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
  const ctx = new Context(runner, config, () => {});
  const notices: string[] = [], posts: string[] = [];
  const hooks = { notify: async (text: string) => { notices.push(text); }, post: async (subject: string) => { posts.push(subject); } };
  const lost = (task: string) => ({ task, tmuxLost: true, hint: `${SERVER_LOST} (tmux server/session lost); agentctl resume ${task}` });
  const windowOnly = { task: 'OTHER', tmuxLost: true, hint: 'Okno zadania zniknęło, serwer/sesja tmux działa' };
  assert.match(await tmuxServerLossTick(ctx, [lost('A-1'), lost('B-1'), windowOnly], hooks) ?? '', /SERWER TMUX UTRACONY: 2 okien zadań zniknęło naraz \(A-1, B-1\)/);
  assert.equal(await tmuxServerLossTick(ctx, [lost('A-1'), lost('B-1'), lost('C-1')], hooks), undefined, 'the same incident');
  assert.deepEqual([notices.length, posts], [1, ['Serwer tmux utracony']]);
  assert.deepEqual(readJournal(config).filter(e => e.kind === 'tmux-server-lost').length, 1);
  await tmuxServerLossTick(ctx, [], hooks);
  assert.match(await tmuxServerLossTick(ctx, [lost('D-1')], hooks) ?? '', /1 okno zadania zniknęło/, 'a new loss is a new incident');
  assert.equal(notices.length, 1, 'one lost window has its own per-task notice; no second desktop notice');
  assert.equal(posts.length, 2, 'the new incident still reaches WALL and the journal');
});

it('TMUXLOSS0328: a watch that died with its tmux server says so in its one dead-watch notification', async () => {
  const { watchDeadAlarm } = await import('../src/core/watch-alarm.ts');
  const config = makeConfig(scratch.sub('dead'), 'watch: {stale_alarm_s: 300}\n');
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
  const ctx = new Context(runner, config, () => {});
  fs.mkdirSync(config.stateDir, { recursive: true });
  fs.writeFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'), JSON.stringify({ version: 1, at: runner.now() - 17 * 60_000, rows: [] }));
  const notices: string[] = [];
  await watchDeadAlarm(ctx, async text => { notices.push(text); });
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /WATCH NIE DZIAŁA.*17 min[\s\S]*SERWER TMUX UTRACONY\? Sesja agentctl nie istnieje/);
  assert.ok(readJournal(config).some(e => e.kind === 'tmux-server-lost'));
});
