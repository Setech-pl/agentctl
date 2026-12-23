import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TaskRecord } from './taskstore.ts';
import { pathsOverlap } from './start-paths.ts';
import type { Context } from './context.ts';
import { readJournal } from './journal.ts';
import { listArchivedRecords, listTaskRecords, readRecordFile } from './taskstore.ts';

export interface TrashItem {
  target: string;
  original: string;
  identity: string;
  receipt?: string;
  legacyMarker?: string;
}

interface TrashReceipt { original: string; identity: string; url?: string; purged?: boolean }

const uid = process.getuid?.() ?? 0;
const receiptDir = (ctx: Context) => path.join(ctx.config.stateDir, 'trash-receipts');

function identity(file: string): string | undefined {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (stat.isSymbolicLink() || stat.uid !== BigInt(uid)) return undefined;
    return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
  } catch { return undefined; }
}

function trashRoots(original: string): string[] {
  const home = os.homedir();
  let mount = path.dirname(original);
  while (!fs.existsSync(mount) && mount !== path.dirname(mount)) mount = path.dirname(mount);
  while (mount !== path.dirname(mount) && fs.statSync(mount).dev === fs.statSync(path.dirname(mount)).dev) mount = path.dirname(mount);
  if (process.platform === 'darwin') return [path.join(home, '.Trash'), path.join(mount, '.Trashes', String(uid))];
  return [
    path.join(process.env.XDG_DATA_HOME ?? path.join(home, '.local', 'share'), 'Trash', 'files'),
    path.join(mount, '.Trash', String(uid), 'files'),
    path.join(mount, `.Trash-${uid}`, 'files'),
  ];
}

function safeRoot(root: string): boolean {
  try {
    const stat = fs.lstatSync(root);
    return stat.isDirectory() && stat.uid === uid && fs.realpathSync(root) === root;
  } catch { return false; }
}

const localRecords = (ctx: Context) => [...listTaskRecords(ctx.config), ...listArchivedRecords(ctx.config)].filter(record => !record.host);

export function trashOwners(ctx: Context, original: string, records = localRecords(ctx)): TaskRecord[] {
  return records.filter(record => [
    path.join(ctx.config.cache, record.window),
    ...(record.report ? [path.dirname(path.resolve(record.report))] : []),
    ...record.repos.filter(repo => repo.worktree !== repo.path).map(repo => repo.worktree),
  ].some(root => pathsOverlap(path.resolve(root), original)));
}

function legacyMarker(target: string, original: string, owners: TaskRecord[]): string | undefined {
  try {
    const dir = fs.lstatSync(target);
    if (!dir.isDirectory() || !owners.length) return undefined;
    let originalParent = path.dirname(original);
    while (!fs.existsSync(originalParent) && path.dirname(originalParent) !== originalParent) originalParent = path.dirname(originalParent);
    if (fs.statSync(originalParent).dev !== dir.dev) return undefined;
    const file = (name: string) => {
      const candidate = path.join(target, name);
      const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      return stat?.isFile() && stat.uid === uid && stat.size <= 1024 ** 2 ? candidate : undefined;
    };
    for (const name of ['TASK.md', '.agentctl']) {
      const marker = file(name);
      const record = marker && readRecordFile(marker);
      if (record && owners.some(owner => owner.task === record.task && owner.window === record.window)) return name;
    }
    const worktrees = owners.flatMap(record => record.repos.filter(repo => !record.reviewMode && repo.worktree !== repo.path));
    const modules = fs.lstatSync(path.join(target, 'node_modules'), { throwIfNoEntry: false });
    if (modules?.isDirectory() && modules.uid === uid &&
        worktrees.some(repo => path.resolve(repo.worktree) === original && path.basename(repo.worktree) === path.basename(target))) {
      return 'node_modules under a recorded task worktree';
    }
    const git = file('.git');
    if (git) {
      const gitdir = /^gitdir: (.+)$/m.exec(fs.readFileSync(git, 'utf8'))?.[1];
      if (gitdir && worktrees.some(repo => {
        if (path.resolve(repo.worktree) !== original) return false;
        const expected = path.join(path.resolve(repo.path), '.git', 'worktrees');
        const registration = path.resolve(original, gitdir.trim());
        if (path.dirname(registration) !== expected) return false;
        try { return fs.readFileSync(path.join(registration, 'gitdir'), 'utf8').trim() === path.join(original, '.git'); }
        catch { return false; }
      })) return '.git worktree registration';
    }
  } catch { /* unverifiable marker */ }
}

function safeItem(target: string, original: string, expected: string): boolean {
  const root = path.dirname(target);
  return trashRoots(original).includes(root) && safeRoot(root) && identity(target) === expected;
}

function findMoved(original: string, expected: string): string | undefined {
  for (const root of new Set(trashRoots(original))) {
    if (!safeRoot(root)) continue;
    let names: string[];
    // TRASHMAC0334: without Full Disk Access macOS refuses to list ~/.Trash (EPERM); that root is then just not searched.
    try { names = fs.readdirSync(root); } catch { continue; }
    const target = names.map(name => path.join(root, name)).find(file => identity(file) === expected);
    if (target) return target;
  }
}

async function gioTrash(ctx: Context, original: string, owned: string): Promise<string> {
  const result = await ctx.runner.exec('gio', ['trash', '--', original], { timeoutMs: 30_000 });
  if (result.code !== 0) throw new Error(`Trash unavailable: ${result.stderr.trim() || `exit ${result.code}`}`);
  const target = findMoved(original, owned);
  if (!target || !safeItem(target, original, owned)) throw new Error('Cannot verify the resulting Trash path; left in Trash');
  return target;
}

/** A name Finder would accept in ~/.Trash that never replaces an item already there. */
function uniqueTrashName(original: string): string {
  const stamp = new Date().toISOString().replace(/[:T]/g, '.').replace(/\..{4}Z$/, '');
  return `${path.basename(original)} ${stamp} ${randomUUID().slice(0, 8)}`;
}

const JXA_TRASH = 'ObjC.import("Foundation"); function run(argv) { const url = $.NSURL.fileURLWithPath(argv[0]); const moved = Ref(), error = Ref(); if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, moved, error)) throw Error(ObjC.unwrap(error[0].localizedDescription)); return ObjC.unwrap(moved[0].absoluteString); }';

/**
 * TRASHMAC0334: the residue of a failed start on macOS (FORT-INT-3, 0.27.18) was moved only through `osascript -l JavaScript` and
 * NSFileManager. Run by the watch from a detached tmux server, that process ended without a word ("Trash unavailable: exit 1") and the
 * task could not start again. An item on the home volume is now renamed into ~/.Trash under a unique name (what Finder does, no child
 * process, no GUI session); only an item on another volume, or a refused rename, falls back to `trash` (macOS 14+) and then NSFileManager.
 */
async function darwinTrash(ctx: Context, original: string, owned: string): Promise<string> {
  const failures: string[] = [];
  const home = path.join(os.homedir(), '.Trash');
  try {
    if (!fs.existsSync(home)) fs.mkdirSync(home, { mode: 0o700 });
    if (!safeRoot(home)) throw new Error(`${home} is not a directory of this user`);
    if (fs.statSync(home).dev !== fs.lstatSync(original).dev) throw new Error('another volume');
    const target = path.join(home, uniqueTrashName(original));
    if (fs.existsSync(target)) throw new Error(`${target} exists`);
    await ctx.runner.rename(original, target);
    if (!safeItem(target, original, owned)) throw new Error('Cannot verify the resulting Trash path; left in Trash');
    return target;
  } catch (error) {
    if (/left in Trash/.test((error as Error).message)) throw error;
    failures.push(`~/.Trash: ${(error as Error).message}`);
  }
  const trash = await ctx.runner.exec('trash', ['--', original], { timeoutMs: 30_000 });
  if (trash.code === 0) {
    const target = findMoved(original, owned);
    if (!target || !safeItem(target, original, owned)) throw new Error('Cannot verify the resulting Trash path; left in Trash');
    return target;
  }
  failures.push(`trash: ${trash.stderr.trim() || `exit ${trash.code}`}`);
  const result = await ctx.runner.exec('osascript', ['-l', 'JavaScript', '-e', JXA_TRASH, original], { timeoutMs: 30_000 });
  if (result.code !== 0) {
    failures.push(`osascript: ${result.stderr.trim() || `exit ${result.code}`}`);
    throw new Error(`Trash unavailable: ${failures.join('; ')}`);
  }
  const target = result.stdout.trim() ? fileURLToPath(result.stdout.trim()) : findMoved(original, owned);
  if (!target || !safeItem(target, original, owned)) throw new Error('Cannot verify the resulting Trash path; left in Trash');
  return target;
}

export async function moveToTrash(ctx: Context, original: string): Promise<TrashItem> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('Trash unsupported on this platform');
  const { runner } = ctx;
  const owned = identity(original);
  if (!owned) throw new Error('Cannot record the identity of the Trash item');
  const receipt = path.join(receiptDir(ctx), `${randomUUID()}.json`);
  await runner.mkdir(receiptDir(ctx));
  await runner.writeFile(receipt, JSON.stringify({ original, identity: owned }));
  if (identity(original) !== owned) throw new Error('Trash source changed');
  const target = process.platform === 'darwin' ? await darwinTrash(ctx, original, owned) : await gioTrash(ctx, original, owned);
  await runner.writeFile(receipt, JSON.stringify({ original, identity: owned, url: pathToFileURL(target).href }));
  return { target, original, identity: owned, receipt };
}

export async function purgeTrashItem(ctx: Context, item: TrashItem): Promise<void> {
  if (ctx.runner.dryRun) return;
  if (!safeItem(item.target, item.original, item.identity)) throw new Error('Trash item changed since preview; kept');
  if (!item.receipt && (!item.legacyMarker || !planTrashPurge(ctx).some(candidate => candidate.target === item.target && candidate.original === item.original && candidate.identity === item.identity && candidate.legacyMarker === item.legacyMarker))) throw new Error('Legacy Trash item has no current agentctl ownership marker; kept');
  const root = path.dirname(item.target);
  const info = path.join(path.dirname(root), 'info');
  const sidecar = path.join(info, `${path.basename(item.target)}.trashinfo`);
  const metadata = process.platform === 'linux' && item.receipt && path.basename(root) === 'files' && safeRoot(info)
    ? identity(sidecar) : undefined;
  await ctx.runner.remove(item.target);
  if (metadata && safeRoot(info) && identity(sidecar) === metadata) fs.unlinkSync(sidecar);
  if (item.receipt) await ctx.runner.writeFile(item.receipt, JSON.stringify({
    original: item.original, identity: item.identity, url: pathToFileURL(item.target).href, purged: true,
  }));
}

/** Receipts take precedence. Legacy names additionally need an agentctl ownership marker. */
export function planTrashPurge(ctx: Context, known?: TaskRecord[]): TrashItem[] {
  const result = new Map<string, TrashItem>();
  const recorded = new Set<string>();
  const dir = receiptDir(ctx);
  const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  for (const name of names) {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
    try {
      const receipt = path.join(dir, name);
      if (!fs.lstatSync(receipt).isFile()) continue;
      const data = JSON.parse(fs.readFileSync(receipt, 'utf8')) as TrashReceipt;
      if (!path.isAbsolute(data.original) || typeof data.identity !== 'string') continue;
      recorded.add(data.original);
      if (data.purged) continue;
      const target = data.url ? fileURLToPath(data.url) : findMoved(data.original, data.identity);
      if (target && safeItem(target, data.original, data.identity)) {
        result.set(target, { target, original: data.original, identity: data.identity, receipt });
      }
    } catch { /* unreadable, replaced or disconnected */ }
  }
  const originals = new Map<string, Set<string>>();
  const add = (original: string) => {
    if (!path.isAbsolute(original) || recorded.has(original) || fs.existsSync(original)) return;
    for (const root of trashRoots(original)) {
      const target = path.join(root, path.basename(original));
      const matches = originals.get(target) ?? new Set<string>();
      matches.add(original);
      originals.set(target, matches);
    }
  };
  const records = known ?? localRecords(ctx);
  for (const record of records) {
    if (record.host || record.pin || !record.closed && !record.cancelled) continue;
    add(path.join(ctx.config.cache, record.window));
    for (const repo of record.repos) if (!record.reviewMode && repo.worktree !== repo.path) add(repo.worktree);
  }
  for (const event of readJournal(ctx.config)) if (event.kind === 'close-cleanup' && /moved to Trash/.test(event.text)) {
    for (const { path: original } of event.cleanup?.moved ?? []) add(original);
  }
  for (const [target, matches] of originals) {
    if (matches.size !== 1 || result.has(target)) continue;
    const original = [...matches][0]!;
    const owned = identity(target);
    if (!owned || !safeItem(target, original, owned)) continue;
    const owners = trashOwners(ctx, original, records);
    if (owners.some(record => record.pin || !record.closed && !record.cancelled)) continue;
    const marker = legacyMarker(target, original, owners);
    if (marker) result.set(target, { target, original, identity: owned, legacyMarker: marker });
  }
  return [...result.values()].sort((a, b) => a.target.localeCompare(b.target));
}
