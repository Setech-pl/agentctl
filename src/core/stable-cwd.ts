import fs from 'node:fs';
import path from 'node:path';
import type { GlobalConfig } from './config.ts';

/**
 * WATCHCWD0279 (prod 03.12: "current directory no longer exists (removed by gc?)" failed three PC starts and a cohort queue): watch, its
 * supervised workers, its auto-restart after exit 75 and the tmux windows it opens work in AGENTCTL_HOME, never in the directory of the
 * caller or of the original launch. Every tick pins it again, so a directory removed under a running watch heals at the next tick.
 */
export const stableDir = (config: Pick<GlobalConfig, 'path'>): string => path.dirname(config.path);

export interface CwdOps { cwd(): string; chdir(dir: string): void; mkdir(dir: string): void }
export const REAL_CWD: CwdOps = { cwd: () => process.cwd(), chdir: dir => process.chdir(dir), mkdir: dir => fs.mkdirSync(dir, { recursive: true }) };

/** The current directory, or undefined when it was removed. */
export function currentDir(ops: CwdOps = REAL_CWD): string | undefined {
  try { return ops.cwd(); } catch { return undefined; }
}

/** Move into AGENTCTL_HOME unless already there; returns the note for the watch log when it moved away from a removed directory. */
export function enterStableDir(config: Pick<GlobalConfig, 'path'>, ops: CwdOps = REAL_CWD): string | undefined {
  const target = stableDir(config), current = currentDir(ops);
  if (current === target) return undefined;
  ops.mkdir(target);
  ops.chdir(target);
  return current === undefined ? `working directory was removed; watch moved to ${target}` : undefined;
}

/** The directory for the tmux windows agentctl opens (watch, board): AGENTCTL_HOME, created when missing. */
export function windowDir(config: Pick<GlobalConfig, 'path'>, ops: CwdOps = REAL_CWD): string {
  const dir = stableDir(config);
  ops.mkdir(dir);
  return dir;
}
