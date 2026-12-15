import path from 'node:path';
import type { Runner } from './runner.ts';
import { shellLine, shellQuote } from './util.ts';

/** PROTECT0334: make a script private (0700); the error says why it could not be done. */
export async function protectScript(runner: Runner, file: string, what: string): Promise<void> {
  try { await runner.chmod(file, 0o700); }
  catch (error) { throw new Error(`Cannot protect ${what}: ${file} (${error instanceof Error ? error.message : String(error)})`); }
}

/** Keep environment values in a private file, never in tmux argv or dry-run logs. */
export function launchScript(argv: string[], env: Record<string, string> = {}, lowPriority = false): string {
  const args = [...argv], exports = { ...env };
  // Event commands use stableSelfArgv's /usr/bin/env prefix. Move its values off argv too.
  if (args[0] === '/usr/bin/env') {
    args.shift();
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0] ?? '')) {
      const assignment = args.shift()!, at = assignment.indexOf('=');
      exports[assignment.slice(0, at)] = assignment.slice(at + 1);
    }
  }
  const lines = Object.entries(exports).map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid launch environment key: ${key}`);
    return `export ${key}=${shellQuote(value)}`;
  });
  // BOARDCPU0292: agents and their builds run at nice 10, so watch, the board and the owner's own work keep the CPU first.
  const priority = lowPriority ? '\nrenice -n 10 -p $$ >/dev/null 2>&1 || true' : '';
  return `#!/bin/sh\n${lines.join('\n')}${priority}\nexec ${shellLine(args[0]!, args.slice(1))}\n`;
}

export async function writeLaunchScript(runner: Runner, dir: string, argv: string[], env: Record<string, string>, inheritPath = true, lowPriority = false): Promise<string> {
  const file = path.join(dir, 'start.sh');
  await runner.writeFile(file, launchScript(argv, { ...(!inheritPath || process.env.PATH === undefined ? {} : { PATH: process.env.PATH }), ...env }, lowPriority));
  await protectScript(runner, file, 'launch script');
  return `exec ${shellLine('sh', [file])}`;
}
