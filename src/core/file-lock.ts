import { checkResponseBudget, withoutResponseBudget } from './response-budget.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { commandStageRemaining } from './command-stage.ts';

interface LockOwner { pid: number; task: string; at: string; start: string }

/**
 * TICKBLOCK0322-LOCK: the identity of a running process: its start time (Linux /proc stat ticks since boot, elsewhere `ps -o lstart`)
 * and whether it is a zombie. A PID that answers `kill(pid, 0)` may be a recycled PID of another process or a killed, unreaped watch:
 * neither holds the lock. Undefined when the process is gone or its identity cannot be read. Probes are reused for one second.
 */
const identities = new Map<number, { at: number; identity: { start: string; zombie: boolean } | undefined }>();
export function processIdentity(pid: number): { start: string; zombie: boolean } | undefined {
  const known = identities.get(pid);
  const now = Date.now();
  if (known && now >= known.at && now - known.at < 1000) return known.identity;
  let identity: { start: string; zombie: boolean } | undefined;
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[19]) identity = { start: fields[19], zombie: fields[0] === 'Z' };
    } else if (process.platform !== 'win32') {
      const line = execFileSync('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const match = /^(\S+)\s+(.+)$/.exec(line);
      if (match) identity = { start: match[2]!.replace(/\s+/g, ' '), zombie: match[1]!.startsWith('Z') };
    }
  } catch { /* gone, or not readable here */ }
  if (identities.size > 256) identities.clear();
  identities.set(pid, { at: now, identity });
  return identity;
}
let ownStart: string | undefined;
const selfStart = (): string | undefined => ownStart ??= processIdentity(process.pid)?.start;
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
    return { pid: Number(owner.pid), ...(typeof owner.task === 'string' ? { task: owner.task } : {}), ...(typeof at === 'string' ? { at } : {}) };
  } catch { return {}; }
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
      if (!dead && recovery && pid !== process.pid) {
        const identity = processIdentity(pid);
        dead = Boolean(identity && (identity.zombie || owner.start && identity.start !== owner.start));
      }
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
        fs.writeFileSync(fd, String(process.pid));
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
