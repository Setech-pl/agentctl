import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { HostRunner } from '../src/core/host-runner.ts';
import { transientStartError } from '../src/core/queue.ts';
import { RealRunner, type ExecOptions, type ExecResult } from '../src/core/runner.ts';
import { useScratch } from './helpers.ts';

const scratch = useScratch();
const host = { ssh: 'owner@fake-pc', port: 22, env: {} } as never;
// The runner's TIMER_STALL_SLACK_MS (1000) plus a margin: a stall this long makes the command timer fire late in every run.
const STALL_MS = 1000 + 300;

/** A fake ssh on PATH: it answers the remote HOME probe at once and marks that it has finished. */
function fakeSsh(dir: string): string {
  const bin = path.join(dir, 'bin'), done = path.join(dir, 'ssh-done');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\nprintf '%s' /home/owner\n: > '${done}'\n`, { mode: 0o755 });
  return done;
}

/**
 * The Mac watch tick already slow (prod 16.12): the event loop is blocked right after ssh was spawned and its timer armed, until
 * ssh has answered and the timer is long due. No sleep decides the outcome: the block ends on the fixture's own mark.
 */
class StalledTick extends RealRunner {
  private readonly done: string;
  constructor(done: string) { super(); this.done = done; }
  override exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const running = super.exec(cmd, args, opts);
    if (cmd === 'ssh') {
      const start = performance.now();
      while (!fs.existsSync(this.done) || performance.now() - start < (opts.timeoutMs ?? 0) + STALL_MS) { /* stalled tick */ }
    }
    return running;
  }
}

it('REMOTEIO0337: a remote call that answered during a stalled watch tick is not killed as "ETIMEDOUT" by its late timer', async () => {
  const dir = scratch.sub('stall'), done = fakeSsh(dir), saved = process.env.PATH;
  process.env.PATH = `${path.join(dir, 'bin')}${path.delimiter}${saved}`;
  try {
    const remote = new HostRunner(new StalledTick(done), 'pc', host);
    // prod: "PERF-PC-1: start z kolejki – host pc: sh failed: ETIMEDOUT after 20000ms"
    const home = await remote.checked('sh', ['-c', 'printf "%s" "$HOME"'], { readOnly: true, timeoutMs: 50 });
    assert.equal(home.stdout, '/home/owner');
    assert.equal(home.code, 0);
  } finally { process.env.PATH = saved; }
});

it('REMOTEIO0337: a command that really overruns still times out, and a remote check timeout reschedules only its own start', async () => {
  const dir = scratch.sub('hang'), bin = path.join(dir, 'hang');
  fs.writeFileSync(bin, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  const r = await new RealRunner().exec(bin, [], { timeoutMs: 100 });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /ETIMEDOUT after 100ms/);
  assert.ok(transientStartError('claude on pc CLI version check failed (exit 1): ETIMEDOUT after 20000ms (20 s; tool_check_timeout_s)'));
  assert.ok(transientStartError('host pc: tmux is unavailable (ETIMEDOUT after 20000ms (20 s; tool_check_timeout_s))'));
});
