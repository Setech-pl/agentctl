import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { useScratch } from './helpers.ts';

const scratch = useScratch();
const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/*
 * BOARDHANG0325-CWD (prod 10.12): `agentctl board` started in a removed worktree crashed at startup with "ENOENT: process.cwd failed ...
 * uv_cwd" from node_modules/stack-utils/index.js:6 (Ink's error overview reads the cwd while the module loads). The child below deletes its
 * own cwd, runs the real bin and then loads stack-utils, as the board's lazy Ink import does.
 */
it('BOARDHANG0325-CWD: from a deleted cwd the bin moves to $HOME with one notice line, and Ink\'s stack-utils still loads', () => {
  const home = scratch.sub('home');
  const doomed = path.join(scratch.dir, 'removed-worktree');
  const child = path.join(scratch.dir, 'deleted-cwd-child.mjs');
  fs.writeFileSync(child, [
    "import fs from 'node:fs';",
    `fs.mkdirSync(${JSON.stringify(doomed)}); process.chdir(${JSON.stringify(doomed)}); fs.rmdirSync(${JSON.stringify(doomed)});`,
    `process.argv = [process.argv[0], ${JSON.stringify(path.join(repo, 'bin', 'agentctl.ts'))}, '--version'];`,
    `await import(${JSON.stringify(pathToFileURL(path.join(repo, 'bin', 'agentctl.ts')).href)});`,
    `await import(${JSON.stringify(pathToFileURL(path.join(repo, 'node_modules', 'stack-utils', 'index.js')).href)});`,
    "process.stdout.write(`cwd ${process.cwd()}\\n`);",
  ].join('\n'));
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', child], { cwd: scratch.dir, encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.doesNotMatch(r.stderr, /uv_cwd|process\.cwd failed/, r.stderr);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stderr.trim().split('\n'), [`agentctl: the current directory no longer exists (removed worktree?) – running from ${fs.realpathSync(home)}`]);
  assert.match(r.stdout, new RegExp(`cwd ${fs.realpathSync(home)}\\n$`));
});

it('BOARDHANG0325-CWD: a process with a cwd is left alone and says nothing', async () => {
  // Imported here: the release before the fix has no such module, and the scenario above must still run there.
  const { leaveDeletedCwd } = await import('../src/core/cwd-guard.ts');
  const lines: string[] = [];
  let moved = false;
  assert.equal(leaveDeletedCwd('/home/x', l => lines.push(l), { cwd: () => '/work', chdir: () => { moved = true; } }), false);
  assert.deepEqual(lines, []);
  assert.equal(moved, false);
});
