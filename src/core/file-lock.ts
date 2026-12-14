import { checkResponseBudget, withoutResponseBudget } from './response-budget.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandStageRemaining } from './command-stage.ts';

interface LockOwner { pid: number; task: string; at: string; start: string }

/**
 * TICKBLOCK0322-LOCK: the identity of a running process: its start time (Linux /proc stat ticks since boot, elsewhere `ps -o lstart`)
 * and whether it is a zombie. A PID that answers `kill(pid, 0)` may be a recycled PID of another process or a killed, unreaped watch:
 * neither holds the lock. Undefined when the process is gone or its identity cannot be read.
 */
export function processIdentity(pid: number): { start: string; zombie: boolean } | undefined {
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[19]) return { start: fields[19], zombie: fields[0] === 'Z' };
    } else if (process.platform !== 'win32') {
      const line = execFileSync('ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='], {
        encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
      }).trim();
      const match = /^(\S+)\s+(.+)$/.exec(line);
      if (match) return { start: match[2]!.replace(/\s+/g, ' '), zombie: match[1]!.startsWith('Z') };
    }
  } catch { /* gone, or not readable here */ }
  return undefined;
}
let ownStart: string | undefined;
let ownStartTriedAt = -Infinity;
/**
 * IDENTITYPROBE0330: the probe is synchronous (macOS: `ps`, up to 2 s) and every state write lock records the result; a failed probe
 * waits a minute before it is tried again instead of running again for every lock of an overloaded host.
 */
const selfStart = (): string | undefined => {
  if (ownStart !== undefined) return ownStart;
  const now = Date.now();
  if (now - ownStartTriedAt < 60_000) return undefined;
  ownStartTriedAt = now;
  return ownStart = processIdentity(process.pid)?.start;
};
/** The start identity of this process, recorded next to its PID wherever a later process must tell it from a recycled PID. */
export const currentProcessStart = (): string | undefined => selfStart();

/**
 * STARTRESIDUE0328: the process that recorded (pid, start) still runs. A PID that answers kill(pid, 0) but now belongs to another
 * process (other start time, e.g. after a reboot) or is a zombie is not it. Without a recorded start only the PID is checked.
 */
export function holderAlive(pid: number, start: string | undefined): boolean {
  // IDENTITYPROBE0330: this process (the watch reading its own reservations) needs no probe; another start with its PID was an earlier process.
  if (pid === process.pid) { const own = selfStart(); return !start || !own || own === start; }
  try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; }
  if (!start) return true;
  const identity = processIdentity(pid);
  return !identity || (!identity.zombie && identity.start === start);
}
interface LockRecovery { task: string; staleMs: number; recovered: (owner: Partial<LockOwner>) => void }
const ownerFile = (file: string): string => `${file}.owner.json`;

function ownerDetails(file: string, pid: number, inode: fs.Stats): Partial<LockOwner> {
  try {
    const details = JSON.parse(fs.readFileSync(ownerFile(file), 'utf8'));
    if (details.pid === pid && details.ino === inode.ino && details.dev === inode.dev) return details;
  } catch { /* older writers store only the PID */ }
  return {pid, at: new Date(inode.mtimeMs).toISOString()};
}

function clearOwnerDetails(file: string): void {
  try { fs.unlinkSync(ownerFile(file)); } catch { /* best-effort diagnostic metadata */ }
}

function parseOwner(raw: string): Partial<LockOwner> {
  if (!raw.startsWith('{')) return { pid: Number(raw) };
  try {
    const owner = JSON.parse(raw);
    const at = typeof owner.at === 'number' ? new Date(owner.at).toISOString() : owner.at;
    return { pid: Number(owner.pid), ...(typeof owner.task === 'string' ? { task: owner.task } : {}), ...(typeof at === 'string' ? { at } : {}),
      ...(typeof owner.start === 'string' ? { start: owner.start } : {}) };
  } catch { return {}; }
}

/** A lock file older than the running system was left by a process of a previous boot, whatever its PID answers now. */
const predatesBoot = (stat: fs.Stats, now: number): boolean => stat.mtimeMs < now - os.uptime() * 1000 - 60_000;
/**
 * WSLSLEEP0331: on WSL2 the uptime does not count the time the VM slept while the wall clock does, so a lock taken before a sleep looks
 * older than the boot. A holder whose live PID still has the start time it recorded is that very process: it keeps the lock.
 */
const recordedHolderAlive = (pid: number, start: string | undefined): boolean => {
  if (!start) return false;
  const identity = processIdentity(pid);
  return Boolean(identity && !identity.zombie && identity.start === start);
};
const leftByPreviousBoot = (stat: fs.Stats, now: number, pid: number, start: string | undefined): boolean =>
  predatesBoot(stat, now) && !recordedHolderAlive(pid, start);
/** STARTRESIDUE0328: holder identities already compared, per lock inode (a contended write lock is polled every 10 ms). */
const comparedHolders = new Map<string, boolean>();
/** A write lock held longer than this by a live PID has that PID's identity compared with the one it recorded. */
const WRITE_LOCK_IDENTITY_AFTER_MS = 5000;

/**
 * STARTRESIDUE0328 (prod 12.12: after a reboot "Timed out waiting for …/agentctl-watch.log.write.lock" and "…/hosts/pc.json.write.lock"
 * for hours): a state write lock records its holder's PID and start time; a holder PID that now belongs to another process (recycled after
 * a reboot or a killed watch) or to a zombie does not hold the lock.
 */
function writerGone(file: string, stat: fs.Stats, pid: number, start: string | undefined, now: number): boolean {
  if (!start || now - stat.mtimeMs < WRITE_LOCK_IDENTITY_AFTER_MS) return false;
  // An unlinked lock can hand its inode to the next one: the key includes the time it was taken and the recorded holder.
  const key = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${pid}:${start}`;
  const known = comparedHolders.get(key);
  if (known !== undefined) return known;
  const identity = processIdentity(pid);
  const gone = Boolean(identity && (identity.zombie || identity.start !== start));
  if (comparedHolders.size > 256) comparedHolders.clear();
  comparedHolders.set(key, gone);
  return gone;
}

function recoverDeadOwner(file: string, recovery?: LockRecovery): void {
  try {
    const original = fs.lstatSync(file);
    if (!original.isFile()) return;
    const now = Date.now();
    const raw = fs.readFileSync(file, 'utf8').trim();
    const owner = !raw.startsWith('{') && recovery ? ownerDetails(file, Number(raw), original) : parseOwner(raw);
    const at = Date.parse(owner.at ?? '');
    const pid = owner.pid;
    const validPid = pid !== undefined && Number.isSafeInteger(pid) && pid > 0;
    let dead = !validPid && now - original.mtimeMs >= (recovery ? 30_000 : 5000);
    if (validPid) {
      dead = Boolean(recovery && Number.isFinite(at) && now - at >= Math.max(30_000, recovery.staleMs));
      if (!dead) {
        try { process.kill(pid, 0); } catch (e) { dead = (e as NodeJS.ErrnoException).code === 'ESRCH'; }
      }
      // A live PID holds the lock only if it is the recorded process: a zombie or a recycled PID (other start time) is reclaimed at once.
      if (!dead && recovery) {
        const identity = processIdentity(pid);
        dead = Boolean(identity && (identity.zombie || owner.start && identity.start !== owner.start));
      }
      if (!dead && !recovery) dead = leftByPreviousBoot(original, now, pid, owner.start) || writerGone(file, original, pid, owner.start, now);
      else if (!dead) dead = leftByPreviousBoot(original, now, pid, owner.start);
    }
    if (dead && sameLock(file, original)) {
      if (recovery) clearOwnerDetails(file);
      fs.unlinkSync(file);
      recovery?.recovered(owner);
    }
  } catch { /* owner released it */ }
}

function sameLock(file: string, expected: fs.Stats): boolean {
  const current = fs.lstatSync(file, { throwIfNoEntry: false });
  return current?.ino === expected.ino && current.dev === expected.dev;
}

/** Non-blocking variant for synchronous sampling. A skipped competing read can be sampled on the next look. */
export function tryFileLock(file: string, recovery?: LockRecovery): (() => void) | undefined {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      const identity = fs.fstatSync(fd);
      const release = () => {
        try {
          if (!sameLock(file, identity)) return;
          if (recovery) clearOwnerDetails(file);
          fs.unlinkSync(file);
        }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      };
      try {
        // STARTRESIDUE0328: a plain write lock carries its holder's start time too (start.lock keeps it in its owner file).
        const start = recovery ? undefined : selfStart();
        fs.writeFileSync(fd, start ? JSON.stringify({ pid: process.pid, start }) : String(process.pid));
        if (recovery) {
          clearOwnerDetails(file);
          try {
            const start = selfStart();
            fs.writeFileSync(ownerFile(file), JSON.stringify({pid: process.pid, task: recovery.task, at: new Date().toISOString(), ...(start ? {start} : {}), ino: identity.ino, dev: identity.dev}), {mode: 0o600, flag: 'wx'});
          } catch { /* a writer from 0.26.0 can still recover the PID lock */ }
        }
      } catch (error) { release(); throw error; } finally { fs.closeSync(fd); }
      return release;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      recoverDeadOwner(file, recovery);
    }
  }
  return undefined;
}

export class FileLockTimeout extends Error {
  readonly file: string;
  constructor(file: string) { super(`Timed out waiting for ${file}`); this.file = file; }
}

const ownership = new AsyncLocalStorage<Map<string, { active: boolean }>>();
export const withoutFileLockOwnership = <T>(run: () => T): T => ownership.exit(run);
export const taskLock = (file: string): string => path.join(path.dirname(path.resolve(file)), 'prompt-delivery.lock');

/** Short, process-shared critical section. An admission lease can be recovered when its recorded timestamp expires. */
export async function withFileLock<T>(file: string, action: () => Promise<T>, timeoutMs = 60_000, stateWrite = false, recovery?: LockRecovery): Promise<T> {
  file = path.resolve(file);
  if (stateWrite) checkResponseBudget();
  if (ownership.getStore()?.get(file)?.active) return action();
  const deadline = Date.now() + Math.min(timeoutMs, commandStageRemaining());
  let release: (() => void) | undefined;
  while (!(release = tryFileLock(file, recovery))) {
    checkResponseBudget();
    if (Date.now() >= deadline || commandStageRemaining() <= 0) throw new FileLockTimeout(file);
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (stateWrite) checkResponseBudget();
  }
  const lease = { active: true };
  const owned = new Map(ownership.getStore()); owned.set(file, lease);
  try {
    // After acquiring a state writer lock, commit independently of the caller's response deadline.
    if (stateWrite) return await withoutResponseBudget(() => ownership.run(owned, action));
    checkResponseBudget();
    return await ownership.run(owned, action);
  } finally { lease.active = false; release(); }
}

export const withStateWriteLock = <T>(file: string, action: () => Promise<T>): Promise<T> =>
  withFileLock(file, action, 60_000, true);

/** Synchronous state migration uses the same per-task lock as asynchronous writers. */
export function withFileLockSync<T>(file: string, action: () => T, timeoutMs = 2000): T {
  file = path.resolve(file);
  if (ownership.getStore()?.get(file)?.active) return action();
  const deadline = Date.now() + timeoutMs;
  let release: (() => void) | undefined;
  while (!(release = tryFileLock(file))) {
    checkResponseBudget();
    if (Date.now() >= deadline) throw new FileLockTimeout(file);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  const lease = { active: true }, owned = new Map(ownership.getStore()); owned.set(file, lease);
  try { checkResponseBudget(); return ownership.run(owned, action); } finally { lease.active = false; release(); }
}
