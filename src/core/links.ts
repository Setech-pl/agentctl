import type { ResolvedRepo } from './spec.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { loadProjectConfig } from './config.ts';
import type { Link, GlobalConfig } from './config.ts';
import { listTaskRecords, listArchivedRecords, type RecordScan } from './taskstore.ts';
import type { TaskRecord } from './taskstore.ts';
import { fillPlaceholders, resolvePath } from './util.ts';
import type { Runner } from './runner.ts';
import { AgentctlError, Problems } from './util.ts';

export interface LinkOp {
  /** Absolute path of the symlink to create inside the worktree. */
  link: string;
  /** What it points at. */
  target: string;
  /** Existing state of `link`: replaced only when it is already a symlink. */
  existing: 'none' | 'symlink' | 'other';
}

function lstatKind(p: string): 'none' | 'symlink' | 'other' {
  try {
    return fs.lstatSync(p).isSymbolicLink() ? 'symlink' : 'other';
  } catch {
    return 'none';
  }
}

function isWholeSegmentStar(p: string): boolean {
  return path.basename(p) === '*' && !path.dirname(p).includes('*');
}

/**
 * TICKBLOCK0322: one watch tick (and one maintenance child job) resolves each path once. Without it every queue spec resolution
 * realpath'ed every known worktree (current and archived records) once per project link, several times per tick: about a million
 * synchronous lstat walks per tick with 1300 records, which kept the watch's main thread busy for minutes and stopped publication.
 * Outside such a scope every call gets its own memo, so a CLI command still sees the filesystem as it is now.
 */
interface LocationScope { locations: Map<string, string>; records: Map<string, { current: TaskRecord[]; archived: TaskRecord[] }>; owners?: Map<string, (target: string) => TaskRecord[]> }
const locationMemo = new AsyncLocalStorage<LocationScope>();
export const withLocationMemo = <T>(run: () => T): T => locationMemo.run({ locations: new Map(), records: new Map() }, run);
export const withoutLocationMemo = <T>(run: () => T): T => locationMemo.exit(run);
/** How long repeated descriptions outside a tick (board refreshes) reuse one scope: new records and moved worktrees show within it. */
export const SHARED_LOCATION_TTL_MS = 60_000;
let shared: { at: number; scope: LocationScope } | undefined;
/**
 * BOARDHANG0325: the caller's scope when there is one (a watch tick); otherwise one scope shared by the calls of the last minute (the
 * board describes the queue every few seconds for hours). A clock step backwards starts a new scope.
 */
export function inLocationMemo<T>(run: () => T, now = Date.now()): T {
  if (locationMemo.getStore()) return run();
  if (!shared || now < shared.at || now - shared.at >= SHARED_LOCATION_TTL_MS) shared = { at: now, scope: { locations: new Map(), records: new Map() } };
  return locationMemo.run(shared.scope, run);
}

/** Current and archived records for link ownership: listed once per scope (the archive only changes by hourly retention). */
function ownershipRecords(config: GlobalConfig): { current: TaskRecord[]; archived: TaskRecord[] } {
  const scope = locationMemo.getStore();
  const known = scope?.records.get(config.stateDir);
  if (known) return known;
  const listed = { current: listTaskRecords(config), archived: listArchivedRecords(config) };
  scope?.records.set(config.stateDir, listed);
  return listed;
}

/**
 * Resolve existing parents too, so aliases cannot hide recursive links before creation. With the scope's memo, parents shared by many
 * worktrees are resolved once as well.
 */
function memoLocator(): (file: string) => string {
  const memo = locationMemo.getStore()?.locations ?? new Map<string, string>();
  const locate = (file: string): string => {
    const absolute = path.resolve(file);
    const known = memo.get(absolute);
    if (known !== undefined) return known;
    let real: string;
    try { real = fs.realpathSync(absolute); } catch {
      const parent = path.dirname(absolute);
      real = parent === absolute ? absolute : path.join(locate(parent), path.basename(absolute));
    }
    memo.set(absolute, real);
    return real;
  };
  return locate;
}

/** The owner index of a scope's records, built once per scope and key (BOARDHANG0325: once per spec it was O(records) per queued spec). */
function scopedOwners(key: string, build: () => (target: string) => TaskRecord[]): (target: string) => TaskRecord[] {
  const scope = locationMemo.getStore();
  if (!scope) return build();
  scope.owners ??= new Map();
  const known = scope.owners.get(key);
  if (known) return known;
  const index = build();
  scope.owners.set(key, index);
  return index;
}

/** Same answer as `records.filter(r => r.repos.some(repo => inside(target, loc(repo.worktree))))`, by one index lookup per ancestor of target. */
function ownersIndex<R extends Pick<TaskRecord, 'repos'>>(records: R[], loc: (file: string) => string, sep: string, dirname: (p: string) => string): (target: string) => R[] {
  const byRoot = new Map<string, Set<R>>();
  for (const record of records) for (const repo of record.repos) {
    const root = loc(repo.worktree);
    const users = byRoot.get(root);
    if (users) users.add(record);
    else byRoot.set(root, new Set([record]));
  }
  return (target: string) => {
    const found = new Set<R>();
    for (let dir = target; ; dir = dirname(dir)) {
      if (dir === target || target.startsWith(`${dir}${sep}`)) for (const record of byRoot.get(dir) ?? []) found.add(record);
      if (dirname(dir) === dir) break;
    }
    return found.size ? records.filter(r => found.has(r)) : [];
  };
}

export function validateLink(from: string, to: string, worktree: string): void {
  // Inside a watch tick the tick's memo applies (a start leaves that scope and resolves afresh); elsewhere every call resolves anew.
  const locate = memoLocator();
  const absoluteSource = path.resolve(worktree, from);
  const source = path.join(locate(path.dirname(absoluteSource)), path.basename(absoluteSource));
  const target = locate(to);
  const inside = (child: string, parent: string): boolean => child === parent || child.startsWith(`${parent}${path.sep}`);
  if (inside(source, target) || inside(target, source)) {
    throw new AgentctlError(`links: recursive self-link ${source} -> ${target}`, 'Choose a target outside the link and its ancestors. Nothing was started.');
  }
}

/**
 * Expand `links` into concrete symlink operations for one worktree.
 *
 * - `to` without `*`: every match of the glob `from` (relative to the worktree) points at `to`.
 *   A `from` without glob characters is a single link, created even if nothing exists yet.
 * - `to` ending in `/*`: one link per entry of that directory, named after the entry;
 *   `from` must then end in `/*` too (node_modules/@scope/* -> ~/other/packages/*).
 */
export function planLinks(links: Link[], worktree: string): { ops: LinkOp[]; warnings: string[] } {
  const ops: LinkOp[] = [];
  const warnings: string[] = [];
  for (const { from, to } of links) {
    if (path.isAbsolute(from)) {
      throw new AgentctlError(`links: "from" must be relative to the worktree, got ${from}`, 'Use e.g. from: node_modules/@scope/*');
    }
    validateLink(from, to, worktree);
    if (to.includes('*')) {
      if (!isWholeSegmentStar(to) || !isWholeSegmentStar(from)) {
        throw new AgentctlError(
          `links: a "*" must be a whole last path segment in both "from" and "to" (${from} -> ${to})`,
          'Example: from: node_modules/@scope/*  to: ~/other-checkout/packages/*',
        );
      }
      const targetDir = path.dirname(to);
      let names: string[] = [];
      try {
        names = fs.readdirSync(targetDir).filter((n) => !n.startsWith('.')).sort();
      } catch {
        // reported below as "matched nothing"
      }
      if (names.length === 0) warnings.push(`link ${from} -> ${to}: nothing found in ${targetDir}`);
      for (const name of names) {
        const link = path.join(worktree, path.dirname(from), name);
        validateLink(link, path.join(targetDir, name), worktree);
        ops.push({ link, target: path.join(targetDir, name), existing: lstatKind(link) });
      }
      continue;
    }
    if (!/[*?[\]{}]/.test(from)) {
      const link = path.join(worktree, from);
      ops.push({ link, target: to, existing: lstatKind(link) });
      continue;
    }
    const matches = fs.existsSync(worktree) ? fs.globSync(from, { cwd: worktree }).sort() : [];
    if (matches.length === 0) {
      warnings.push(
        `link ${from} -> ${to}: no match for "${from}" in ${worktree}. ` +
          `A "from" without glob characters is a literal path and is linked even if it does not exist yet (parent directories are created), e.g. from: node_modules/@scope/name`,
      );
    }
    for (const match of matches) {
      const link = path.join(worktree, match);
      validateLink(link, to, worktree);
      ops.push({ link, target: to, existing: lstatKind(link) });
    }
  }
  return { ops, warnings };
}

/**
 * `to` is always something that exists outside the worktree (another checkout): check it before anything is created,
 * so a typo does not leave a half-built worktree. For `dir/*` the directory must exist (an empty one only warns later).
 */
export function checkLinkTargets(links: Link[], task: string): void {
  const p = new Problems();
  for (const { from, to } of links) {
    const target = to.endsWith('/*') ? path.dirname(to) : to;
    if (!fs.existsSync(target)) p.add(`link ${from} -> ${path.resolve(target)}: links.to does not exist (the link side, links.from, is created for you)`);
  }
  p.throwIfAny(`${task}: link targets are missing:`, 'Create/check out the target first (for example the backend worktree), or fix the "to" path. Nothing was started.');
}

/** Create the symlinks; refuses to replace anything that is not already a symlink. */
export async function applyLinks(runner: Runner, ops: LinkOp[]): Promise<void> {
  const blocked = ops.filter((op) => op.existing === 'other');
  if (blocked.length > 0) {
    const first = blocked[0] as LinkOp;
    throw new AgentctlError(
      `Cannot link ${first.link}: it exists and is not a symlink${blocked.length > 1 ? ` (and ${blocked.length - 1} more)` : ''}`,
      'agentctl only replaces symlinks. Remove that path yourself or narrow the "from" glob.',
    );
  }
  for (const op of ops) await runner.symlink(op.target, op.link);
}

/** Missing targets are warnings in previews and errors at the write boundary. */
export function missingLinkTargets(links: Link[], primary?: string): string[] {
  return links.flatMap(({ from, to }) => {
    const target = path.resolve(to.endsWith('/*') ? path.dirname(to) : to);
    const warnings = path.isAbsolute(from) && !fs.existsSync(from.endsWith('/*') ? path.dirname(from) : from) ? [`links.from ${from} does not exist; check the source worktree path`] : [];
    if (fs.existsSync(target)) return warnings;
    let missing = target;
    // The first path component that is not there: the thing to create or to fix.
    for (let dir = path.dirname(missing); !fs.existsSync(dir) && dir !== path.dirname(dir); dir = path.dirname(dir)) missing = dir;
    const place = primary ? path.join(primary, from) : from;
    return [...warnings, `link ${place} -> ${target}: links.to points at a path that does not exist (first missing: ${missing}); create/check out ${missing === target ? 'it' : 'that directory'} first, or correct links.to (the link side, links.from, is created for you)`];
  });
}

/** Cross-task link targets use recorded worktrees, including retained closed/archived ones. */
export function fillTaskLinkTargets(text: string, config: GlobalConfig, opts: { allowMissingClosed?: boolean } = {}): string {
  return text.replace(/\{task:([^,{}]+),repo:([^{}]+)\}/g, (_match, task: string, repo: string) => {
    const wanted = task.toLowerCase();
    const record = listTaskRecords(config).find(r => r.task.toLowerCase() === wanted)
      ?? listArchivedRecords(config).filter(r => r.task.toLowerCase() === wanted).map(r => ({ ...r, closed: true }))[0];
    if (!record) throw new AgentctlError(`links: ${task}: unknown task`);
    const state = record.closed || record.cancelled ? 'closed task' : 'task';
    if (!record.repos.length) throw new AgentctlError(`links: ${task}: ${state} has no recorded worktree`);
    const matches = record.repos.filter(r => path.basename(r.path) === repo);
    if (matches.length > 1) throw new AgentctlError(`links: ${task}: ambiguous repository "${repo}"`);
    const match = matches[0];
    if (!match) throw new AgentctlError(`links: ${task}: no repository "${repo}" in recorded worktrees`);
    if ((record.closed || record.cancelled) && !opts.allowMissingClosed && !fs.existsSync(match.worktree)) {
      throw new AgentctlError(`links: ${task}: ${state} worktree ${match.worktree} does not exist`);
    }
    return match.worktree;
  });
}

/** Preview inherited project defaults explicitly: retained closed worktrees are stale too. */
export function staleProjectLinkWarnings(links: Link[], config: GlobalConfig): string[] {
  if (!links.length) return [];
  const loc = memoLocator();
  const ownersOf = scopedOwners(`stale\0${config.stateDir}`, () => {
    const { current, archived } = ownershipRecords(config);
    const currentTasks = new Set(current.map(c => c.task));
    const records = [...current, ...archived.filter(r => !currentTasks.has(r.task)).map(r => ({ ...r, closed: true }))];
    return ownersIndex(records.filter(r => r.closed || r.cancelled), loc, path.sep, path.dirname);
  });
  return links.flatMap(({ from, to }) => {
    const target = to.endsWith('/*') ? path.dirname(to) : to;
    const owners = ownersOf(loc(target));
    const reasons = [...(!fs.existsSync(target) ? ['target does not exist'] : []), ...owners.map(r => `target belongs to closed task ${r.task}`)];
    return reasons.length ? [`stale project link ${from} -> ${to}: ${reasons.join('; ')}. Set links explicitly using {task:TASK-ID,repo:REPO-NAME}/sub/path or {worktree:repo|fallback}; check the target before starting.`] : [];
  });
}

/** Inherited links to a supplied repository are redundant. Other closed-task defaults are errors, never silently skipped. */
export function projectDefaultLinkPolicy(links: Link[], config: GlobalConfig, repos: ResolvedRepo[], _project: string, _now = Date.now(), intentionalWorktrees = new Set<string>(), host?: string): { links: Link[]; notices: string[] } {
  if (!links.length) return {links, notices: []};
  const loc = host ? (file: string) => path.posix.resolve(file) : memoLocator();
  const inside = (child: string, parent: string) => child === parent || child.startsWith(`${parent}${path.sep}`);
  const ownersOf = scopedOwners(`policy\0${config.stateDir}\0${host ?? ''}`, () => {
    const listed = ownershipRecords(config);
    const current = listed.current.filter(r => r.host === host);
    const currentTasks = new Set(current.map(c => c.task));
    const records = [...current, ...listed.archived.filter(r => r.host === host).filter(r => !currentTasks.has(r.task)).map(r => ({...r, closed: true}))];
    return ownersIndex(records, loc, path.sep, host ? path.posix.dirname : path.dirname);
  });
  const kept = links.filter(link => {
    const target = loc(link.to.endsWith('/*') ? path.dirname(link.to) : link.to);
    const owners = ownersOf(target);
    const supplied = repos.some(repo => inside(target, loc(repo.path)) || inside(target, loc(repo.worktree)) || owners.some(owner => owner.repos.some(r => inside(target, loc(r.worktree)) && loc(r.path) === loc(repo.path))));
    if (supplied && !intentionalWorktrees.has(link.from)) return false;
    const stale = owners.filter(r => r.closed || r.cancelled);
    if (stale.length) throw new AgentctlError(`stale project link ${link.from} -> ${link.to}: target belongs to closed task ${stale.map(r => r.task).join(', ')}`, "Use the spec's own backend worktree ({worktree:backend}, adding backend to repos), or set links: [] to disable project defaults.");
    return true;
  });
  return {links: kept, notices: []};
}

/** Compare only repositories sharing Git's common directory; never compare unrelated SHAs. */
export async function linkBaseWarnings(runner: Runner, links: Link[], repos: ResolvedRepo[]): Promise<string[]> {
  const git = async (cwd: string, ...args: string[]): Promise<string | undefined> => {
    const r = await runner.exec('git', ['-C', cwd, ...args], { readOnly: true, timeoutMs: 5000 });
    return r.code === 0 ? r.stdout.trim() || undefined : undefined;
  };
  const warnings: string[] = [];
  for (const { from, to } of links) {
    let dir = to.endsWith('/*') ? path.dirname(to) : to;
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) dir = path.dirname(dir);
    const common = await git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    if (!common) continue;
    for (const repo of repos) {
      if (!repo.base || await git(repo.path, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common) continue;
      const [base, head] = await Promise.all([
        git(repo.path, 'rev-parse', '--verify', `${repo.base}^{commit}`), git(dir, 'rev-parse', 'HEAD'),
      ]);
      if (!base || !head) warnings.push(`link ${from} -> ${to}: cannot compare target with task base ${repo.base}`);
      else {
        const ancestor = await git(repo.path, 'merge-base', head, base);
        if (ancestor !== base) warnings.push(`link ${from} -> ${to}: target worktree is older than task base ${repo.base} or diverged (merge-base ${ancestor ?? 'none'}); use {worktree:${path.basename(repo.path)}} or update the target`);
      }
      break;
    }
  }
  return warnings;
}

export function projectLinks(repo: string, task = '', cache = repo): Link[] {
  return expandProjectLinks(loadProjectConfig(repo)?.links ?? [], repo, task, cache);
}

function expandProjectLinks(links: readonly Link[], repo: string, task: string, cache: string): Link[] {
  return links.filter(link => !/\{(?:worktree:|task:[^}]*,repo:)/.test(link.to)).map(link => ({ ...link, to: resolvePath(fillPlaceholders(link.to, { task, cache }), repo) }));
}

/** Known projects come from current and archived task records; active tasks can also supply spec-only links. */
export function knownLinkReferences(config: GlobalConfig, inventory?: RecordScan): { target: string; source: string }[] {
  const current = inventory?.current ?? listTaskRecords(config);
  const records = inventory?.all ?? [...current, ...listArchivedRecords(config)];
  const active = current.filter(r => !r.closed && !r.cancelled);
  const refs = active.flatMap(r => r.links.map(l => ({ target: l.to, source: `active task ${r.task}` })));
  const byRepo = new Map<string, TaskRecord[]>();
  for (const record of records) for (const repo of new Set(record.repos.map(x => x.path))) {
    const users = byRepo.get(repo);
    if (users) users.push(record);
    else byRepo.set(repo, [record]);
  }
  for (const [repo, users] of byRepo) {
    try {
      const links = loadProjectConfig(repo)?.links ?? [];
      if (!links.length) continue;
      for (const record of users) {
        refs.push(...expandProjectLinks(links, repo, record.task, config.cache).map(l => ({ target: l.to, source: `${repo}/.agentctl.yaml` })));
      }
    } catch (error) {
      // An unreadable known config cannot prove that a candidate is unused.
      refs.push({ target: '*', source: `${repo}/.agentctl.yaml: ${String(error)}` });
    }
  }
  return refs;
}

type LinkRefs = ReturnType<typeof knownLinkReferences>;
/** TICKBLOCK0322: each reference list is resolved once (GC asks about every worktree with the same list), never per worktree × reference. */
const resolvedRefs = new WeakMap<LinkRefs, { source: string; any: boolean; paths: string[] }[]>();

export function linkUsers(worktree: string, refs: LinkRefs): string[] {
  const root = path.resolve(worktree);
  const real = (file: string) => { try { return fs.realpathSync(file); } catch { return path.resolve(file); } };
  const roots = [root, real(root)];
  let resolved = resolvedRefs.get(refs);
  if (!resolved || resolved.length !== refs.length) {
    const memo = new Map<string, string>();
    const once = (file: string) => { let known = memo.get(file); if (known === undefined) memo.set(file, known = real(file)); return known; };
    resolved = refs.map(ref => {
      if (ref.target === '*') return { source: ref.source, any: true, paths: [] };
      const target = ref.target.endsWith('/*') ? path.dirname(ref.target) : ref.target;
      return { source: ref.source, any: false, paths: [path.resolve(target), once(target)] };
    });
    resolvedRefs.set(refs, resolved);
  }
  return [...new Set(resolved.filter(ref => ref.any || ref.paths.some(p => roots.some(w => p === w || p.startsWith(`${w}${path.sep}`)))).map(ref => ref.source))];
}
