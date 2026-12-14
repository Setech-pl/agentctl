import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { atomicWriteFile } from './atomic-file.ts';
import { assertWorktreeVolumes, volumeMounted, WorktreeVolumeError } from './worktree-volume.ts';
import { cachedRequest } from './response-budget.ts';
import { matchesProviderCommand } from './providers/registry.ts';
import path from 'node:path';
import type { Runner } from './runner.ts';
import type { ResolvedRepo } from './spec.ts';
import { withFileLock } from './file-lock.ts';
import { AgentctlError } from './util.ts';
import type { Context } from './context.ts';
import { readTaskRecordById } from './taskstore.ts';

/** Local metadata only: never fetch or guess a default from an arbitrary feature checkout. */
export async function missingBaseFailure(runner: Runner, repo: ResolvedRepo): Promise<AgentctlError> {
  const remote = await runner.exec('git', ['-C', repo.path, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { readOnly: true });
  let branch = remote.code === 0 && remote.stdout.trim().startsWith('origin/') ? remote.stdout.trim().slice(7) : '';
  if (!branch) {
    const head = await runner.exec('git', ['-C', repo.path, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { readOnly: true });
    if (head.code === 0 && ['main', 'master'].includes(head.stdout.trim())) branch = head.stdout.trim();
  }
  return new AgentctlError(`base ${repo.base ?? 'HEAD'} not found – default branch ${branch ? `is ${branch}` : 'is unknown (no local default metadata)'} in ${repo.path}`,
    'Correct repos[].base to an existing ref and retry; no branch is substituted automatically. / Popraw repos[].base na istniejącą referencję i ponów; gałąź nie jest podmieniana automatycznie.');
}

/** Repository identity is the common git directory, including callers in linked worktrees. */
async function commonDir(runner: Runner, repo: ResolvedRepo): Promise<string> {
  const r = await runner.exec('git', ['-C', repo.path, 'rev-parse', '--git-common-dir'], { readOnly: true });
  if (r.code !== 0) throw gitFailure(`cannot locate git directory of ${repo.path}`, r.stderr);
  const dir = path.resolve(repo.path, r.stdout.trim() || '.git');
  try { return fs.realpathSync(dir); } catch { return dir; }
}

const startLock = (dir: string) => path.join(dir, 'agentctl-start.lock');
const checkoutReceipt = (dir: string, worktree: string) => path.join(dir, `agentctl-checkout-${createHash('sha256').update(worktree).digest('hex')}.json`);
const statEntry = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });
/** RESIDUE0329: who created a checkout directory (task and directory identity), written by addWorktree next to Git's metadata. */
const ownerMarker = (dir: string, worktree: string) => path.join(dir, `agentctl-owner-${createHash('sha256').update(worktree).digest('hex')}.json`);

function writeOwnerMarker(dir: string, worktree: string, task: string): void {
  const stat = statEntry(worktree);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return;
  atomicWriteFile(ownerMarker(dir, worktree), JSON.stringify({ worktree, task, dev: stat.dev, ino: stat.ino, at: new Date().toISOString() }));
}

/** The checkout is provably this task's own: its marker names the task and the very same directory (device and inode). */
function ownedBy(dir: string, worktree: string, task: string): boolean {
  try {
    const marker = JSON.parse(fs.readFileSync(ownerMarker(dir, worktree), 'utf8'));
    const stat = statEntry(worktree);
    return marker.worktree === worktree && typeof marker.task === 'string' && marker.task.toUpperCase() === task.toUpperCase()
      && !!stat?.isDirectory() && !stat.isSymbolicLink() && marker.dev === stat.dev && marker.ino === stat.ino;
  } catch {
    return false;
  }
}

/** The exact commands that clear a failed start's residue by hand (after saving any work in it). */
export function residueFixCommand(repo: Pick<ResolvedRepo, 'path' | 'worktree'>, task?: string, gio = commandOnPath('gio')): string {
  const worktree = path.resolve(repo.worktree);
  // GIOTRASH0331: without gio (a minimal Linux or WSL install) the freedesktop Trash folder is used directly.
  const trash = process.platform === 'darwin' ? `mv ${JSON.stringify(worktree)} ~/.Trash/`
    : gio ? `gio trash ${JSON.stringify(worktree)}`
    : `mkdir -p ~/.local/share/Trash/files && mv ${JSON.stringify(worktree)} ~/.local/share/Trash/files/${JSON.stringify(`${path.basename(worktree)}-agentctl`)}`;
  return `${trash} && git -C ${JSON.stringify(repo.path)} worktree prune${task ? ` && agentctl queue retry ${task}` : ''}`;
}

function commandOnPath(name: string): boolean {
  return (process.env.PATH ?? '').split(path.delimiter).some(dir => {
    try { fs.accessSync(path.join(dir || '.', name), fs.constants.X_OK); return true; } catch { return false; }
  });
}

/**
 * NOAGENTRESIDUE0331: a --no-agent start that finished (setup and links done) hands its checkout to a person. Its owner marker says so,
 * and the residue cleanup of a later start with the same task ID never takes that checkout (with the person's edits) to the Trash.
 */
export async function markHandedOver(runner: Runner, repo: ResolvedRepo): Promise<void> {
  if (runner.dryRun) return;
  const dir = await commonDir(runner, repo);
  const file = ownerMarker(dir, path.resolve(repo.worktree));
  try {
    const marker = JSON.parse(fs.readFileSync(file, 'utf8'));
    atomicWriteFile(file, JSON.stringify({ ...marker, handedOver: new Date().toISOString() }));
  } catch { /* no marker: nothing would treat it as residue */ }
}

async function previewOwned(runner: Runner, repo: ResolvedRepo, task: string): Promise<boolean> {
  const dir = await commonDir(runner, repo), worktree = path.resolve(repo.worktree);
  return ownedBy(dir, worktree, task) && !handedOver(dir, worktree);
}

function handedOver(dir: string, worktree: string): boolean {
  try { return Boolean(JSON.parse(fs.readFileSync(ownerMarker(dir, worktree), 'utf8')).handedOver); } catch { return false; }
}

/**
 * RESIDUE0329: a checkout left by a failed setup of the SAME task (ownership marker, same directory, no agent ever got the prompt and no
 * agent/git process runs in it) goes to the Trash with its Git registration set aside, so the start can run again under the same ID.
 * Returns false (and changes nothing) for anything it cannot prove.
 */
export async function trashOwnedResidue(ctx: Context, repo: ResolvedRepo, task: string): Promise<boolean> {
  const worktree = path.resolve(repo.worktree);
  if (!statEntry(worktree) || ctx.runner.dryRun) return false;
  const dir = await commonDir(ctx.runner, repo);
  if (!ownedBy(dir, worktree, task) || handedOver(dir, worktree)) return false;
  const record = readTaskRecordById(ctx.config, task);
  if (record?.deliveryStartedAt || record?.promptSentAt) return false;
  await assertCheckoutIdle(ctx.runner, [worktree]);
  const { moveToTrash } = await import('./trash.ts');
  return withFileLock(startLock(dir), async () => {
    if (!ownedBy(dir, worktree, task) || handedOver(dir, worktree)) return false;
    let moved: Awaited<ReturnType<typeof moveToTrash>>;
    try { moved = await moveToTrash(ctx, worktree); }
    catch (error) {
      // GIOTRASH0331: the residue stays untouched; the owner gets the exact command that works on this machine.
      const missing = /ENOENT|not found|exit 127/i.test((error as Error).message);
      throw new AgentctlError(`${task}: the residue of its own failed start ${worktree} could not be moved to the Trash (${(error as Error).message}); nothing was changed`,
        `Clear it by hand after saving any work in it: ${residueFixCommand(repo, task, missing ? false : undefined)}`);
    }
    const saved = path.join(dir, 'agentctl-interrupted-worktrees');
    for (const registration of registrations(dir, worktree)) {
      if (!statEntry(saved)) fs.mkdirSync(saved, { mode: 0o700 });
      fs.renameSync(registration, path.join(saved, `${path.basename(registration)}-${randomUUID()}`));
    }
    fs.rmSync(ownerMarker(dir, worktree), { force: true });
    ctx.info(`${task}: residue of its own failed start ${worktree} moved to the Trash (${moved.target}); starting again`);
    return true;
  });
}

function registrations(dir: string, worktree: string): string[] {
  const root = path.join(dir, 'worktrees');
  if (!statEntry(root)?.isDirectory()) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(item => item.isDirectory()).flatMap(item => {
    const registration = path.join(root, item.name), link = path.join(registration, 'gitdir');
    try {
      if (statEntry(link)?.isFile() && path.resolve(registration, fs.readFileSync(link, 'utf8').trimEnd()) === path.join(worktree, '.git')) return [registration];
    } catch { /* unrelated or incomplete Git metadata */ }
    return [];
  });
}

/**
 * LOCALE0278-WORKTREE: `git worktree add` writes `_("initializing")` into the registration's `locked` file, so the text follows the
 * user's locale (Git's pl.po: "inicjowanie"). agentctl runs Git with English messages (runner.ts gitEnv); the translations cover
 * locks written by 0.27.6 and earlier, or by a Git that ignores LANGUAGE.
 */
const INITIALIZING_LOCKS = new Set(['initializing', 'inicjowanie']);
const initializingLock = (file: string): boolean => INITIALIZING_LOCKS.has(fs.readFileSync(file, 'utf8').trim());

/** Restore absent index entries without overwriting existing files, resetting HEAD or replacing a staged index. */
async function completeCheckout(runner: Runner, worktree: string, registration: string): Promise<void> {
  const marker = path.join(worktree, '.git');
  const gitdir = statEntry(worktree)?.isDirectory() && statEntry(marker)?.isFile()
    ? /^gitdir: (.+)$/.exec(fs.readFileSync(marker, 'utf8').trimEnd())?.[1] : undefined;
  if (!gitdir || fs.realpathSync(path.resolve(worktree, gitdir)) !== registration) {
    throw new AgentctlError(`cannot verify interrupted checkout registration for ${worktree}`);
  }
  const index = path.join(registration, 'index');
  const existing = statEntry(index);
  if (existing && !existing.isFile()) throw new AgentctlError(`unexpected index for ${worktree}; inspect it before retrying`);
  const temporary = existing ? undefined : path.join(registration, `agentctl-recovery-index-${randomUUID()}`);
  const opts = { timeoutMs: 600_000, ...(temporary ? { env: { ...process.env, GIT_INDEX_FILE: temporary } } : {}) };
  try {
    if (temporary) {
      const read = await runner.exec('git', ['-C', worktree, 'read-tree', 'HEAD'], opts);
      if (read.code !== 0) throw gitFailure(`cannot read interrupted checkout HEAD for ${worktree}`, read.stderr);
    }
    const missing = await runner.exec('git', ['-C', worktree, 'ls-files', '--deleted', '-z'], { ...opts, readOnly: true });
    if (missing.code !== 0) throw gitFailure(`cannot list missing checkout files for ${worktree}`, missing.stderr);
    if (missing.stdout) {
      const checkout = await runner.exec('git', ['-C', worktree, 'checkout-index', '--stdin', '-z'], { ...opts, input: missing.stdout });
      if (checkout.code !== 0) throw gitFailure(`cannot complete interrupted checkout ${worktree}`, checkout.stderr);
    }
    if (temporary) fs.linkSync(temporary, index);
  } finally {
    if (temporary && statEntry(temporary)) fs.unlinkSync(temporary);
  }
}

/** Only a newly created registration named by our receipt may lose Git's initializing locks. */
async function recoverCheckout(runner: Runner, dir: string, repo: ResolvedRepo, mounted: boolean): Promise<void> {
  const worktree = path.resolve(repo.worktree), receipt = checkoutReceipt(dir, worktree);
  if (!statEntry(receipt)?.isFile()) return;
  const evidence = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  if (evidence.worktree !== worktree || evidence.mount !== repo.worktreeMount) throw new AgentctlError(`invalid interrupted checkout receipt for ${worktree}`);
  const matches = registrations(dir, worktree);
  if (matches.length > 1) throw new AgentctlError(`multiple Git registrations for ${worktree}; inspect them before retrying`);
  const registration = matches[0];
  // STARTRESIDUE0328: killed after creating the directory but before Git registered it: an empty directory named by our receipt is ours.
  const entry = statEntry(worktree);
  if (!registration && mounted && entry?.isDirectory() && !entry.isSymbolicLink() && fs.readdirSync(worktree).length === 0) fs.rmdirSync(worktree);
  if (registration) {
    const locked = path.join(registration, 'locked'), indexLock = path.join(registration, 'index.lock');
    const initializing = statEntry(locked)?.isFile() && initializingLock(locked);
    const index = statEntry(indexLock);
    if (initializing && mounted && statEntry(worktree)) await assertCheckoutIdle(runner, [worktree]);
    if (index && (initializing || !mounted)) {
      if (!index.isFile()) throw new AgentctlError(`unexpected index.lock for ${worktree}; inspect it before retrying`);
      const open = await runner.exec(process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof', ['-t', '--', indexLock], { readOnly: true });
      if (open.code !== 1 || open.stdout.trim() || open.stderr.trim()) throw new AgentctlError(`cannot verify that index.lock is unused for ${worktree}`);
      if (statEntry(indexLock)?.ino === index.ino) fs.unlinkSync(indexLock);
    }
    if (initializing && initializingLock(locked)) {
      if (mounted && statEntry(worktree)) {
        await completeCheckout(runner, worktree, registration);
      }
      if (initializingLock(locked)) fs.unlinkSync(locked);
    }
    if (mounted && !statEntry(worktree) && !statEntry(locked) && !statEntry(indexLock)) {
      // Preserve the exact vanished registration for inspection. No repository-wide prune.
      const saved = path.join(dir, 'agentctl-interrupted-worktrees');
      if (!statEntry(saved)) fs.mkdirSync(saved, { mode: 0o700 });
      if (!statEntry(saved)?.isDirectory()) throw new AgentctlError(`unsafe interrupted-checkout directory: ${saved}`);
      assertWorktreeVolumes([repo]);
      if (statEntry(worktree)) throw new AgentctlError(`worktree reappeared during recovery: ${worktree}`);
      fs.renameSync(registration, path.join(saved, `${path.basename(registration)}-${randomUUID()}`));
    }
  }
  if (mounted) fs.unlinkSync(receipt);
}

export async function interruptedWorktreeVolume(runner: Runner, repos: ResolvedRepo[]): Promise<string | undefined> {
  for (const repo of repos) {
    if (repo.worktreeMount && statEntry(checkoutReceipt(await commonDir(runner, repo), path.resolve(repo.worktree)))?.isFile()) return repo.worktreeMount;
  }
  return undefined;
}

export async function recoverInterruptedWorktrees(runner: Runner, repos: ResolvedRepo[], opts: { missingOnly?: boolean } = {}): Promise<void> {
  for (const repo of repos) {
    if (!repo.worktreeMount) {
      // STARTRESIDUE0328: every new worktree has a receipt now; a start killed mid-checkout (a restarted watch) leaves it for the retry.
      if (opts.missingOnly || runner.dryRun) continue;
      const dir = await commonDir(runner, repo);
      if (!statEntry(checkoutReceipt(dir, path.resolve(repo.worktree)))?.isFile()) continue;
      await withFileLock(startLock(dir), () => recoverCheckout(runner, dir, repo, true));
      continue;
    }
    const dir = await commonDir(runner, repo);
    await withFileLock(startLock(dir), async () => {
      const mounted = volumeMounted(repo.worktreeMount!);
      if (opts.missingOnly && mounted) return;
      if (!opts.missingOnly && !mounted) assertWorktreeVolumes([repo]);
      await recoverCheckout(runner, dir, repo, mounted);
    });
  }
}

/** Never reuse an arbitrary directory after a failed start. A retry may reuse only a registered worktree. */
export async function checkRetryWorktrees(runner: Runner, repos: ResolvedRepo[], owner?: { ctx: Context; task: string; preview?: boolean }): Promise<void> {
  const reused: string[] = [];
  for (const repo of repos) {
    if (!fs.existsSync(repo.worktree)) continue;
    try {
      reused.push(...await checkRetryWorktree(runner, repo));
    } catch (error) {
      if (!(error instanceof AgentctlError) || !/^unsafe start residue/.test(error.message)) throw error;
      if (owner && (owner.preview ? await previewOwned(runner, repo, owner.task) : await trashOwnedResidue(owner.ctx, repo, owner.task))) continue;
      throw new AgentctlError(error.message, `${error.hint ?? ''} The directory is not provably this task's own failed start, so it is kept. After saving any work in it: ${residueFixCommand(repo, owner?.task)}`.trim());
    }
  }
  if (reused.length) await assertCheckoutIdle(runner, reused);
}

async function checkRetryWorktree(runner: Runner, repo: ResolvedRepo): Promise<string[]> {
  const reused: string[] = [];
  const opts = { readOnly: true, timeoutMs: 5000 } as const;
  {
    const r = await runner.exec('git', ['-C', repo.path, 'worktree', 'list', '--porcelain'], opts);
    const listed = r.code === 0 && r.stdout.split('\n').includes(`worktree ${path.resolve(repo.worktree)}`);
    const head = await runner.exec('git', ['-C', repo.worktree, 'rev-parse', '--show-toplevel'], opts);
    if (!listed || head.code !== 0 || path.resolve(head.stdout.trim()) !== path.resolve(repo.worktree)) {
      throw new AgentctlError(`unsafe start residue: ${repo.worktree}`, `Inspect this directory and its git worktree registration; preserve any work, then remove only this failed start's residue before queue retry.`);
    }
    const unsafe = (reason: string): never => { throw new AgentctlError(`unsafe start residue: ${repo.worktree}: ${reason}`, 'Checkout completeness is uncertain. Preserve this directory; inspect git status, HEAD/branch and index.lock, then repair the registered checkout or remove only this failed start residue and queue retry. No agent was started.'); };
    // MCP only re-registers the entry. The worker repeats this check, including tracked files, before reuse.
    const status = cachedRequest() ? { code: 0, stdout: '' } : await runner.exec('git', ['-C', repo.worktree, 'status', '--porcelain', '--untracked-files=no'], opts);
    if (status.code !== 0 || status.stdout.trim()) unsafe('git status failed or tracked checkout is incomplete/modified');
    const lock = await runner.exec('git', ['-C', repo.worktree, 'rev-parse', '--git-path', 'index.lock'], opts);
    if (lock.code !== 0 || !lock.stdout.trim()) unsafe('cannot locate index.lock');
    if (fs.existsSync(path.resolve(repo.worktree, lock.stdout.trim()))) unsafe('index.lock exists');
    const actual = await runner.exec('git', ['-C', repo.worktree, 'rev-parse', '--verify', 'HEAD'], opts);
    const expected = await runner.exec('git', ['-C', repo.path, 'rev-parse', '--verify', repo.branch ?? repo.base ?? 'HEAD'], opts);
    if (actual.code !== 0 || expected.code !== 0 || !actual.stdout.trim() || actual.stdout.trim() !== expected.stdout.trim()) unsafe('HEAD differs from expected branch/base');
    const branch = await runner.exec('git', ['-C', repo.worktree, 'symbolic-ref', '--quiet', '--short', 'HEAD'], opts);
    if (repo.branch ? branch.code !== 0 || branch.stdout.trim() !== repo.branch : branch.code === 0) unsafe('branch/detached state differs from spec');
    reused.push(path.resolve(repo.worktree));
  }
  return reused;
}

async function assertCheckoutIdle(runner: Runner, reused: string[]): Promise<void> {
  const opts = { readOnly: true, timeoutMs: 5000 } as const;
  const unsafe = (worktree: string, reason: string): never => { throw new AgentctlError(`unsafe start residue: ${worktree}: ${reason}`, 'Preserve the checkout and retry after the relevant agent/git processes have exited.'); };
  const processes = await runner.exec('ps', ['-axo', 'pid=,args='], opts);
  if (processes.code !== 0) unsafe(reused[0]!, 'cannot inspect task processes');
  const pids = new Set<string>();
  for (const line of processes.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match || !(/(?:^|[\s/])git(?:\s|$)/.test(match[2]!) || matchesProviderCommand(match[2]!, 'args'))) continue;
    const checkout = reused.find(dir => match[2]!.includes(dir));
    if (checkout) unsafe(checkout, 'task/git process still running');
    pids.add(match[1]!);
  }
  if (!pids.size) return;
  const probe = await runner.exec(process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof', ['-a', '-p', [...pids].join(','), '-d', 'cwd', '-Fn'], opts);
  let pid = '';
  for (const line of probe.stdout.split('\n')) {
    if (line.startsWith('p')) pid = line.slice(1);
    if (!line.startsWith('n') || !pids.delete(pid)) continue;
    const cwd = path.resolve(line.slice(1));
    const checkout = reused.find(dir => cwd === dir || cwd.startsWith(`${dir}${path.sep}`));
    if (checkout) unsafe(checkout, 'task/git process still running in checkout');
  }
  if (pids.size) {
    const alive = await runner.exec('ps', ['-p', [...pids].join(','), '-o', 'pid='], opts);
    const missing = alive.stdout.trim();
    if (missing || alive.stderr || alive.code > 1) unsafe(reused[0]!, `cannot verify cwd of agent/git process ${missing || [...pids].join(',')}`);
  }
}

/** Serialize checkout per repository, across CLI/new and queue processes. Recover only a dead PID. */
export async function addWorktree(runner: Runner, repo: ResolvedRepo, timeoutS = 600, task?: string): Promise<void> {
  // WORKTREEMARK0330: the owner marker goes into the common directory the start lock already resolved; asking git again after a failed
  // `worktree add` could time out too and replace the real error with "cannot locate git directory".
  const run = async (dir?: string): Promise<void> => {
    const existed = fs.existsSync(repo.worktree);
    const mark = () => { if (task && !existed && dir) writeOwnerMarker(dir, path.resolve(repo.worktree), task); };
    const args = ['-C', repo.path, 'worktree', 'add'];
    let createdBranch = false;
    let baseOid = '';
    if (repo.branch) {
      const exists = await runner.exec('git', ['-C', repo.path, 'rev-parse', '--verify', '--quiet', `refs/heads/${repo.branch}`], { readOnly: true, dryResult: { code: 1 } });
      if (exists.code === 0) args.push(repo.worktree, repo.branch);
      else {
        const base = await runner.exec('git', ['-C', repo.path, 'rev-parse', '--verify', repo.base ?? 'HEAD'], { readOnly: true });
        if (base.code === 0) baseOid = base.stdout.trim();
        // A successful explicit creation is ownership evidence; a failed -b checkout alone is not.
        if (!baseOid && !runner.dryRun) throw await missingBaseFailure(runner, repo);
        const created = await runner.exec('git', ['-C', repo.path, 'branch', repo.branch, repo.base ?? 'HEAD'], { timeoutMs: timeoutS * 1000, async: true });
        if (created.code !== 0) throw gitFailure(`cannot create branch ${repo.branch}`, created.stderr);
        createdBranch = !runner.dryRun;
        args.push(repo.worktree, repo.branch);
      }
    } else {
      args.push('--detach', repo.worktree);
      if (repo.base) args.push(repo.base);
    }
    assertWorktreeVolumes([repo]);
    const r = await runner.exec('git', args, { timeoutMs: timeoutS * 1000, async: true });
    assertWorktreeVolumes([repo]);
    if (r.code === 0) { mark(); return; }
    if (!repo.branch && repo.base) {
      const base = await runner.exec('git', ['-C', repo.path, 'rev-parse', '--verify', '--end-of-options', `${repo.base}^{commit}`], { readOnly: true });
      if (base.code !== 0) throw await missingBaseFailure(runner, repo);
    }
    const residue: string[] = [];
    // Without the marker a retry only refuses the residue with its exact fix; the worktree add error stays the one reported.
    if (fs.existsSync(repo.worktree)) try { mark(); } catch { /* keep the original failure */ }
    // Nonempty partial checkouts are kept: a failed checkout cannot prove who wrote their contents.
    if (!existed && !runner.dryRun && fs.existsSync(repo.worktree)) {
      const stat = fs.lstatSync(repo.worktree);
      if (stat.isDirectory() && !stat.isSymbolicLink() && fs.readdirSync(repo.worktree).length === 0) fs.rmdirSync(repo.worktree);
      else residue.push(`directory ${repo.worktree} (kept: contents cannot safely be attributed)`);
    }
    if (createdBranch && fs.existsSync(repo.worktree)) residue.push(`branch ${repo.branch} (kept with worktree residue)`);
    if (createdBranch && baseOid && !fs.existsSync(repo.worktree)) {
      const current = await runner.exec('git', ['-C', repo.path, 'rev-parse', '--verify', `refs/heads/${repo.branch}`], { readOnly: true });
      if (current.code === 0 && current.stdout.trim() === baseOid && !['main', 'master'].includes(repo.branch!)) {
        const removed = await runner.exec('git', ['-C', repo.path, 'branch', '-d', repo.branch!]);
        if (removed.code !== 0) residue.push(`branch ${repo.branch}: ${removed.stderr.trim()}`);
      } else if (current.code === 0) residue.push(`branch ${repo.branch} (kept: changed since start)`);
    }
    const listing = await runner.exec('git', ['-C', repo.path, 'worktree', 'list', '--porcelain'], { readOnly: true });
    if (listing.stdout.split('\n').includes(`worktree ${path.resolve(repo.worktree)}`)) residue.push(`worktree registration ${repo.worktree}`);
    const timedOut = /ETIMEDOUT|timed? out/i.test(r.stderr);
    throw gitFailure(`git worktree add failed for ${repo.worktree}${timedOut ? ` after ${timeoutS}s (git.timeout_s)` : ''}`, r.stderr,
      `${timedOut ? 'Check disk space and I/O load; increase git.timeout_s if needed. ' : ''}${residue.length ? `Remaining: ${residue.join('; ')}. Inspect and preserve any work before removing these exact paths/registrations and retrying.` : 'No directory from this attempt remains; retry after fixing the cause.'}`);
  };
  if (runner.dryRun) return run();
  const dir = await commonDir(runner, repo);
  return withFileLock(startLock(dir), async () => {
    const mount = repo.worktreeMount;
    if (mount) assertWorktreeVolumes([repo]);
    const worktree = path.resolve(repo.worktree), receipt = checkoutReceipt(dir, worktree);
    if (statEntry(receipt)) {
      if (mount) throw new WorktreeVolumeError(mount);
      // STARTRESIDUE0328: an earlier start of this worktree was killed mid-checkout; repair it (or clear its empty directory) first.
      await recoverCheckout(runner, dir, repo, true);
    }
    // A registration which predates this operation, or an existing directory, is never ours to repair.
    if (statEntry(worktree) || registrations(dir, worktree).length) return run(dir);
    // STARTRESIDUE0328: the receipt is the ownership marker of this checkout for every worktree, not only one on a separate volume.
    atomicWriteFile(receipt, JSON.stringify({ worktree, ...(mount ? { mount } : {}), pid: process.pid, at: new Date().toISOString() }));
    let added = false;
    try {
      await run(dir);
      added = true;
    } finally {
      if (mount && !volumeMounted(mount)) {
        await recoverCheckout(runner, dir, repo, false).catch(() => undefined);
        throw new WorktreeVolumeError(mount);
      }
      if (added || !registrations(dir, worktree).some(registration => statEntry(path.join(registration, 'locked')) || statEntry(path.join(registration, 'index.lock')))) fs.unlinkSync(receipt);
    }
  }, timeoutS * 1000 + 60_000);
}

/**
 * WORKTREE0278-ERROR: the line of Git's stderr that says what went wrong: the first `fatal:`/`error:` line, else the last line that is
 * not progress ("Preparing worktree (checking out …)", "HEAD is now at …", "Updating files: …").
 */
export function gitErrorLine(stderr: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /^(?:fatal|error):/i.test(l)) ?? lines.filter((l) => !/^(?:Preparing worktree|HEAD is now at|Updating files:|Checking out files:|branch '.*' set up to track)/i.test(l)).at(-1) ?? lines.at(-1) ?? '';
}

export function gitFailure(message: string, stderr: string, hint?: string): AgentctlError {
  const detail = stderr.trim();
  return new AgentctlError(detail ? `${message}: ${detail}` : message, hint ?? 'Fix the cause above (branch name, base ref, repo path) and run the command again.');
}
