import assert from 'node:assert/strict';
import { it } from 'node:test';
import { HostRunner, HostUnreachable } from '../src/core/host-runner.ts';
import { runOnHost } from '../src/core/host-ssh.ts';
import { RecordingRunner, type ExecOptions } from '../src/core/runner.ts';

const host = { ssh: 'krzet@pc', port: 22, env: {} } as never;
const WARNING = 'bash: warning: setlocale: LC_ALL: cannot change locale (en_US.UTF-8)\n';

/** A fake ssh: the remote bash warns about every locale it was sent and has not got; answers come from `answer`. */
function fakeSsh(answer: (command: string) => { code: number; stdout?: string; stderr?: string }) {
  const sent: NodeJS.ProcessEnv[] = [];
  const runner = new RecordingRunner({ dryRun: false, respond: (cmd: string, args: string[], opts: ExecOptions) => {
    if (cmd !== 'ssh') return undefined;
    const env = opts.env ?? process.env;
    sent.push(env);
    const locale = Object.keys(env).some(key => key === 'LANG' || key.startsWith('LC_'));
    const reply = answer(args.at(-1)!);
    return { code: reply.code, stdout: reply.stdout ?? '', stderr: `${locale ? WARNING : ''}${reply.stderr ?? ''}` };
  } });
  return { runner, sent };
}

it('SSHLOCALE0334: remote calls never send the Mac\'s LANG/LC_* (the WSL bash warned on every call and the start was refused as unreachable)', async () => {
  const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG };
  process.env.LC_ALL = 'en_US.UTF-8';
  process.env.LANG = 'en_US.UTF-8';
  try {
    const { runner, sent } = fakeSsh(() => ({ code: 0, stdout: 'ok\n' }));
    const remote = new HostRunner(runner, 'pc', host);
    const result = await remote.exec('tmux', ['-V'], { readOnly: true });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, '', 'the remote shell got no foreign locale');
    assert.ok(sent.length > 0 && sent.every(env => !Object.keys(env).some(key => key === 'LANG' || key === 'LANGUAGE' || key.startsWith('LC_'))));
    assert.ok(sent.every(env => env.PATH === process.env.PATH), 'the rest of the environment stays');
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

it('SSHLOCALE0334: only ssh\'s own failure (255) or a connection that never answered makes a host unreachable, never what stderr says', async () => {
  // A remote command that fails with any text on stderr: the host answered.
  const failing = fakeSsh(() => ({ code: 1, stderr: WARNING + 'fatal: not a git repository\n' }));
  const failed = await runOnHost(failing.runner, 'pc', host, 'git status');
  assert.deepEqual([failed.state, failed.code], ['reachable', 1]);
  await assert.doesNotReject(new HostRunner(failing.runner, 'pc', host).exec('git', ['status']));
  // A slow remote command past its local budget after the host answered: slow, not unreachable.
  const slow = fakeSsh(() => ({ code: 1, stdout: 'partial\n', stderr: 'ETIMEDOUT after 20000ms' }));
  const timed = await runOnHost(slow.runner, 'pc', host, 'git worktree add x');
  assert.deepEqual([timed.state, timed.timedOut], ['reachable', true]);
  // ssh's own failure and a connection that never answered stay unreachable.
  const down = fakeSsh(() => ({ code: 255, stderr: 'ssh: connect to host pc port 22: Connection refused\n' }));
  assert.equal((await runOnHost(down.runner, 'pc', host, 'true')).state, 'unreachable');
  await assert.rejects(new HostRunner(down.runner, 'pc', host).exec('true', []), HostUnreachable);
  const silent = fakeSsh(() => ({ code: 1, stderr: 'ETIMEDOUT after 20000ms' }));
  assert.equal((await runOnHost(silent.runner, 'pc', host, 'true')).state, 'unreachable');
});
