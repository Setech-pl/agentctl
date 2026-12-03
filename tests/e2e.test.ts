import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import type { CliDeps } from '../src/cli.ts';
import { EXAMPLE_SPEC, READ_ONLY_EXAMPLE } from '../src/core/example.ts';
import { RecordingRunner } from '../src/core/runner.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { REPO_ROOT, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();
const BIN = path.join(REPO_ROOT, 'bin', 'agentctl.ts');

function agentctl(args: string[], env: Record<string, string>) {
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', BIN, ...args], {
    encoding: 'utf8',
    // CODEX_HOME: never read the real ~/.codex/config.toml (its notify would end up in the output)
    env: { PATH: process.env.PATH ?? '', HOME: path.join(scratch.dir, 'user-home'), CLAUDE_CONFIG_DIR: path.join(scratch.dir, 'claude-home'), CODEX_HOME: path.join(scratch.dir, 'codex-home'), ...env },
    cwd: REPO_ROOT,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('agentctl new --dry-run (the real binary)', () => {
  const root = scratch.sub('e2e');
  const config = makeConfig(root, 'limits: {claude: 5}\nnotify: {events: false}\n');
  const home = path.join(root, 'home');
  const repo = path.join(root, 'no-such-repo');
  const wtDir = path.join(root, 'wt', 'app-nc-1');
  const specFile = path.join(root, 'spec.md');
  fs.writeFileSync(
    specFile,
    `---
task: NC-1
agent: claude
model: opus
effort: high
repos:
  - {path: ${repo}, worktree: ${wtDir}, base: main, branch: nc-1}
env: {NEON_CITY_TASK: NC-1}
---
Line one.
Line two.
---
task: NC-2
agent: codex
model: gpt-6.1-sol
review_of: NC-1
repos:
  - {path: ${repo}, worktree: ${path.join(root, 'wt', 'app-nc-2')}}
---
Review NC-1.
`,
  );

  it('prints every command it would run and executes none of them', () => {
    const r = agentctl(['new', '--dry-run', specFile], { AGENTCTL_HOME: home });
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.split('\n');
    const commands = lines.filter((l) => l && !l.startsWith('#') && !l.includes('@agentctl-role')).map((l) => l.replace(/^(write \S+) \(\d+ bytes\)$/, '$1'));
    assert.deepEqual(commands, [
      `git -C ${repo} branch nc-1 main`,
      `git -C ${repo} worktree add ${wtDir} nc-1`,
      `mkdir -p ${config.stateDir}/nc-1`,
      `write ${config.stateDir}/nc-1/TASK.md`,
      `mkdir -p ${config.cache}/nc-1`,
      `write ${config.stateDir}/nc-1/start.sh`,
      `chmod 0700 ${config.stateDir}/nc-1/start.sh`,
      `tmux new-session -d -s agentctl -n nc-1 -c ${wtDir}`,
      `tmux send-keys -t '=agentctl:nc-1' -l -- 'exec sh ${config.stateDir}/nc-1/start.sh'`,
      'tmux send-keys -t \'=agentctl:nc-1\' Enter',
      'tmux load-buffer -b agentctl-nc-1 -',
      'tmux paste-buffer -p -d -b agentctl-nc-1 -t \'=agentctl:nc-1\'',
      'tmux send-keys -t \'=agentctl:nc-1\' Enter',
      `git -C ${repo} worktree add --detach ${path.join(root, 'wt', 'app-nc-2')}`,
      `mkdir -p ${config.stateDir}/nc-2`,
      `write ${config.stateDir}/nc-2/TASK.md`,
      `mkdir -p ${config.cache}/nc-2`,
      `write ${config.stateDir}/nc-2/start.sh`,
      `chmod 0700 ${config.stateDir}/nc-2/start.sh`,
      `tmux new-window -d -t '=agentctl:' -n nc-2 -c ${path.join(root, 'wt', 'app-nc-2')}`,
      `tmux send-keys -t '=agentctl:nc-2' -l -- 'exec sh ${config.stateDir}/nc-2/start.sh'`,
      'tmux send-keys -t \'=agentctl:nc-2\' Enter',
      'tmux load-buffer -b agentctl-nc-2 -',
      'tmux paste-buffer -p -d -b agentctl-nc-2 -t \'=agentctl:nc-2\'',
      'tmux send-keys -t \'=agentctl:nc-2\' Enter',
    ]);
    assert.ok(lines.includes('#   Model: opus · effort high'), 'the prompt is shown with its header line');

    assert.equal(fs.existsSync(wtDir), false, 'no worktree directory');
    assert.equal(fs.existsSync(path.join(config.cache, 'nc-1')), false, 'no cache directory');
  });

  it('exits non-zero with a short error and hint for an invalid spec', () => {
    const bad = path.join(root, 'bad.md');
    fs.writeFileSync(bad, '---\ntask: nc-1\nagent: gemini\n---\nHi\n');
    const r = agentctl(['new', '--dry-run', bad], { AGENTCTL_HOME: home });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^error: Spec #1 \(nc-1\) is invalid:/);
    assert.match(r.stderr, /hint: Run "agentctl spec example"/);
    assert.equal(r.stdout, '');
  });

  it('rejects a same-agent-and-model review before running anything', () => {
    const f = path.join(root, 'review.md');
    fs.writeFileSync(
      f,
      `---\ntask: NC-1\nagent: claude\nmodel: opus\nrepos:\n  - {path: ${repo}, worktree: ${wtDir}}\n---\nA\n---\ntask: NC-2\nagent: claude\nmodel: opus\nreview_of: NC-1\nrepos:\n  - {path: ${repo}, worktree: ${wtDir}2}\n---\nB\n`,
    );
    const r = agentctl(['new', '--dry-run', f], { AGENTCTL_HOME: home });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /NC-2 reviews NC-1 but uses the same agent and model \(claude, opus\)/);
    assert.equal(r.stdout, '');
  });

  it('reads the spec from stdin with "-"', () => {
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', BIN, 'new', '--dry-run', '-'], {
      encoding: 'utf8',
      input: fs.readFileSync(specFile, 'utf8'),
      env: { PATH: process.env.PATH ?? '', HOME: path.join(scratch.dir, 'user-home'), CLAUDE_CONFIG_DIR: path.join(scratch.dir, 'claude-home'), AGENTCTL_HOME: home, CODEX_HOME: path.join(scratch.dir, 'codex-home') },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /tmux new-session -d -s agentctl -n nc-1/);
  });
});

describe('spec example', () => {
  // The example now has a real link whose target must exist, including in a dry run.
  const exampleHome = path.join(scratch.dir, 'user-home/src/sample-app');
  fs.mkdirSync(exampleHome, { recursive: true });
  fs.writeFileSync(path.join(exampleHome, '.env.local'), 'EXAMPLE=1\n');
  it('prints the example, which parses cleanly and matches the README', () => {
    const r = agentctl(['spec', 'example'], { AGENTCTL_HOME: path.join(scratch.dir, 'none') });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, EXAMPLE_SPEC);
    assert.doesNotMatch(EXAMPLE_SPEC, /neon.city|~\/Projects|marcinkrzetowski/i);
    assert.deepEqual(splitSpecs(EXAMPLE_SPEC)[0]?.header.links, [{ from: '.env.local', to: '~/src/sample-app/.env.local' }]);
    assert.equal(splitSpecs(EXAMPLE_SPEC)[0]?.header.task, 'TASK-42');
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'docs/examples/spec.md'), 'utf8');
    assert.ok(readme.includes(EXAMPLE_SPEC), 'docs/examples/spec.md must contain the example spec verbatim (see src/example.ts)');
  });

  it('READONLY0279: the read-only examples (spec example comment and docs/examples/spec.md) resolve to a detached read-only task', () => {
    const config = makeConfig(path.join(scratch.dir, 'readonly-example'));
    // The commented block of the spec example, uncommented in place of the branch repo and the links.
    const header = EXAMPLE_SPEC.split('---')[1]!;
    const block = header.split('\n').filter(l => /^# (read_only|repos|  - path|    worktree|    base)/.test(l)).map(l => l.slice(2)).join('\n');
    assert.match(block, /^read_only: true\nrepos:\n  - path: ~\/src\/sample-app\n    worktree: \S+\n    base: main$/);
    const fromExample = resolveSpec(splitSpecs(`---\ntask: RO-1\nagent: claude\n${block}\n---\nAudit.`)[0]!, { config, loadProject: () => undefined });
    assert.equal(fromExample.readOnly, true);
    assert.deepEqual(fromExample.links, []);
    assert.ok(fromExample.repos.every(r => !r.branch), 'detached: no branch');
    const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs/examples/spec.md'), 'utf8');
    assert.ok(doc.includes(READ_ONLY_EXAMPLE), 'docs/examples/spec.md has the read-only example verbatim (npm run docs)');
    const audit = READ_ONLY_EXAMPLE;
    const resolved = resolveSpec(splitSpecs(audit!)[0]!, { config, loadProject: () => undefined });
    assert.equal(resolved.readOnly, true);
    assert.throws(() => resolveSpec(splitSpecs(audit!.replace('    base: main', '    base: main\n    branch: audit-7'))[0]!, { config, loadProject: () => undefined }), /read_only requires detached worktrees/);
  });

  it('the example on codex: new --dry-run --agent codex translates claude-opus-5-5/high to gpt-6.1-sol/high', () => {
    const f = path.join(scratch.dir, 'example-codex.md');
    fs.writeFileSync(f, EXAMPLE_SPEC);
    const none = path.join(scratch.dir, 'none');
    const r = agentctl(['new', '--dry-run', '--agent', 'codex', f], { AGENTCTL_HOME: none });
    assert.equal(r.code, 0, r.stderr);
    const commands = r.stdout.split('\n').filter((l) => l && !l.startsWith('#') && !l.includes('@agentctl-role')).map((l) => l.replace(/^(write \S+) \(\d+ bytes\)$/, '$1'));
    assert.ok(commands.some((c) => c.startsWith("tmux send-keys -t '=agentctl:task-42' -l -- 'exec sh ") && c.endsWith("/start.sh'")));
    assert.match(r.stdout, /running codex \(model gpt-6.1-sol, effort high\)/);
    assert.ok(!commands.some((c) => c.includes('claude')));
    assert.ok(r.stdout.includes('#   Model: gpt-6.1-sol · effort high'));
    assert.ok(commands.some((c) => c.startsWith('git -C ') && c.includes('branch task-42-notification-sound')));

    const bad = agentctl(['new', '--dry-run', '--agent', 'gemini', f], { AGENTCTL_HOME: none });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /Allowed choices are claude, codex/);
  });

  it('the example runs through new --dry-run', () => {
    const f = path.join(scratch.dir, 'example.md');
    fs.writeFileSync(f, EXAMPLE_SPEC);
    const r = agentctl(['new', '--dry-run', f], { AGENTCTL_HOME: path.join(scratch.dir, 'none') });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /git -C \S+sample-app branch task-42-notification-sound main/);
  });
});

describe('interrupt --dry-run (the real binary)', () => {
  it('prints the one key it would send', () => {
    const root = scratch.sub('e2e-interrupt');
    const config = makeConfig(root);
    const repo = scratch.sub('e2e-interrupt/app');
    fs.mkdirSync(path.join(config.stateDir, 'nc-1'), { recursive: true });
    fs.writeFileSync(
      path.join(config.stateDir, 'nc-1', 'TASK.md'),
      `---\nagentctl: 1\ntask: NC-1\nwindow: nc-1\nsession: agentctl\nagent: codex\nmodel: default\neffort: high\nrepos: []\nstarted: 2026-10-31T10:00:00.000Z\n---\nGo\n`,
    );
    const r = agentctl(['interrupt', 'NC-1', '--dry-run'], { AGENTCTL_HOME: path.join(root, 'home') });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^tmux send-keys -t '=agentctl:nc-1' Escape$/m);
    void repo;
  });
});

describe('main() with injected dependencies', () => {
  it('status --json works with a mocked tmux and an empty cache', async () => {
    const config = makeConfig(scratch.sub('status-json'));
    const out: string[] = [];
    const deps: CliDeps = {
      stdout: (t) => out.push(t),
      stderr: (t) => out.push(t),
      readStdin: () => '',
      stdinIsTTY: true,
      loadConfig: () => config,
      confirm: undefined,
      makeRunner: () => new RecordingRunner({ dryRun: false }),
      readClipboard: async () => '',
      watchCommand: () => 'agentctl watch',
    };
    assert.equal(await main(['status', '--json'], deps), 0);
    assert.equal(out.join('').trim(), '[]');
    out.length = 0;
    assert.equal(await main(['new'], deps), 1);
    assert.match(out.join(''), /error: no spec given/);
  });
});
