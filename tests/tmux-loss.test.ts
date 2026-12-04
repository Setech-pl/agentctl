import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { FakeTmux, makeConfig, makeContext, seedTask, useScratch } from './helpers.ts';
import { collectStatus } from '../src/core/status.ts';
import { readJournal } from '../src/core/journal.ts';
import { sessionsFile, readTaskSessions } from '../src/core/usage.ts';
import { buildClaudeSettings } from '../src/core/events.ts';
import { handleEvent } from '../src/core/event-command.ts';
import { Alerts } from '../src/core/alert.ts';
import { findResumable } from '../src/core/resume.ts';
const scratch = useScratch();
test('lost server/session stays visible with recovery, one durable event per loss', async () => {
  const config = makeConfig(scratch.sub('loss'));
  const fake = new FakeTmux();
  const now = Date.UTC(2026, 10, 24, 4);
  const { ctx } = makeContext(config, { respond: fake.respond, startTime: now });
  const wt = scratch.sub('worktree');
  const record = seedTask(config, 'LOST', { windowId: '@1', repos: [{ path: wt, worktree: wt }] });
  fs.writeFileSync(sessionsFile(config, record.window), JSON.stringify({ claude: [{ id: 'saved-session' }] }));
  const noSession = seedTask(config, 'FRESH', {
    windowId: '@2', launchAt: new Date(now - 53_000).toISOString(), promptDelivery: 'launching', pendingPrompt: 'Do FRESH.',
    repos: [{ path: wt, worktree: wt }],
  });
  seedTask(config, 'LEGACY');
  seedTask(config, 'CLOSED', { closed: true });
  seedTask(config, 'CANCELLED', { cancelled: true });
  fake.add('lost', 'Working');
  fake.add('fresh', 'Working');
  await collectStatus(ctx, { progress: false });
  fake.windows = [];
  const rows = await collectStatus(ctx, { progress: false });
  const lost = rows.find(r => r.task === 'LOST')!;
  assert.equal(lost.state, 'needs-attention');
  assert.equal(lost.finished, false);
  // VANISHED0279: LEGACY's window was already missing at the first look, while the session lived: a window loss, so dead.
  assert.equal(rows.find(r => r.task === 'LEGACY')!.state, 'dead');
  assert.match(lost.hint!, /tmux.*(server|session).*lost|utracono.*tmux/i);
  assert.match(lost.hint!, /agentctl resume LOST/);
  const fresh = rows.find(r => r.task === noSession.task)!;
  assert.equal(fresh.state, 'needs-attention');
  assert.match(fresh.hint!, /re-queue.*new task.*worktree/i);
  const resumable = await findResumable(ctx);
  assert.equal(resumable.find(r => r.task === 'LOST')?.sessionId, 'saved-session');
  assert.ok(resumable.some(r => r.task === noSession.task && !r.originalPrompt), 'a server restart retains the provider resume mode');
  await collectStatus(ctx, { progress: false });
  const next = makeContext(config, { respond: fake.respond });
  await collectStatus(next.ctx, { progress: false });
  assert.equal(readJournal(config).filter(e => e.kind === 'tmux-lost' && e.task === 'LOST').length, 1);
  assert.equal(readJournal(config).filter(e => e.kind === 'tmux-lost' && ['CLOSED', 'CANCELLED'].includes(e.task!)).length, 0);
  fake.add('watch');
  assert.equal((await collectStatus(ctx, { progress: false })).find(r => r.task === 'LOST')!.state, 'needs-attention');
  fake.add('lost', 'Working');
  await collectStatus(ctx, { progress: false });
  fake.windows = [];
  await collectStatus(ctx, { progress: false });
  assert.equal(readJournal(config).filter(e => e.kind === 'tmux-lost' && e.task === 'LOST').length, 2);
});
test('a dead window of a living session says the window is gone, not "server/session lost"', async () => {
  const config = makeConfig(scratch.sub('pane-death'));
  const fake = new FakeTmux();
  const { ctx } = makeContext(config, { respond: fake.respond });
  const wt = scratch.sub('pane-worktree');
  seedTask(config, 'PANE', { windowId: '@9', repos: [{ path: wt, worktree: wt }] });
  fs.writeFileSync(sessionsFile(config, 'pane'), JSON.stringify({ claude: [{ id: 'pane-session' }] }));
  fake.add('pane', 'Working');
  await collectStatus(ctx, { progress: false });
  fake.windows = fake.windows.filter((w) => w.name !== 'pane');
  fake.add('watch'); // the session lives; only the task window died
  const row = (await collectStatus(ctx, { progress: false })).find((r) => r.task === 'PANE')!;
  assert.equal(row.state, 'dead', 'VANISHED0279: only the window died: the task is dead with a resume hint');
  assert.match(row.hint!, /serwer\/sesja tmux działa|server lives/);
  assert.doesNotMatch(row.hint!, /Utracono serwer\/sesję/);
  assert.match(row.hint!, /agentctl resume PANE/);
  assert.equal(readJournal(config).filter((e) => e.kind === 'tmux-lost' && e.task === 'PANE').length, 1, 'a dead window of a living session is still one durable event');
});
test('SessionStart remembers session before the first prompt and is available to resume', async () => {
  const config = makeConfig(scratch.sub('early'));
  const { ctx } = makeContext(config);
  const wt = scratch.sub('early-wt');
  const record = seedTask(config, 'EARLY', { attemptId: 'attempt-early', repos: [{ path: wt, worktree: wt }] });
  const settings = buildClaudeSettings('EARLY', ['node', '/agentctl.js'], undefined, record.attemptId) as { hooks: Record<string, unknown> };
  assert.ok(settings.hooks.SessionStart);
  const alerts = new Alerts(ctx, { notify: async () => {} });
  await handleEvent(ctx, alerts, { task: 'EARLY', agent: 'claude', kind: 'session-start' as never, attempt: record.attemptId, payload: { session_id: 'early-id', transcript_path: path.join(wt, 'early.jsonl') } });
  assert.equal(readTaskSessions(config, record.window).claude?.[0]?.id, 'early-id');
  assert.equal(fs.existsSync(path.join(config.stateDir, record.window, 'transcript-session.json')), false, 'early session receipt must not pin a not-yet-created transcript');
  assert.equal((await findResumable(ctx))[0]?.sessionId, 'early-id');
});
test('VANISHED0279: a window that vanished after a session end (SessionEnd other) is dead with a one-line resume hint; the event logs the Mac load at the moment of loss', async () => {
  const config = makeConfig(scratch.sub('vanished'));
  const fake = new FakeTmux();
  const now = Date.UTC(2026, 11, 3, 13, 13);
  const { ctx } = makeContext(config, { respond: fake.respond, startTime: now });
  const wt = scratch.sub('vanished-wt');
  const record = seedTask(config, 'PC-GONE', { windowId: '@5', started: new Date(now - 600_000).toISOString(), repos: [{ path: wt, worktree: wt }] });
  fs.writeFileSync(sessionsFile(config, record.window), JSON.stringify({ claude: [{ id: 'gone-session' }] }));
  fake.add('pc-gone', 'Working');
  fake.add('watch');
  await collectStatus(ctx, { progress: false });
  fs.writeFileSync(path.join(config.stateDir, record.window, 'session-end.json'), JSON.stringify({ at: new Date(now - 1000).toISOString(), reason: 'other' }));
  fake.windows = fake.windows.filter(w => w.name !== 'pc-gone');
  const load = process.env.AGENTCTL_READY_LOAD;
  process.env.AGENTCTL_READY_LOAD = '87.4,16';
  try {
    const row = (await collectStatus(ctx, { progress: false })).find(r => r.task === 'PC-GONE')!;
    assert.equal(row.state, 'dead');
    assert.match(row.hint!, /^Okno zadania zniknęło po zakończeniu sesji \(SessionEnd: other\), serwer\/sesja tmux działa .*; wznów: agentctl resume PC-GONE/);
    assert.doesNotMatch(row.hint!, /\n/, 'one line');
    const events = readJournal(config).filter(e => e.task === 'PC-GONE' && e.kind === 'tmux-lost');
    assert.equal(events.length, 1);
    assert.match(events[0]!.text, /obciążenie Maca w chwili utraty: 87\.4 \(16 CPU\)/);
  } finally {
    if (load === undefined) delete process.env.AGENTCTL_READY_LOAD; else process.env.AGENTCTL_READY_LOAD = load;
  }
});
