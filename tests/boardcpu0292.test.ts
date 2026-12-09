import assert from 'node:assert/strict';
import { it } from 'node:test';
import { BOARD_REFRESH_MS, BOARD_UNATTENDED_AFTER_MS, BOARD_UNATTENDED_REFRESH_MS, boardNextRefreshMs } from '../src/core/board.ts';
import { launchScript } from '../src/core/launch-script.ts';

it('BOARDCPU0292: a slow board refresh stretches the cadence so it uses at most a quarter of the time', () => {
  assert.equal(boardNextRefreshMs(BOARD_REFRESH_MS, 100, 0), BOARD_REFRESH_MS);
  // Field 07.12: one refresh took ~1.6 s every 2 s (80% of a core). Now the next one waits 6.4 s.
  assert.equal(boardNextRefreshMs(BOARD_REFRESH_MS, 1600, 0), 6400);
});

it('BOARDCPU0292: an unattended board refreshes every 30 s until the next key', () => {
  assert.equal(boardNextRefreshMs(BOARD_REFRESH_MS, 100, BOARD_UNATTENDED_AFTER_MS - 1), BOARD_REFRESH_MS);
  assert.equal(boardNextRefreshMs(BOARD_REFRESH_MS, 100, BOARD_UNATTENDED_AFTER_MS), BOARD_UNATTENDED_REFRESH_MS);
  assert.equal(boardNextRefreshMs(BOARD_REFRESH_MS, 20_000, BOARD_UNATTENDED_AFTER_MS), 80_000);
});

it('BOARDCPU0292: task launch scripts lower the agent priority; other scripts do not', () => {
  const low = launchScript(['claude', '--x'], {A: '1'}, true);
  assert.match(low, /\nrenice -n 10 -p \$\$ >\/dev\/null 2>&1 \|\| true\nexec claude --x\n$/);
  assert.doesNotMatch(launchScript(['claude'], {}), /renice/);
});
