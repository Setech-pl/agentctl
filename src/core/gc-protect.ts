import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Context } from './context.ts';
import type { GcItem, GcSkip } from './gc.ts';
import { packageRoot } from './installation.ts';
import { currentDir, stableDir } from './stable-cwd.ts';

/**
 * GCINSTANCE0279 (prod 03.12: the dev instance lost node_modules/yaml and could not start): gc and auto-gc never remove the working
 * directory or the install of a running agentctl process, nor a configured instance: this instance's AGENTCTL_HOME, the other default
 * homes, the stable copy, the running package and every path in `gc.protect` (e.g. the dev `devtest` worktree), node_modules included.
 * Such candidates are listed as skipped with "protected: instance (<path>)", also in `gc --preview`.
 */
export const PROTECTED_INSTANCE = 'protected: instance';

const real = (target: string): string => { try { return fs.realpathSync(target); } catch { return path.resolve(target); } };
const inside = (child: string, parent: string): boolean => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`);

/** The install folder of an agentctl command line (`…/bin/agentctl.ts`, `…/dist/bin/agentctl.js`), or undefined. */
export function installOf(args: string): string | undefined {
  const script = args.split(/\s+/).find(word => /(?:^|\/)bin\/agentctl\.(?:ts|js|mjs)$/.test(word));
  if (!script || !path.isAbsolute(script)) return undefined;
  const bin = path.dirname(script), parent = path.dirname(bin);
  return path.basename(parent) === 'dist' ? path.dirname(parent) : parent;
}

/** The working directories and installs of the running agentctl processes (ps + lsof on macOS, /proc on Linux). Bounded; failures add nothing. */
async function runningProcessPaths(ctx: Context): Promise<string[]> {
  const ps = await ctx.runner.exec('ps', ['-axo', 'pid=,args='], { timeoutMs: 5000, readOnly: true }).catch(() => undefined);
  if (!ps || ps.code !== 0) return [];
  const rows = ps.stdout.split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    return m && /agentctl/.test(m[2]!) ? [{ pid: Number(m[1]), args: m[2]! }] : [];
  });
  const paths = rows.flatMap(row => { const dir = installOf(row.args); return dir ? [dir] : []; });
  if (!rows.length) return paths;
  if (process.platform === 'linux') {
    for (const row of rows) { try { paths.push(fs.readlinkSync(`/proc/${row.pid}/cwd`).replace(/ \(deleted\)$/, '')); } catch { /* gone or not ours */ } }
    return paths;
  }
  const lsof = await ctx.runner.exec('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', rows.map(r => r.pid).join(',')], { timeoutMs: 5000, readOnly: true }).catch(() => undefined);
  for (const line of lsof?.stdout.split('\n') ?? []) if (line.startsWith('n/')) paths.push(line.slice(1));
  return paths;
}

/** Every protected root, with the real path of each and of its node_modules (a symlinked node_modules protects its target too). */
export async function protectedInstancePaths(ctx: Context, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Promise<string[]> {
  const roots = [
    stableDir(ctx.config), path.join(home, '.agentctl'), path.join(home, '.agentctl-dev'),
    env.AGENTCTL_STABLE_DIR ?? path.join(home, 'Projects', 'agentctl-stable'),
    packageRoot(), currentDir(),
    ...(ctx.config.gc.protect ?? []),
    ...(ctx.runner.dryRun ? [] : await runningProcessPaths(ctx)),
  ].filter((root): root is string => typeof root === 'string' && root.length > 1 && path.isAbsolute(root));
  const all = new Set<string>();
  for (const root of roots) {
    all.add(path.resolve(root));
    all.add(real(root));
    const modules = path.join(root, 'node_modules');
    if (fs.existsSync(modules)) all.add(real(modules));
  }
  all.delete(path.parse(home).root);
  all.delete(home);
  return [...all];
}

/** The protected root a local gc target would remove (the target is the root or contains it), or undefined. Targets inside a root (the
 * node_modules store and the cache under AGENTCTL_HOME) stay candidates: removing them never removes the root. */
export function protectedRoot(target: string, roots: readonly string[]): string | undefined {
  const t = path.resolve(target), r = real(target);
  return roots.find(root => inside(root, t) || inside(root, r));
}

/** Move every local candidate that touches a protected root from the items to the skipped list. */
export function protectInstances(items: GcItem[], skipped: GcSkip[], roots: readonly string[]): GcItem[] {
  return items.filter(item => {
    if (item.host || item.kind === 'branch') return true;
    const root = protectedRoot(item.target, roots);
    if (!root) return true;
    skipped.push({ task: item.task, kind: item.kind, target: item.target, bytes: item.bytes, reason: `${PROTECTED_INSTANCE} (${root})`, ...(item.cohort ? { cohort: item.cohort } : {}) });
    return false;
  });
}
