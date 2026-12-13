/*
 * BOARDHANG0325-CWD: started from a deleted folder (a removed worktree), `agentctl board` crashed at startup with "ENOENT: process.cwd
 * failed ... uv_cwd": a dependency of Ink (stack-utils) asks for the cwd while its module loads. The bin calls leaveDeletedCwd() before
 * it loads the CLI, so no module ever sees the missing folder. No imports here: this module must load before anything else.
 */

/** Set when the process started in a deleted folder and moved to the home folder; relative paths are still refused (P68). */
let left: string | undefined;

/** The deleted folder's notice, once the process moved away from it (undefined when the cwd was there). */
export function deletedCwdNotice(): string | undefined { return left; }

/** Moves a process whose cwd was deleted to `home`, saying so in one line; a process with a cwd is left alone. */
export function leaveDeletedCwd(home: string | undefined, write: (line: string) => void, proc: Pick<NodeJS.Process, 'cwd' | 'chdir'> = process): boolean {
  try { proc.cwd(); return false; } catch { /* the folder is gone */ }
  const target = home || '/';
  try { proc.chdir(target); } catch { proc.chdir('/'); }
  left = 'current directory no longer exists (removed by gc?) – cd elsewhere, e.g. cd ~';
  write(`agentctl: the current directory no longer exists (removed worktree?) – running from ${proc.cwd()}\n`);
  return true;
}
