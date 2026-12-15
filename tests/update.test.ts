import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { REPO_ROOT, useScratch } from './helpers.ts';

const scratch = useScratch();
const SCRIPT = path.join(REPO_ROOT, 'bin', 'agentctl-update');
const PREVIOUS = '0123456789012345678901234567890123456789';
const CANDIDATE = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd';
const TAG_OBJECT = 'fedcbafedcbafedcbafedcbafedcbafedcbafedc';
const FETCH = 'fetch --prune --no-tags origin +refs/heads/*:refs/remotes/origin/* +refs/tags/*:refs/agentctl/origin-tags/*';

interface UpdateFixture {
  localBranches?: string[];
  divergentTag?: boolean;
  remoteBranches?: string[];
  requiredOnly?: boolean;
  stableExists?: boolean;
  dirty?: boolean;
  windows?: string;
  doctorRc?: number;
  healthRc?: number;
  advancing?: boolean;
  slowRestart?: boolean;
  watchVerdict?: 'dead' | 'stale';
  legacyHealth?: boolean;
  /** DISKHEALTH0331: ms after which the snapshot has its first disk reading; -1 = never. */
  diskAfterMs?: number;
  mutateConfig?: boolean;
  backups?: boolean;
  script?: string;
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Every mocked command that was called, one line each. */
  calls: string[];
}

/**
 * Run the script with fake git, npm and tmux in front of PATH: they only log their arguments (and fake a few answers),
 * so no real git, npm or tmux is involved. A `worktree add` creates the stable dir with a fake bin/agentctl.ts.
 */
function runUpdate(name: string, args: string[], env: Record<string, string> = {}, opts: UpdateFixture = {}): Run & { dir: string; stable: string } {
  const dir = scratch.sub(name);
  const bin = path.join(dir, 'fakebin');
  const log = path.join(dir, 'calls.log');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const stable = path.join(dir, 'stable');
  const config = path.join(dir, 'home/.agentctl/config.yaml');
  const fakeAgentctl = `#!/bin/sh
echo "agentctl $*" >> "${log}"
case "$1" in
  doctor) case "$2" in --help) ${opts.requiredOnly ? 'echo "  --required-only  exit non-zero only for required checks"' : ':'}; exit 0 ;; --required-only) echo "WARNING: optional checks failed (project links)"; exit 0 ;; esac; exit ${opts.doctorRc ?? 0} ;;
  watch) : > "${dir}/watch-launched" ;;
  upgrade-health)
    ${opts.mutateConfig ? `printf 'changed by candidate\n' > "${config}"` : ':'}
    ${opts.healthRc ? 'echo "watch snapshot stale" >&2' : ':'}
    exit ${opts.healthRc ?? 0} ;;
esac
exit 0
`;
  const write = (file: string, text: string): void => {
    fs.writeFileSync(file, text);
    fs.chmodSync(file, 0o755);
  };
  write(
    path.join(bin, 'git'),
    `#!/bin/sh
echo "git $*" >> ${log}
case "$*" in
  *"fetch --prune --no-tags origin "*) : > "${dir}/pruned" ;;
  *"fetch --prune --tags origin "*) ${opts.divergentTag ? 'echo "would clobber existing tag" >&2; exit 1' : ':'}; : > "${dir}/pruned" ;;
  *"worktree add"*.backup.*/tree*) mkdir -p "$6" ;;
  *"worktree add"*) mkdir -p "$6/dist/bin"; cp "${dir}/fake-agentctl" "$6/dist/bin/agentctl.js"; cp "${dir}/fake-package.json" "$6/package.json"; ln -s "${dir}/fake-core" "$6/dist/src" ;;
  *"status --porcelain"*) ${opts.dirty ? 'echo " M src/cli.ts"' : 'true'} ;;
  *"checkout "*) case "$*" in *"checkout --detach "*) true ;; *) echo "already used by worktree" >&2; exit 128 ;; esac ;;
  *"show-ref --verify --hash refs/remotes/origin/"*)
    for a; do r="$a"; done
    if [ ! -e "${dir}/pruned" ]; then
      case "$r" in */gone) echo "${PREVIOUS}"; exit 0 ;; *) exit 1 ;; esac
    fi
    case " ${(opts.remoteBranches ?? ['main']).join(' ')} " in
      *" \${r#refs/remotes/origin/} "*) echo "${CANDIDATE}"; exit 0 ;;
      *) exit 1 ;;
    esac ;;
  *"show-ref --verify --hash refs/agentctl/origin-tags/"*)
    case "$*" in *"/v0.27.2"|*"/v1.2") echo "${TAG_OBJECT}"; exit 0 ;; *) exit 1 ;; esac ;;
  *"rev-parse --disambiguate=${CANDIDATE}"*) echo "${CANDIDATE}" ;;
  *"rev-parse --verify --quiet --end-of-options "*) echo "${CANDIDATE}" ;;
  *"log -1"*) echo "abc1234 Some commit title" ;;
  *"rev-parse --verify --quiet "*)
    for a; do r="$a"; done
    case "$r" in
      'origin/main^{commit}'|'v0.27.2^{commit}'|${CANDIDATE}'^{commit}') echo "${CANDIDATE}"; exit 0 ;;
    esac
    case " ${(opts.localBranches ?? []).join(' ')} " in
      *" \${r%\^\{commit\}} "*) echo "${PREVIOUS}"; exit 0 ;;
    esac
    exit 1 ;;
  *"rev-parse HEAD"*) echo "${PREVIOUS}" ;;
esac
exit 0
`,
  );
  write(path.join(bin, 'npm'), `#!/bin/sh\necho "npm $* (cwd $(pwd -P))" >> ${log}\nexit 0\n`);
  write(
    path.join(bin, 'tmux'),
    `#!/bin/sh
case "$1" in
  has-session) echo "tmux has-session" >> ${log}; exit 0 ;;
  list-windows) case \"$*\" in *\"$(printf '\\t')\"*) ;; *) exit 1 ;; esac; printf '${opts.windows ?? 'watch\\nnc-1\\n'}' ; exit 0 ;;
  *) echo "tmux $*" >> ${log} ;;
esac
exit 0
`,
  );
  write(path.join(dir, 'fake-agentctl'), fakeAgentctl);
  const fakeCore = path.join(dir, 'fake-core/core');
  fs.mkdirSync(fakeCore, {recursive: true});
  fs.copyFileSync(path.join(REPO_ROOT, 'tests/fixtures/update-health.mjs'), path.join(dir, 'update-health.mjs'));
  for (const mod of ['config', 'context', 'runner', 'version', 'watch-snapshot', 'canary', 'queue']) {
    fs.symlinkSync('../../update-health.mjs', path.join(fakeCore, mod + '.js'));
  }
  if (!opts.legacyHealth) fs.symlinkSync('../../update-health.mjs', path.join(fakeCore, 'watch-health.js'));
  fs.writeFileSync(path.join(dir, 'health-options.json'), JSON.stringify(opts));
  fs.writeFileSync(path.join(dir, 'fake-package.json'), '{"version":"0.27.2"}');
  fs.mkdirSync(path.dirname(config), {recursive: true});
  fs.writeFileSync(config, 'original config\n');
  if (opts.stableExists) {
    fs.mkdirSync(path.join(stable, 'dist', 'bin'), { recursive: true });
    write(path.join(stable, 'dist', 'bin', 'agentctl.js'), fakeAgentctl);
    fs.symlinkSync(path.join(dir, 'fake-core'), path.join(stable, 'dist/src'));
    fs.copyFileSync(path.join(dir, 'fake-package.json'), path.join(stable, 'package.json'));
  }
  if (opts.backups) {
    for (let i = 1; i <= 5; i++) {
      const root = stable + '.backup.' + String(i).padStart(8, '0');
      fs.mkdirSync(path.join(root, 'tree'), {recursive: true});
      fs.writeFileSync(path.join(root, 'stable-path'), stable + '\n');
      fs.utimesSync(root, i, i);
    }
    fs.symlinkSync(path.basename(stable) + '.backup.00000001/tree', stable + '.previous');
    const foreign = stable + '.backup.foreign1';
    fs.mkdirSync(path.join(foreign, 'tree'), {recursive: true});
    fs.writeFileSync(path.join(foreign, 'stable-path'), 'another checkout\n');
  }
  const r = spawnSync('bash', [opts.script ?? SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: path.join(dir, 'home'), AGENTCTL_REPO: path.join(dir, 'repo'), AGENTCTL_STABLE_DIR: stable, ...env },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, calls, dir, stable };
}

describe('agentctl-update: paths', () => {
  it('existing stable worktree updates without claiming a branch already occupied elsewhere', () => {
    const r = runUpdate('occupied-worktree', ['--no-watch', '--no-link'], {}, { stableExists: true });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.calls.some((c) => c.endsWith('checkout --detach ' + CANDIDATE)));
  });
  it('UPDATEREF0291: a divergent local branch deploys the fetched remote SHA', () => {
    const run = runUpdate('divergent', ['--no-watch', '--no-link', '--ref', 'pilot-fixes'], {},
      {localBranches: ['pilot-fixes'], remoteBranches: ['pilot-fixes']});
    assert.equal(run.code, 0, run.stderr);
    assert.ok(run.calls.includes(`git -C ${run.dir}/repo worktree add --detach ${run.stable} ${CANDIDATE}`));
  });

  it('UPDATEREF0304: resolves remote-only branches and tags and accepts positional refs', () => {
    const args = ['--no-watch', '--no-link'];
    for (const [name, ref] of [
      ['remote-only', ['--ref', 'pilot-fixes']],
      ['positional-branch', ['pilot-fixes']],
      ['bare-sha', [CANDIDATE]],
      ['tag', ['--ref', 'v1.2']],
    ] as const) {
      const run = runUpdate(name, [...args, ...ref], {}, {remoteBranches: ['pilot-fixes']});
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, new RegExp(`^ref resolved to ${CANDIDATE}$`, 'm'));
      assert.ok(run.calls[0]?.endsWith(FETCH));
      assert.ok(run.calls.includes(`git -C ${run.dir}/repo worktree add --detach ${run.stable} ${CANDIDATE}`));
    }
  });

  it('UPDATETAG02713: a divergent local tag cannot block the pinned origin tag', () => {
    const run = runUpdate('divergent-tag', ['--no-watch', '--no-link', '--ref', 'v0.27.2'], {}, {divergentTag: true});
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, new RegExp(`^ref resolved to ${CANDIDATE}$`, 'm'));
    assert.ok(run.calls.includes(`git -C ${run.dir}/repo worktree add --detach ${run.stable} ${CANDIDATE}`));
  });

  it('UPDATEREF0304: pruning rejects a deleted branch even with a same-named local branch', () => {
    const args = ['--no-watch', '--no-link'];
    const deleted = runUpdate('deleted', [...args, '--ref', 'gone'], {}, {localBranches: ['gone'], stableExists: true});
    assert.equal(deleted.code, 1, deleted.stdout);
    assert.match(deleted.stderr, /ref gone not found on origin/);
    assert.ok(!deleted.calls.some(call => /worktree add|checkout|^npm /.test(call)));
    const unknownSha = runUpdate('unknown-sha', [...args, 'a'.repeat(40)]);
    assert.equal(unknownSha.code, 1);
    assert.equal(fs.existsSync(unknownSha.stable), false);
  });

  it('0173-10: restarts renamed watch and board through role-aware CLI commands', () => {
    const r = runUpdate('renamed-watch', ['--no-link'], {}, { windows: '@7\\tchanged title\\twatch\\n@8\\tother\\tboard\\n' });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.calls.includes('agentctl watch --tmux --restart'), r.calls.join('\n'));
    assert.ok(r.calls.includes('agentctl board --tmux --restart'), r.calls.join('\n'));
    assert.ok(!r.calls.includes('tmux kill-window -t @8'));
  });

  it('uses AGENTCTL_REPO and AGENTCTL_STABLE_DIR, and defaults the ref to origin/main', () => {
    const r = runUpdate('up1', ['--dry-run']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^repo:   ${r.dir}/repo$`, 'm'));
    assert.match(r.stdout, new RegExp(`^stable: ${r.stable}$`, 'm'));
    assert.match(r.stdout, /^ref:    origin\/main$/m);
  });

  it('defaults the stable copy to ~/Projects/agentctl-stable', () => {
    const r = runUpdate('up2', ['--dry-run'], { AGENTCTL_STABLE_DIR: '' });
    assert.equal(r.code, 0, r.stderr);
    // an empty variable counts as unset only for ${VAR:-}; the script uses ${VAR:-default}
    assert.match(r.stdout, new RegExp(`^stable: ${r.dir}/home/Projects/agentctl-stable$`, 'm'));
  });

  it('without AGENTCTL_REPO the repo is the parent of the script directory, symlinks resolved', () => {
    const dir = scratch.sub('up3');
    const real = path.join(dir, 'checkout', 'bin');
    fs.mkdirSync(real, { recursive: true });
    fs.mkdirSync(path.join(real, '..', '.git'));
    fs.copyFileSync(SCRIPT, path.join(real, 'agentctl-update'));
    fs.mkdirSync(path.join(dir, 'global'), { recursive: true });
    fs.symlinkSync(path.join(real, 'agentctl-update'), path.join(dir, 'global', 'agentctl-update'));
    const viaLink = runUpdate('up3b', ['--dry-run'], { AGENTCTL_REPO: '' }, { script: path.join(dir, 'global', 'agentctl-update') });
    assert.equal(viaLink.code, 0, viaLink.stderr);
    assert.match(viaLink.stdout, new RegExp(`^repo:   ${fs.realpathSync(path.join(dir, 'checkout'))}$`, 'm'));
  });

  it('--ref and --ref=<ref> choose what is installed; --help and unknown flags', () => {
    assert.match(runUpdate('up4', ['--dry-run', '--ref', 'pilot-fixes']).stdout, /^ref:    pilot-fixes$/m);
    assert.match(runUpdate('up4b', ['--dry-run', '--ref=v1.2']).stdout, /worktree add --detach \S+ candidate-sha$/m);
    const help = runUpdate('up4c', ['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /--ref <ref>/);
    assert.deepEqual(help.calls, []);
    const bad = runUpdate('up4d', ['--nope']);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /unknown argument: --nope/);
  });
});

describe('agentctl-update: --dry-run', () => {
  it('prints every command, runs none (no git/npm/tmux call is made), and quotes the tmux target', () => {
    const r = runUpdate('dr1', ['--dry-run']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.calls, [], 'the mocks were not called');
    const lines = r.stdout.split('\n').filter((l) => l.startsWith('+ '));
    assert.deepEqual(lines, [
      `+ git -C ${r.dir}/repo ${FETCH.replaceAll('*', '\\*')}`,
      `+ git -C ${r.dir}/repo show-ref --verify --hash refs/remotes/origin/main`,
      `+ git -C ${r.dir}/repo worktree add --detach ${r.stable} candidate-sha`,
      `+ (cd ${r.stable} && npm ci)`,
      `+ (cd ${r.stable} && npm run build)`,
      `+ (cd ${r.stable} && npm link)`,
      `+ ${r.stable}/dist/bin/agentctl.js doctor`,
      `+ ${r.stable}/dist/bin/agentctl.js watch --tmux --restart`,
      `+ ${r.stable}/dist/bin/agentctl.js mcp check`,
    ]);
    assert.equal(fs.existsSync(r.stable), false);
    assert.match(r.stdout, /^watch restarted: yes \(dry run: would be\)$/m);
  });

  it('UPDATEDRY0296: the branch lookup of --ref <branch> is printed, not run', () => {
    const r = runUpdate('dr-ref', ['--dry-run', '--no-watch', '--ref', 'pilot-fixes'], {}, { remoteBranches: ['main', 'pilot-fixes'] });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.calls, [], 'the mocks were not called');
    assert.ok(r.stdout.includes(`+ git -C ${r.dir}/repo show-ref --verify --hash refs/remotes/origin/pilot-fixes`));
    assert.match(r.stdout, /^Would resolve pilot-fixes to a commit SHA after fetching origin\.$/m);
    assert.doesNotMatch(r.stdout, /^ref resolved to/m);
  });

  it('an existing stable copy gets a checkout --detach, not a worktree add', () => {
    const r = runUpdate('dr2', ['--dry-run', '--ref', 'abc'], {}, { stableExists: true });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^\\+ git -C ${r.stable} checkout --detach candidate-sha$`, 'm'));
    assert.doesNotMatch(r.stdout, /worktree add/);
    assert.deepEqual(r.calls, []);
  });

  it('--no-watch and --no-link drop their steps; the default starts a missing watcher', () => {
    const r = runUpdate('dr3', ['--dry-run', '--no-watch', '--no-link']);
    assert.doesNotMatch(r.stdout, /^\+ .*(npm link|kill-window|watch --tmux)/m);
    assert.match(r.stdout, /--no-link: npm link skipped/);
    assert.match(r.stdout, /^watch restarted: no \(--no-watch\)$/m);
    const noWindow = runUpdate('dr3b', ['--dry-run'], {}, { windows: 'nc-1\\n' });
    assert.doesNotMatch(noWindow.stdout, /kill-window/);
    assert.match(noWindow.stdout, /^watch restarted: yes \(dry run: would be\)$/m);
  });
});

describe('agentctl-update: a real run against mocked git, npm and tmux', () => {
  it('first install: fetch, worktree add --detach, npm ci, npm link, doctor, restarts only the watch window', () => {
    const r = runUpdate('rn1', []);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(
      r.calls.filter((c) => !c.includes(' log -1 ')),
      [
        `git -C ${r.dir}/repo ${FETCH}`,
        `git -C ${r.dir}/repo show-ref --verify --hash refs/remotes/origin/main`,
        `git -C ${r.dir}/repo rev-parse --verify --quiet --end-of-options ${CANDIDATE}^{commit}`,
        'tmux has-session',
        `git -C ${r.dir}/repo worktree add --detach ${r.stable} ${CANDIDATE}`,
        `npm ci (cwd ${fs.realpathSync(r.stable)})`,
        `npm run build (cwd ${fs.realpathSync(r.stable)})`,
        `npm link (cwd ${fs.realpathSync(r.stable)})`,
        'agentctl doctor --help',
        'agentctl doctor',
        'agentctl watch --tmux --restart',
        'agentctl upgrade-health fixture',
        'canary status',
        'canary queue_list',
        'canary board',
        'canary admission',
        'agentctl mcp check',
      ],
    );
    assert.match(r.stdout, /^previous: \(none\)$/m);
    assert.match(r.stdout, /^new:      abc1234 Some commit title$/m);
    assert.match(r.stdout, /^watch restarted: yes$/m);
  });

  it('refuses a stable copy with local changes and does nothing to it', () => {
    const r = runUpdate('rn2', [], {}, { stableExists: true, dirty: true });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /has local changes; refusing to touch it/);
    assert.ok(!r.calls.some((c) => c.includes('checkout') || c.startsWith('npm') || c.startsWith('tmux')), r.calls.join('\n'));
  });

  it('a clean existing copy: checkout --detach <ref>; --no-watch leaves tmux alone', () => {
    const r = runUpdate('rn3', ['--no-watch', '--no-link', '--ref', 'pilot-fixes'], {}, { stableExists: true, remoteBranches: ['pilot-fixes'] });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.calls.includes(`git -C ${r.stable} checkout --detach ${CANDIDATE}`));
    assert.ok(r.calls.some((c) => c.startsWith('npm ci')));
    assert.ok(!r.calls.some((c) => c.startsWith('npm link') || c.startsWith('tmux')));
  });

  it('UPDATE0278-REF: a ref missing on origin after fetch fails early with "push it first", before any checkout or npm step', () => {
    const r = runUpdate('ref0278', ['--ref', 'origin/rel-0.27.8'], {}, { stableExists: true });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /ref origin\/rel-0\.27\.8 not found on origin – push it first/);
    assert.ok(!r.calls.some((c) => /checkout|worktree add|^npm /.test(c)), r.calls.join('\n'));
  });
  it('UPDATE0278-LINKS: a failing optional project-link check warns and does not roll the update back', () => {
    const r = runUpdate('links0278', [], {}, { stableExists: true, doctorRc: 1, requiredOnly: true });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.calls.includes('agentctl doctor --required-only'), r.calls.join('\n'));
    assert.doesNotMatch(r.stderr, /restored previous stable copy/);
  });
  it('a failing doctor gives a non-zero exit code and leaves the old watcher running', () => {
    const r = runUpdate('rn4', [], {}, { stableExists: true, doctorRc: 1 });
    assert.equal(r.code, 1);
    assert.ok(!r.calls.some((c) => c.startsWith('tmux kill-window')), r.calls.join('\n'));
    assert.match(r.stderr, /agentctl doctor failed.*\nagentctl-update: restored previous stable copy/);
  });
});

describe('agentctl-update: release safety', () => {
  it('UPDATEHEALTH0304: a stalled watch restores the previous SHA and config, restarts both roles, and notifies the owner', () => {
    const windows = '@7\twatch\twatch\n@8\tboard\tboard\n';
    const run = runUpdate('auto-rollback', ['--ref', 'v0.27.2', '--no-link'], {}, {stableExists: true, healthRc: 1, mutateConfig: true, windows});
    assert.equal(run.code, 1);
    assert.match(run.stderr, /watch stalled or remained unhealthy: no complete snapshot: watch snapshot stale/);
    assert.equal(fs.readFileSync(path.join(run.dir, 'health-elapsed'), 'utf8'), '179000');
    assert.match(run.stderr, /restored previous stable copy/);
    assert.equal(fs.readFileSync(path.join(run.dir, 'home/.agentctl/config.yaml'), 'utf8'), 'original config\n');
    assert.equal(run.calls.filter(c => c === 'agentctl watch --tmux --restart').length, 2);
    assert.equal(run.calls.filter(c => c === 'agentctl board --tmux --restart').length, 2);
    assert.ok(run.calls.some(c => c === `git -C ${run.stable} checkout --detach ${PREVIOUS}`));
    assert.ok(run.calls.some(c => c.startsWith('agentctl wall post agentctl --kind info --to owner')));
  });

  it('UPDATEHEALTH0304: the post-restart window extends only while ticks advance, up to 5 minutes', () => {
    const slow = runUpdate('slow-watch', ['--no-link'], {}, {advancing: true, slowRestart: true});
    assert.equal(slow.code, 0, slow.stderr);
    assert.equal(fs.readFileSync(path.join(slow.dir, 'health-elapsed'), 'utf8'), '210000');
    assert.ok(slow.calls.indexOf('agentctl upgrade-health fixture') > slow.calls.indexOf('agentctl watch --tmux --restart'));
    assert.ok(slow.calls.includes('canary admission'));
    const capped = runUpdate('capped-watch', ['--no-link'], {}, {advancing: true, healthRc: 1});
    assert.equal(capped.code, 1);
    assert.equal(fs.readFileSync(path.join(capped.dir, 'health-elapsed'), 'utf8'), '299000');
  });

  it('UPDATEVERDICT02713: the shared restart verdict controls post-update health', () => {
    const dead = runUpdate('verdict-dead', ['--no-link'], {}, {stableExists: true, watchVerdict: 'dead'});
    assert.equal(dead.code, 1, dead.stdout);
    assert.match(dead.stderr, /candidate watch health requests restart/);
    assert.match(dead.stderr, /restored previous stable copy/);
    assert.ok(!dead.calls.includes('canary admission'));

    const stale = runUpdate('verdict-stale', ['--no-link'], {}, {slowRestart: true, watchVerdict: 'stale'});
    assert.equal(stale.code, 0, stale.stderr);
    assert.ok(stale.calls.includes('canary admission'));

    const legacy = runUpdate('verdict-legacy', ['--no-link'], {}, {legacyHealth: true});
    assert.equal(legacy.code, 0, legacy.stderr);
    assert.ok(legacy.calls.includes('canary admission'));
  });

  it('DISKHEALTH0331: the health check waits for the first real disk reading instead of failing on the placeholder', () => {
    const late = runUpdate('disk-late', ['--no-link'], {}, {diskAfterMs: 20_000});
    assert.equal(late.code, 0, late.stderr);
    assert.ok(late.calls.includes('canary board'));
    assert.ok(late.calls.includes('canary admission'));
    assert.ok(Number(fs.readFileSync(path.join(late.dir, 'health-elapsed'), 'utf8')) >= 20_000, 'the check kept reading until the disk was measured');
    const never = runUpdate('disk-never', ['--no-link'], {}, {stableExists: true, diskAfterMs: -1});
    assert.equal(never.code, 1);
    assert.match(never.stderr, /watch stalled or remained unhealthy: watch has not published its first disk reading yet \(unknown\)/);
    assert.doesNotMatch(never.stderr, /regular expression/);
  });

  it('UPDATEBACKUP0304: rotates marked backups while preserving the newest three and the relative .previous target', () => {
    const args = ['--no-link', '--no-watch'];
    const preview = runUpdate('backup-preview', [...args, '--dry-run'], {}, {backups: true, stableExists: true});
    assert.equal(preview.code, 0, preview.stderr);
    assert.deepEqual(preview.calls, []);
    assert.deepEqual(preview.stdout.split('\n').filter(line => line.startsWith('Would remove backup:')),
      ['00000001', '00000002', '00000003'].map(suffix => `Would remove backup: ${preview.stable}.backup.${suffix}`));
    assert.ok(fs.existsSync(preview.stable + '.backup.00000002'));
    const run = runUpdate('backup-rotate', args, {}, {backups: true});
    assert.equal(run.code, 0, run.stderr);
    assert.ok(!fs.existsSync(run.stable + '.backup.00000002'));
    for (const suffix of ['00000001', '00000003', '00000004', '00000005', 'foreign1']) {
      assert.ok(fs.existsSync(run.stable + '.backup.' + suffix), suffix);
    }
    assert.ok(fs.existsSync(run.stable + '.previous'));
    const replaced = runUpdate('backup-replace', args, {}, {backups: true, stableExists: true});
    assert.equal(replaced.code, 0, replaced.stderr);
    for (const suffix of ['00000001', '00000002', '00000003']) {
      assert.ok(!fs.existsSync(replaced.stable + '.backup.' + suffix), suffix);
    }
    assert.ok(fs.existsSync(replaced.stable + '.previous'));
    assert.equal(fs.readdirSync(replaced.dir).filter(name => /^stable\.backup\.(?!foreign1)/.test(name)).length, 3);
  });

  it('--no-rollback leaves the failed candidate in place and reports its retained backup', () => {
    const run = runUpdate('no-rollback', ['--no-link', '--no-rollback'], {}, {stableExists: true, healthRc: 1, mutateConfig: true});
    assert.equal(run.code, 1);
    assert.match(run.stderr, /--no-rollback; retained backup:/);
    assert.equal(fs.readFileSync(path.join(run.dir, 'home/.agentctl/config.yaml'), 'utf8'), 'changed by candidate\n');
    assert.equal(run.calls.filter(c => c === 'agentctl watch --tmux --restart').length, 1);
  });

  it('after a successful upgrade the previous detached copy and config remain available', () => {
    const run = runUpdate('backup-kept', ['--no-link'], {}, {stableExists: true});
    assert.equal(run.code, 0, run.stderr);
    const previous = fs.readlinkSync(run.stable + '.previous');
    assert.ok(fs.existsSync(path.join(previous, 'dist/bin/agentctl.js')));
    assert.equal(fs.readFileSync(path.join(previous, '../config.yaml'), 'utf8'), 'original config\n');
  });
});

describe('agentctl-update: packaging', () => {
  it('is executable, strict bash, and listed in package.json bin', () => {
    assert.ok(fs.statSync(SCRIPT).mode & 0o111, 'executable');
    const text = fs.readFileSync(SCRIPT, 'utf8');
    assert.match(text, /^#!\/usr\/bin\/env bash\n/);
    assert.match(text, /^set -euo pipefail$/m);
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { bin: Record<string, string> };
    assert.equal(pkg.bin['agentctl-update'], 'bin/agentctl-update');
    assert.equal(pkg.bin['agentctl'], 'dist/bin/agentctl.js');
  });
});


describe('agentctl-update: npm installation', () => {
  function packaged(name: string): string {
    const root = scratch.sub(name);
    fs.mkdirSync(path.join(root, 'bin'));
    const script = path.join(root, 'bin/agentctl-update');
    fs.copyFileSync(SCRIPT, script);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@setech-pl/agentctl' }));
    return script;
  }
  it('uses npm metadata and never invokes git or tmux in npm mode', () => {
    const r = runUpdate('npm-run', [], { AGENTCTL_REPO: '' }, { script: packaged('npm-package') });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.calls.length, 1);
    assert.match(r.calls[0]!, /^npm install -g @setech-pl\/agentctl@latest /);
  });
  it('npm dry run prints the update but invokes no npm; clone flags are rejected', () => {
    const script = packaged('npm-dry-package');
    const r = runUpdate('npm-dry', ['--dry-run'], { AGENTCTL_REPO: '' }, { script });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.calls, []);
    assert.match(r.stdout, /npm install -g @setech-pl\/agentctl@latest/);
    const bad = runUpdate('npm-bad', ['--ref', 'main'], { AGENTCTL_REPO: '' }, { script });
    assert.equal(bad.code, 2);
    assert.deepEqual(bad.calls, []);
  });
});
