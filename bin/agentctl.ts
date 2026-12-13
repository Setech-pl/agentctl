#!/usr/bin/env -S node --experimental-strip-types --no-warnings
import os from 'node:os';
import { leaveDeletedCwd } from '../src/core/cwd-guard.ts';

// BOARDHANG0325-CWD: a deleted cwd is left before any module that asks for it loads (the CLI is imported below, not hoisted).
leaveDeletedCwd(process.env.HOME || os.homedir(), (line) => process.stderr.write(line));
const { main } = await import('../src/cli.ts');

// "agentctl status | head": the reader going away is not an error.
process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EPIPE') process.exit(0);
  throw e;
});

process.exitCode = await main(process.argv.slice(2));
