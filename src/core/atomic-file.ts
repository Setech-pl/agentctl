import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ResponseBudgetError } from './response-budget.ts';
import { fileVersion } from './file-version.ts';
import { pollCacheGet, pollCacheSet } from './poll-cache.ts';

export interface StateWriteFailure { file: string; reason: string; at: string }
const failures = new Map<string, StateWriteFailure>();
const marker = (file: string) => `${file}.write-error.json`;
const reserve = (file: string) => path.join(path.dirname(file), '.state-write-reserve');

/** The destination is never opened for writing: a failed/crashed write leaves the old inode intact. */
function replace(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    let mode = 0o600;
    try { mode = fs.statSync(file).mode & 0o777; } catch { /* first write */ }
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch { /* renamed or process died before cleanup */ }
  }
}

/** `replace` on the libuv threadpool: fsync (a journal and device flush on Linux) must not stall the event loop of the watch. */
async function replaceAsync(file: string, content: string | Buffer): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  let handle: fs.promises.FileHandle | undefined;
  try {
    let mode = 0o600;
    try { mode = (await fs.promises.stat(file)).mode & 0o777; } catch { /* first write */ }
    handle = await fs.promises.open(tmp, 'wx', mode);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close(); handle = undefined;
    await fs.promises.rename(tmp, file);
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await fs.promises.unlink(tmp).catch(() => undefined);
  }
}

/**
 * STATUSSCALE0341 (release gate 0.27.20: status collection 17.9 s, 14.3 s of it in 218 readdirSync calls at load1 41): the marker and the
 * interrupted temporaries of a TASK.md are entries of its task folder, so a listing of that folder stays true while the folder's version
 * (fileVersion: inode, size, mtime, ctime) is unchanged. A status sweep then costs one stat per task instead of a marker read and a
 * directory listing. The listing is kept in the poll cache, which the watch's status child persists between ticks.
 */
function taskFolderEntries(file: string): { marker: boolean; temps: string[] } | undefined {
  const dir = path.dirname(file), prefix = `.${path.basename(file)}.`;
  try {
    const version = fileVersion(fs.statSync(dir, { bigint: true }));
    const key = `state-folder:${dir}`;
    const hit = pollCacheGet<{ marker: boolean; temps: string[] }>(key, version);
    if (hit) return hit;
    const names = fs.readdirSync(dir);
    const entries = { marker: names.includes(path.basename(marker(file))), temps: names.filter(n => n.startsWith(prefix) && n.endsWith('.tmp')) };
    pollCacheSet(key, version, entries);
    return entries;
  } catch { return undefined; }
}

export function stateWriteFailure(file: string): StateWriteFailure | undefined {
  const key = path.resolve(file);
  const folder = path.basename(file) === 'TASK.md' ? taskFolderEntries(file) : undefined;
  if (!folder || folder.marker) try {
    const value = JSON.parse(fs.readFileSync(marker(file), 'utf8')) as StateWriteFailure;
    if (value.file === key && typeof value.reason === 'string') return value;
  } catch { /* memory remains available even if the disk cannot hold an error marker */ }
  const known = failures.get(key);
  if (known) return known;
  if (path.basename(file) === 'TASK.md') {
    try {
      const prefix = `.${path.basename(file)}.`;
      for (const name of folder?.temps ?? fs.readdirSync(path.dirname(file)).filter(n => n.startsWith(prefix) && n.endsWith('.tmp'))) {
        const pid = Number(name.slice(prefix.length).split('.')[0]);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        try { process.kill(pid, 0); continue; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
        noteStateWriteFailure(file, new Error(`interrupted atomic write from dead PID ${pid}; old TASK.md preserved`));
        fs.unlinkSync(path.join(path.dirname(file), name));
        return failures.get(key);
      }
    } catch { /* unreadable directory: callers still see the last complete snapshot */ }
  }
  return undefined;
}

/** A recovery sweep does not need the synchronous interrupted-temp scan used by individual task reads. */
export async function readStateWriteFailure(file: string): Promise<StateWriteFailure | undefined> {
  const key = path.resolve(file);
  try {
    const value = JSON.parse(await fs.promises.readFile(marker(file), 'utf8')) as StateWriteFailure;
    if (value.file === key && typeof value.reason === 'string') return value;
  } catch { /* the in-process failure remains available */ }
  return failures.get(key);
}

export function noteStateWriteFailure(file: string, error: unknown): void {
  if (error instanceof ResponseBudgetError) return;
  const reason = `${(error as NodeJS.ErrnoException)?.code ?? 'write error'}: ${error instanceof Error ? error.message : String(error)}`;
  const task = path.join(path.dirname(file), 'TASK.md');
  const affected = [file, ...(path.resolve(file) !== path.resolve(task) && fs.existsSync(task) ? [task] : [])];
  for (const target of affected) {
    const failure = { file: path.resolve(target), reason, at: new Date().toISOString() };
    failures.set(failure.file, failure);
    // Release preallocated emergency space to persist attention without changing the old task snapshot.
    try { fs.unlinkSync(reserve(target)); } catch { /* no reserve yet */ }
    try { replace(marker(target), JSON.stringify(failure)); } catch { /* caller still receives the original error */ }
  }
}

export function atomicWriteFile(file: string, content: string | Buffer): void {
  try { replace(file, content); }
  catch (error) { noteStateWriteFailure(file, error); throw error; }
  failures.delete(path.resolve(file));
  try { if (JSON.parse(fs.readFileSync(marker(file), 'utf8')).file === path.resolve(file)) fs.unlinkSync(marker(file)); } catch { /* no failure */ }
  if (path.basename(file) === 'TASK.md' && !fs.existsSync(reserve(file))) {
    try { replace(reserve(file), Buffer.alloc(8192)); } catch { /* a successful state update is not undone by optional emergency space */ }
  }
}

async function noteStateWriteFailureAsync(file: string, error: unknown): Promise<void> {
  if (error instanceof ResponseBudgetError) return;
  const reason = `${(error as NodeJS.ErrnoException)?.code ?? 'write error'}: ${error instanceof Error ? error.message : String(error)}`;
  const task = path.join(path.dirname(file), 'TASK.md');
  const affected = [file];
  if (path.resolve(task) !== path.resolve(file) && await fs.promises.access(task).then(() => true, () => false)) affected.push(task);
  for (const target of affected) {
    const failure = { file: path.resolve(target), reason, at: new Date().toISOString() };
    failures.set(failure.file, failure);
    await fs.promises.unlink(reserve(target)).catch(() => undefined);
    await replaceAsync(marker(target), JSON.stringify(failure)).catch(() => undefined);
  }
}

/** atomicWriteFile without blocking the event loop: the same temporary file, fsync, rename and failure markers. */
export async function atomicWriteFileAsync(file: string, content: string | Buffer): Promise<void> {
  try { await replaceAsync(file, content); }
  catch (error) { await noteStateWriteFailureAsync(file, error); throw error; }
  failures.delete(path.resolve(file));
  try { if (JSON.parse(await fs.promises.readFile(marker(file), 'utf8')).file === path.resolve(file)) await fs.promises.unlink(marker(file)); } catch { /* no failure */ }
  if (path.basename(file) === 'TASK.md') {
    try { await fs.promises.access(reserve(file)); return; } catch { /* rebuild the reserve */ }
    try { await replaceAsync(reserve(file), Buffer.alloc(8192)); } catch { /* a successful state update is not undone by optional emergency space */ }
  }
}

/** For callers holding their journal/state lock. */
export function atomicAppendFile(file: string, content: string): void {
  let old = '';
  try { old = fs.readFileSync(file, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  atomicWriteFile(file, old + content);
}

/** atomicAppendFile without blocking the event loop (watch log lines are appended many times per tick). */
export async function atomicAppendFileAsync(file: string, content: string): Promise<void> {
  let old = '';
  try { old = await fs.promises.readFile(file, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await atomicWriteFileAsync(file, old + content);
}

/** One append syscall per complete record, shared by synchronous and asynchronous writers. */
const appendFlags = fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_WRONLY;
export function appendRecord(file: string, record: string): void {
  const data = Buffer.from(record);
  const fd = fs.openSync(file, appendFlags, 0o600);
  try {
    if (fs.writeSync(fd, data) !== data.length) throw new Error(`Incomplete append to ${file}`);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

export async function appendRecordAsync(file: string, record: string): Promise<void> {
  const data = Buffer.from(record);
  const handle = await fs.promises.open(file, appendFlags, 0o600);
  try {
    if ((await handle.write(data)).bytesWritten !== data.length) throw new Error(`Incomplete append to ${file}`);
    await handle.sync();
  } finally { await handle.close(); }
}

/** For append-only files (the JSONL journal, the watch log), with the writer lock held. Existing complete lines survive a failed append. */
export async function appendJournalFile(file: string, content: string): Promise<void> {
  const {O_APPEND, O_CREAT, O_NOFOLLOW, O_RDWR} = fs.constants;
  const handle = await fs.promises.open(file, O_APPEND | O_CREAT | O_NOFOLLOW | O_RDWR, 0o600);
  try {
    const {size} = await handle.stat();
    const tail = Buffer.alloc(1, 10);
    if (size) await handle.read(tail, 0, 1, size - 1);
    try {
      await handle.writeFile(`${tail[0] === 10 ? '' : '\n'}${content}`);
      await handle.sync();
    } catch (error) {
      await handle.truncate(size).catch(() => undefined);
      throw error;
    }
    failures.delete(path.resolve(file));
    try {
      if (JSON.parse(await fs.promises.readFile(marker(file), 'utf8')).file === path.resolve(file)) await fs.promises.unlink(marker(file));
    } catch { /* no failure marker */ }
  } finally { await handle.close(); }
}
