import os from 'node:os';
import type { GlobalConfig } from './config.ts';
import type { HostHealth } from './hosts.ts';
import type { RawSpec } from './spec.ts';

/*
 * HOSTPATH0343 (WALL agentctl-931, REVIEW-CLUTTER-PUSH-1 21.12): automatic placement sent an order whose prompt and header named
 * /Users/… paths of the Mac (repository, worktree, report) to the PC, where none of them exists. An absolute path inside a home
 * directory belongs to the host whose home it is; an order that names another host's paths is never placed on a host where they do
 * not exist. What agentctl itself translates for a remote start is not counted: the repository path (hosts.<h>.repos by name) and the
 * report path (remoteReportPrompt rewrites it to the host's mirror path).
 */

/** `/Users/<name>`, `/home/<name>` or `C:\Users\<name>`: the home directory a path lies in, when it lies in one. */
const HOME_ROOT = /^(\/Users\/[^/\\\s]+|\/home\/[^/\\\s]+|[A-Za-z]:[\\/]Users[\\/][^/\\\s]+)/;
/** Absolute paths in free text: POSIX (not part of a longer path, URL or `~/`) and Windows drive paths. */
const ABSOLUTE = /(?<![\w.~/:\\-])(\/(?:Users|home)\/[^\s'"`<>|,;()[\]{}]+|[A-Za-z]:[\\/]Users[\\/][^\s'"`<>|,;()[\]{}]+)/g;

const normal = (value: string): string => value.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_m, d: string) => `${d.toLowerCase()}:`).replace(/\/+$/, '');
const under = (file: string, home: string): boolean => {
  const f = normal(file), h = normal(home);
  return h.length > 1 && (f === h || f.startsWith(`${h}/`));
};
export const homeRoot = (value: string): string | undefined => HOME_ROOT.exec(normal(value))?.[1];

/** Home directories known for a host: the dispatcher's own home; a remote host's sampled `$HOME`, else the home its configured paths lie in. */
export function hostHomes(config: Pick<GlobalConfig, 'hosts'>, name: string, sample?: Pick<HostHealth, 'home'>, localHome: string = os.homedir()): string[] {
  if (name === 'local' && !config.hosts.local) return [localHome];
  const host = config.hosts[name];
  const derived = [host?.workDir, ...Object.values(host?.repos ?? {})].flatMap(value => value && homeRoot(value) ? [homeRoot(value)!] : []);
  return [...new Set([...(sample?.home ? [sample.home] : []), ...derived])];
}

export interface SpecPath { path: string; where: string }

/** Every absolute home path an order names, with where it stands (prompt, repos[i].path, repos[i].worktree, report). */
export function specHomePaths(raw: RawSpec): SpecPath[] {
  const found: SpecPath[] = [];
  const add = (text: unknown, where: string) => {
    if (typeof text !== 'string') return;
    for (const match of text.matchAll(ABSOLUTE)) found.push({ path: match[1]!.replace(/[.:!?]+$/, ''), where });
  };
  const repos = Array.isArray(raw.header.repos) ? raw.header.repos : [];
  repos.forEach((repo, i) => {
    if (typeof repo === 'string') add(repo, `repos[${i}].path`);
    else if (repo && typeof repo === 'object') {
      add((repo as Record<string, unknown>).path, `repos[${i}].path`);
      add((repo as Record<string, unknown>).worktree, `repos[${i}].worktree`);
    }
  });
  for (const report of Array.isArray(raw.header.report) ? raw.header.report : [raw.header.report]) add(report, 'report');
  add(raw.prompt, 'prompt');
  return found;
}

/**
 * The paths of an order that do not exist on `name`: a path in a home directory that is not one of this host's homes, when the path
 * belongs to another host (its home is that host's) or this host's own home is known. `report`: the report path of the order, which a
 * remote start translates.
 */
export function foreignHostPaths(config: Pick<GlobalConfig, 'hosts'>, raw: RawSpec, name: string, samples: ReadonlyMap<string, Pick<HostHealth, 'home'>>, report?: string, localHome: string = os.homedir()): SpecPath[] {
  const remote = name !== 'local' || Boolean(config.hosts.local);
  // A home is compared by its root (`/home/<user>`): the dispatcher's own home may be a directory inside it (an isolated HOME).
  const roots = (host: string) => hostHomes(config, host, samples.get(host), localHome).map(home => homeRoot(home) ?? home);
  const own = roots(name);
  const others = ['local', ...Object.keys(config.hosts)].filter(other => other !== name).flatMap(roots);
  const seen = new Set<string>();
  return specHomePaths(raw).filter(item => {
    if (remote && (item.where.endsWith('.path') || item.where === 'report' || (report && under(item.path, report)))) return false;
    if (own.some(home => under(item.path, home))) return false;
    const foreign = others.some(home => under(item.path, home)) || (homeRoot(item.path) !== undefined && own.some(home => homeRoot(home) !== undefined));
    if (!foreign || seen.has(item.path)) return false;
    seen.add(item.path);
    return true;
  });
}

/** One line for a hold or a preview: at most three paths, each with where it stands. */
export function foreignPathText(items: readonly SpecPath[]): string {
  const shown = items.slice(0, 3).map(item => `${item.path} (${item.where})`);
  return `ścieżki z innego hosta: ${shown.join(', ')}${items.length > 3 ? ` +${items.length - 3}` : ''}`;
}

/**
 * Preview lines of a queue add: an automatic order names the hosts it will skip for foreign paths (and says when none is left); an
 * order for one host says that its start there names paths of another host.
 */
export function hostPathWarnings(config: Pick<GlobalConfig, 'hosts'>, raw: RawSpec, spec: { host?: string; placement?: 'auto'; report?: string; agent: string }, samples: ReadonlyMap<string, Pick<HostHealth, 'home'>>, localHome: string = os.homedir()): string[] {
  if (spec.placement === 'auto') {
    const candidates = [...Object.keys(config.hosts).filter(name => name !== 'local' && config.hosts[name]!.providers.includes(spec.agent as never)), 'local'];
    const skipped = candidates.map(name => ({ name, foreign: foreignHostPaths(config, raw, name, samples, spec.report, localHome) })).filter(item => item.foreign.length);
    if (!skipped.length) return [];
    const usable = candidates.filter(name => !skipped.some(item => item.name === name));
    return [`host auto skips ${skipped.map(item => `[${item.name}] ${foreignPathText(item.foreign)}`).join('; ')} → ${usable.length ? usable.join(', ') : 'no host: the order waits until its paths are fixed'}`];
  }
  const name = spec.host ?? 'local';
  const foreign = foreignHostPaths(config, raw, name, samples, spec.report, localHome);
  return foreign.length ? [`[${name}] ${foreignPathText(foreign)}: they do not exist on ${name}; use ~/… or paths of ${name}`] : [];
}
