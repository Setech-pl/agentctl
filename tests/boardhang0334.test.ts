import assert from 'node:assert/strict';
import { it } from 'node:test';
import { RefreshScheduler, type RefreshClock } from '../src/board/refresh-scheduler.ts';

/** Virtual time: timers fire only when the test advances the clock. */
function virtualClock() {
  let now = 0, seq = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock: RefreshClock = {
    set: (callback, delay) => { const id = ++seq; timers.set(id, { at: now + delay, callback }); return id; },
    clear: timer => { timers.delete(timer as number); },
  };
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].callback();
      await flush();
    }
    now = end;
    await flush();
  };
  return { clock, advance, now: () => now, flush };
}

it('BOARDHANG0334: a board refresh that never settles is reported, then abandoned, and the board refreshes on', async () => {
  const v = virtualClock();
  let calls = 0;
  const events: string[] = [];
  const scheduler: RefreshScheduler = new RefreshScheduler(() => {
    calls++;
    // The first refresh waits for a child process that never ends (15.12: the board inside tmux, ~80 min).
    if (calls === 1) { scheduler.stage = 'zbieranie stanu zadań (tmux, Git)'; return new Promise<void>(() => {}); }
    return Promise.resolve();
  }, () => 2000, error => assert.fail(String(error)), v.clock, {
    stallMs: 5000, abandonMs: 60_000, now: v.now,
    onStall: (elapsed, stage) => events.push(`stall ${elapsed} ${stage}`),
    onAbandon: (elapsed, stage) => events.push(`abandon ${elapsed} ${stage}`),
    onSettled: (elapsed, _stage, abandoned) => events.push(`settled ${elapsed}${abandoned ? ' abandoned' : ''}`),
  });
  scheduler.start();
  await v.flush();
  assert.equal(calls, 1);
  await v.advance(5000);
  assert.deepEqual(events, ['stall 5000 zbieranie stanu zadań (tmux, Git)'], 'the board says what it waits for');
  await v.advance(55_000);
  assert.ok(events.includes('abandon 60000 zbieranie stanu zadań (tmux, Git)'), events.join('\n'));
  await v.advance(2000);
  assert.equal(calls, 2, 'a fresh refresh runs after the stuck one was abandoned');
  await v.advance(2000);
  assert.equal(calls, 3, 'and the board keeps refreshing on its pace');
  assert.equal(scheduler.abandoned, 1);
  scheduler.stop();
});

it('BOARDHANG0334: at most two stuck refreshes are left behind; then the board keeps saying it waits instead of piling up', async () => {
  const v = virtualClock();
  let calls = 0;
  const stalls: string[] = [];
  const scheduler = new RefreshScheduler(() => { calls++; return new Promise<void>(() => {}); }, () => 2000, () => {}, v.clock, {
    stallMs: 5000, abandonMs: 60_000, now: v.now, onStall: (_elapsed, stage) => stalls.push(stage),
  });
  scheduler.start();
  await v.advance(10 * 62_000);
  assert.equal(calls, 2);
  assert.equal(scheduler.abandoned, 2);
  assert.ok(stalls.some(stage => /^2 earlier refreshes/.test(stage)));
  scheduler.stop();
});
