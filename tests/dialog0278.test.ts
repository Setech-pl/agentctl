import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { answerBenignDialogs, benignDialog } from '../src/core/benign-dialogs.ts';
import type { StatusRow } from '../src/core/status.ts';
import { makeConfig, makeContext, useScratch } from './helpers.ts';

const scratch = useScratch();
const TIP = [
  '╭──────────────────────────────────────────╮',
  '│ Teach auto mode about your environment?   │',
  '│                                          │',
  '│ ❯ 1. Yes, set it up                       │',
  '│   2. Not now                              │',
  '│   3. Don\'t show again                     │',
  '╰──────────────────────────────────────────╯',
].map((l) => l.replace(/^│ ?|\s*│$/g, '')).join('\n');

describe('DIALOG0278-BENIGN: benign CLI dialogs are answered and logged', () => {
  it('DIALOG0278-BENIGN: the Claude auto-mode tip is recognized; a real question is not', () => {
    assert.equal(benignDialog('claude', `work\n${TIP}\n`)?.key, '3');
    assert.equal(benignDialog('codex', TIP), undefined);
    assert.equal(benignDialog('claude', 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n  3. Don\'t show again\n'), undefined);
    assert.equal(benignDialog('claude', '• the agent wrote: Teach auto mode about your environment?\n'), undefined);
  });

  it('DIALOG0278-BENIGN: watch presses 3 in a needs-input window showing the tip and logs it', async () => {
    const config = makeConfig(scratch.sub('dlg'));
    const { ctx, runner } = makeContext(config, {
      respond: (cmd, args) => (cmd === 'tmux' && args[0] === 'capture-pane' ? { stdout: TIP } : undefined),
    });
    const row = { task: 'D-1', agent: 'claude', state: 'needs-input', window: 'alive', windowName: 'd-1', windowId: null } as unknown as StatusRow;
    const lines = await answerBenignDialogs(ctx, [row, { ...row, task: 'D-2', state: 'working' } as StatusRow]);
    assert.deepEqual(lines, ['D-1: benign dialog "claude auto-mode tip" answered with 3']);
    assert.ok(runner.calls.some((c) => c.line.startsWith('tmux send-keys') && / 3$/.test(c.line)), runner.calls.map((c) => c.line).join('\n'));
  });
});
