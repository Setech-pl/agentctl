import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { withCommandStage } from '../src/core/command-stage.ts';
import { Context } from '../src/core/context.ts';
import * as fileLock from '../src/core/file-lock.ts';
import { withStartLock } from '../src/core/start-lock.ts';
import { DiskRunner, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();

function exited(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  return new Promise(resolve => child.once('exit', () => resolve(child.pid!)));
}

it('TICKBLOCK0322-LOCK: start.lock of a dead or recycled holder PID is reclaimed at once, not after start_lock_stale_s', async t => {
  const root = scratch.sub('lock');
  const config = makeConfig(root);
  const ctx = new Context(new DiskRunner({ dryRun: false }), config, () => {});
  const file = path.join(config.stateDir, 'start.lock');
  fs.mkdirSync(config.stateDir, { recursive: true });
  const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => live.kill('SIGKILL'));
  await new Promise(resolve => live.once('spawn', resolve));
  const holders: [string, number, string | undefined][] = [
    ['dead watch PID', await exited(), 'start-of-the-dead-watch'],
    // The PID answers kill(pid, 0) but belongs to a process started after the holder: the holder is gone.
    ['recycled PID', live.pid!, 'start-of-the-dead-watch'],
  ];
  for (const [label, pid, start] of holders) {
    fs.writeFileSync(file, String(pid));
    const stat = fs.statSync(file);
    fs.writeFileSync(`${file}.owner.json`, JSON.stringify({ pid, task: 'KILLED-LAUNCH', at: new Date().toISOString(), start, ino: stat.ino, dev: stat.dev }));
    // Two seconds of acquisition budget instead of the 180 s stale age: a reclaim that waits for the age times out here.
    const result = await withCommandStage(2000, undefined, () => withStartLock(ctx, async () => 'started', 'NEXT'));
    assert.equal(result, 'started', label);
    assert.equal(fs.existsSync(file), false, label);
  }
  // The live holder itself (its own start time recorded) is never mistaken for a dead one.
  const identity = (fileLock as { processIdentity?: (pid: number) => { start: string } | undefined }).processIdentity;
  const start = identity?.(live.pid!)?.start;
  assert.notEqual(start, undefined, 'the identity of a live process is readable');
  fs.writeFileSync(file, String(live.pid));
  const stat = fs.statSync(file);
  fs.writeFileSync(`${file}.owner.json`, JSON.stringify({ pid: live.pid, task: 'LIVE', at: new Date().toISOString(), start, ino: stat.ino, dev: stat.dev }));
  await assert.rejects(withCommandStage(300, undefined, () => withStartLock(ctx, async () => 'stolen', 'NEXT')), /Timed out waiting for .*start\.lock/);
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}.owner.json`, { force: true });
});

it('PIDLOCK0323: a recycled holder PID can now belong to the lock contender', t => {
  const file = path.join(scratch.sub('self-pid'), 'start.lock');
  fs.writeFileSync(file, String(process.pid));
  const { ino, dev } = fs.statSync(file);
  fs.writeFileSync(`${file}.owner.json`, JSON.stringify({
    pid: process.pid, task: 'PREVIOUS', at: new Date().toISOString(), start: 'previous-process', ino, dev,
  }));
  const recovered = t.mock.fn();
  const release = fileLock.tryFileLock(file, { task: 'CURRENT', staleMs: 180_000, recovered });
  assert.ok(release);
  try { assert.equal(recovered.mock.callCount(), 1); } finally { release(); }
});
