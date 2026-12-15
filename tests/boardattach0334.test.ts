import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runBoardEffect } from '../src/core/board.ts';
import { RecordingRunner } from '../src/core/runner.ts';
import { FakeTmux, makeConfig, runCli, useScratch } from './helpers.ts';

const scratch = useScratch();

/** A runner on which `command -v <tool>` finds only `tool`. */
const withClipboard = (tool: string | undefined, tmux = new FakeTmux()) => new RecordingRunner({ dryRun: false, respond: (cmd, args, opts) => {
  if (cmd === 'sh' && args[1] === 'command -v "$1"') return { code: args[3] === tool ? 0 : 1 };
  if (cmd === 'tmux' && args[0] === 'list-keys') return { code: 1 };
  return tmux.respond(cmd, args, opts);
} });

it('BOARDATTACH0334: Enter outside tmux copies the attach command to the clipboard and says "copied"', async () => {
  const config = makeConfig(scratch.sub('copy'));
  for (const [tool, platformTool] of [['wl-copy', 'wl-copy'], ['clip.exe', 'clip.exe']] as const) {
    const runner = withClipboard(tool);
    const notice = await runBoardEffect(runner, config, { type: 'switch', task: 'NC-1', window: 'nc-1' }, { insideTmux: false });
    if (process.platform === 'darwin') continue; // pbcopy there; the Linux/WSL tools are what this checks
    assert.equal(notice.level, 'info', notice.text);
    assert.match(notice.text, /Not inside tmux: copied "agentctl attach NC-1" \((?:wl-copy|clip\.exe)\); paste it in a terminal\./);
    const copy = runner.calls.find(call => call.line.startsWith(platformTool));
    assert.equal(copy?.input, 'agentctl attach NC-1');
  }
  const none = await runBoardEffect(withClipboard(undefined), config, { type: 'switch', task: 'NC-1', window: 'nc-1' }, { insideTmux: false });
  assert.equal(none.level, 'error');
  assert.match(none.text, /Not inside tmux: run "agentctl attach NC-1" \(not copied: no clipboard tool found/);
});

it('BOARDATTACH0334: board --tmux in a terminal outside tmux attaches it to the board window at once; --no-attach and scripts get the command', async () => {
  const config = makeConfig(scratch.sub('attach'));
  const tmux = new FakeTmux();
  const runner = withClipboard(undefined, tmux);
  const attached = await runCli(config, runner, ['board', '--tmux'], { stdinIsTTY: true, insideTmux: false });
  assert.equal(attached.code, 0, attached.stderr);
  assert.ok(tmux.seen.some(seen => seen.startsWith('select-window')), tmux.seen.join());
  assert.ok(runner.commands.some(command => command.startsWith("tmux attach-session -t '=agentctl'")), runner.commands.join('\n'));
  assert.doesNotMatch(attached.stdout, /Open it:/);

  for (const [args, deps] of [[['board', '--tmux', '--no-attach'], { stdinIsTTY: true, insideTmux: false }], [['board', '--tmux'], { stdinIsTTY: false, insideTmux: false }], [['board', '--tmux'], { stdinIsTTY: true, insideTmux: true }]] as const) {
    const quiet = withClipboard(undefined, tmux);
    const printed = await runCli(config, quiet, [...args], deps);
    assert.equal(printed.code, 0, printed.stderr);
    assert.match(printed.stdout, /Open it: tmux attach -t '=agentctl' \\; select-window -t board/);
    assert.ok(!quiet.commands.some(command => command.includes('attach-session')), `${args.join(' ')} ${JSON.stringify(deps)}`);
  }
});
