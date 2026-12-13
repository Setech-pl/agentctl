import fs from 'node:fs';
import path from 'node:path';
import type { GlobalConfig } from './config.ts';
import { findRecordAnywhere } from './taskstore.ts';

/*
 * ROUTE0329: can a remote host start from this base? Placement and previews answer it from the dispatcher's own clone, without SSH
 * and without spawning git: the refs (loose or packed) say whether the base was pushed to origin, was fetched back from that host, or
 * exists only here. A base that exists only here reaches the host only through hosts.<h>.mac_ssh (fetchMacBase).
 */

interface RepoLike { path: string; localPath?: string | undefined; base?: string | undefined; name?: string | undefined }

/** The common git directory of a clone or linked worktree; undefined when it is not a readable git checkout. */
function commonGitDir(clone: string): string | undefined {
  try {
    const dotgit = path.join(clone, '.git');
    const stat = fs.statSync(dotgit, { throwIfNoEntry: false });
    let dir: string;
    if (!stat) {
      if (!fs.existsSync(path.join(clone, 'HEAD')) || !fs.existsSync(path.join(clone, 'refs'))) return undefined;
      dir = clone;
    } else if (stat.isFile()) {
      const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8'));
      if (!match) return undefined;
      dir = path.resolve(clone, match[1]!.trim());
    } else dir = dotgit;
    const common = path.join(dir, 'commondir');
    return fs.existsSync(common) ? path.resolve(dir, fs.readFileSync(common, 'utf8').trim()) : dir;
  } catch {
    return undefined;
  }
}

function refReader(dir: string): (ref: string) => boolean {
  let packed: Set<string> | undefined;
  return ref => {
    if (fs.statSync(path.join(dir, ref), { throwIfNoEntry: false })?.isFile()) return true;
    packed ??= new Set((() => { try { return fs.readFileSync(path.join(dir, 'packed-refs'), 'utf8'); } catch { return ''; } })()
      .split('\n').flatMap(line => /^[0-9a-f]{40,64} (\S+)$/.exec(line)?.slice(1, 2) ?? []));
    return packed.has(ref);
  };
}

/** The branch a base names (a plain branch, refs/heads/x or @TASK[:repo] of a task started here); undefined: not a branch to judge. */
function baseBranch(config: GlobalConfig, hostName: string, repo: RepoLike): string | undefined {
  const base = repo.base?.trim();
  if (!base || /^[0-9a-f]{7,64}$/i.test(base) || /[~^:@{}]/.test(base.replace(/^@[^:]+(?::.+)?$/, ''))) return undefined;
  const task = /^@([^:]+)(?::(.+))?$/.exec(base);
  if (task) {
    const source = findRecordAnywhere(config, task[1]!);
    // A base task of the same host (or any other host) has its branch there; only a task started on this machine is judged.
    if (!source || source.host) return undefined;
    const clone = repo.localPath ?? repo.path;
    const sourceRepo = source.repos.find(r => r.path === clone || r.name === task[2] || (repo.name !== undefined && r.name === repo.name)) ?? (source.repos.length === 1 ? source.repos[0] : undefined);
    return sourceRepo?.branch;
  }
  if (base.startsWith('refs/remotes/') || base === 'HEAD') return undefined;
  return base.replace(/^refs\/heads\//, '');
}

/**
 * Why host `hostName` cannot get the base of `repo`, or undefined when it can (or when this machine cannot tell).
 * The dispatcher's clone is the evidence: origin/<b> or <host>/<b> exist → the host fetches it; only refs/heads/<b> → Mac-only.
 */
export function remoteBaseProblem(config: GlobalConfig, hostName: string, repo: RepoLike): { reason: string; remedy: string } | undefined {
  const host = config.hosts[hostName];
  if (!host) return undefined;
  const clone = repo.localPath ?? config.localHost?.repos?.[repo.name ?? ''] ?? repo.path;
  if (!path.isAbsolute(clone)) return undefined;
  const branch = baseBranch(config, hostName, repo);
  if (!branch) return undefined;
  const dir = commonGitDir(clone);
  if (!dir) return undefined;
  const has = refReader(dir);
  if (branch.startsWith('origin/') && has(`refs/remotes/${branch}`)) return undefined;
  if (has(`refs/remotes/origin/${branch}`) || has(`refs/remotes/${hostName}/${branch}`)) return undefined;
  if (!has(`refs/heads/${branch}`)) return undefined;
  if (host.macSsh && host.sync !== 'off') return undefined;
  return {
    reason: `baza ${repo.base} tylko w klonie ${clone} (brak origin/${branch}, brak hosts.${hostName}.mac_ssh)`,
    remedy: `git -C ${clone} push origin ${branch}, or set hosts.${hostName}.mac_ssh, or host: local`,
  };
}

/** The first base problem of a spec's repositories on a remote host. */
export function remoteBaseProblems(config: GlobalConfig, hostName: string, repos: readonly RepoLike[]): { reason: string; remedy: string } | undefined {
  for (const repo of repos) {
    const problem = remoteBaseProblem(config, hostName, repo);
    if (problem) return problem;
  }
  return undefined;
}

/** Preview lines (queue/new): where the base can start. Explicit remote host → a WARNING when the host cannot get the base. */
export function baseRouteLines(config: GlobalConfig, spec: { host?: string | undefined; placement?: 'auto' | undefined; agent: string; repos: readonly RepoLike[] }): string[] {
  if (spec.host && config.hosts[spec.host]) {
    const problem = remoteBaseProblems(config, spec.host, spec.repos);
    return problem ? [`  WARNING: [${spec.host}] ${problem.reason}: the start on ${spec.host} will fail. Fix: ${problem.remedy}`] : [];
  }
  if (spec.placement !== 'auto') return [];
  const candidates = Object.keys(config.hosts).filter(name => name !== 'local' && config.hosts[name]!.providers.includes(spec.agent as never)
    && spec.repos.every(r => Object.hasOwn(config.hosts[name]!.repos, r.name ?? path.basename(r.path))));
  const skipped = candidates.flatMap(name => {
    const problem = remoteBaseProblems(config, name, spec.repos);
    return problem ? [`[${name}] ${problem.reason}`] : [];
  });
  if (!skipped.length) return [];
  const usable = candidates.filter(name => !skipped.some(line => line.startsWith(`[${name}]`)));
  return [`  WARNING: host auto skips ${skipped.join('; ')} → ${usable.length ? `${usable.join(', ')} or local` : 'local only'}`];
}
