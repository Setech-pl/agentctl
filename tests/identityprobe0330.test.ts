import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { currentProcessStart, withStateWriteLock } from '../src/core/file-lock.ts';
import { pendingStarts } from '../src/core/start-lock.ts';
import { useScratch } from './helpers.ts';

/*
 * IDENTITYPROBE0330 (review of STARTRESIDUE0328): every state write lock and every read of the start reservations probed a process
 * identity synchronously (Linux /proc/<pid>/stat, macOS `ps -o lstart` with a 2 s timeout). A failed probe of the watch's own start was
 * repeated on every lock, and the watch's own reservations were probed on every read: on an overloaded Mac, the case STARTRESIDUE0328
 * is about, each probe can hold the event loop for up to 2 s. The own PID needs no probe, and a failed own probe waits before it retries.
 * Linux only: the probe is a read of /proc, which the test counts.
 */
const scratch = useScratch();
const linux = process.platform === 'linux';
const ownStat = `/proc/${process.pid}/stat`;

function countProcReads(t: { mock: { method: typeof import('node:test').mock.method } }, fail: boolean): () => number {
  let reads = 0;
  const original = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', ((file: fs.PathOrFileDescriptor, options?: unknown) => {
    if (String(file) === ownStat) {
      reads++;
      if (fail) throw Object.assign(new Error('EIO: probe failed'), { code: 'EIO' });
    }
    return (original as (f: fs.PathOrFileDescriptor, o?: unknown) => unknown)(file, options);
  }) as typeof fs.readFileSync);
  return () => reads;
}

// Runs first in its own process: the identity of this process has not been read yet.
test('IDENTITYPROBE0330: a failed probe of the own start is not repeated for every write lock', { skip: !linux }, async t => {
  const dir = scratch.sub('locks');
  const reads = countProcReads(t, true);
  for (let i = 0; i < 10; i++) await withStateWriteLock(path.join(dir, 'state.json.write.lock'), async () => {});
  assert.ok(reads() <= 1, `own identity probed ${reads()} times for 10 locks`);
});

test('IDENTITYPROBE0330: the watch\'s own start reservations are read without probing its own identity', { skip: !linux }, async t => {
  const stateDir = scratch.sub('state');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120_000 });
  const start = currentProcessStart();
  t.mock.timers.reset();
  assert.ok(start, 'the own start is readable once the retry interval has passed');
  fs.writeFileSync(path.join(stateDir, 'start-reservations.json'), JSON.stringify([
    { id: 'r1', task: 'PROBE-1', window: 'probe-1', agent: 'claude', pid: process.pid, start, at: new Date().toISOString() },
  ]));
  const reads = countProcReads(t, false);
  for (let i = 0; i < 20; i++) assert.equal(pendingStarts({ stateDir }).length, 1);
  assert.equal(reads(), 0);
  // A reservation with the own PID but another start was left by an earlier process whose PID this one reuses: not live.
  fs.writeFileSync(path.join(stateDir, 'start-reservations.json'), JSON.stringify([
    { id: 'r2', task: 'PROBE-2', window: 'probe-2', agent: 'claude', pid: process.pid, start: `${start}0`, at: new Date().toISOString() },
  ]));
  assert.equal(pendingStarts({ stateDir }).length, 0);
});
