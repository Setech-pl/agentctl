import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { mirrorPerfResults, stagePerfArtifacts } from '../src/core/perf-transfer.ts';
import type { ExecOptions, ExecResult } from '../src/core/runner.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { recordFromSpec } from '../src/core/taskstore.ts';
import { DiskRunner, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();

/** Fake local rsync flavours: what `rsync --version` prints and whether --protect-args is a known option. */
const FLAVOURS = {
  // macOS 15+: /usr/bin/rsync is openrsync.
  openrsync: { version: 'openrsync: protocol version 29\nrsync version 2.6.9 compatible\n', protectArgs: false },
  // The rsync macOS shipped before openrsync.
  'rsync 2.6.9': { version: 'rsync  version 2.6.9  protocol version 29\nCopyright (C) 1996-2006 by Andrew Tridgell, Wayne Davison, and others.\n', protectArgs: false },
  // GNU rsync of Homebrew, Linux and WSL.
  'GNU rsync 3.2.7': { version: 'rsync  version 3.2.7  protocol version 31\nCopyright (C) 1996-2022 by Andrew Tridgell, Wayne Davison, and others.\n', protectArgs: true },
};

function perfWorld(flavour: keyof typeof FLAVOURS) {
  const dir = scratch.sub(flavour.replace(/\W+/g, '-'));
  const config = makeConfig(dir, `hosts:\n  pc: {ssh: owner@fake-wsl, port: 2222, work_dir: /wsl/work, repos: {app: /wsl/app}, providers: [claude, codex], max_total: 2}\nperf: {wait_max: 8m, max_artifact_mb: 1}\n`);
  const transfers: string[][] = [];
  let versionChecks = 0;
  class Transport extends DiskRunner {
    override async exec(cmd: string, argv: string[], _opts: ExecOptions = {}): Promise<ExecResult> {
      if (cmd === 'ssh') return { code: 0, stdout: '', stderr: '' };
      if (cmd !== 'rsync') return { code: 0, stdout: '', stderr: '' };
      if (argv[0] === '--version') versionChecks++;
      if (argv[0] === '--version') return { code: 0, stdout: FLAVOURS[flavour].version, stderr: '' };
      if (!FLAVOURS[flavour].protectArgs && argv.includes('--protect-args')) return { code: 1, stdout: '', stderr: "rsync: unrecognized option `--protect-args'\nusage: rsync [-aDgIlnOoprtVvx] ...\n" };
      transfers.push(argv);
      return { code: 0, stdout: '', stderr: '' };
    }
  }
  const runner = new Transport({ dryRun: false });
  const ctx = new Context(runner, config, () => {});
  const build = path.join(dir, 'build');
  fs.mkdirSync(build);
  fs.writeFileSync(path.join(build, 'dist.js'), 'build');
  const spec = resolveSpec(splitSpecs(`---\ntask: PERF-PC-1\nagent: codex\nhost: pc\nclass: perf\nrepos: []\nartifacts: [{path: "${build}", dest: dist}]\nresults: results\n---\nMeasure.`)[0]!, { config });
  // A WSL work_dir under a Windows profile with a space.
  spec.remoteDir = '/mnt/c/Users/Owner Name/work/.agentctl/perf-pc-1';
  return { ctx, config, runner, spec, transfers, build, versionChecks: () => versionChecks };
}

for (const flavour of ['openrsync', 'rsync 2.6.9'] as const) {
  it(`RSYNCARGS0337: perf artifacts and results go over ${flavour} without --protect-args, with the remote path escaped for the remote shell`, async () => {
    const w = perfWorld(flavour);
    w.spec.remoteCwd = await stagePerfArtifacts(w.ctx, w.spec);
    await mirrorPerfResults(w.ctx, { ...recordFromSpec(w.spec, w.config, w.runner.now()), remoteCwd: w.spec.remoteCwd });
    assert.equal(w.transfers.length, 2);
    assert.ok(w.transfers.every(args => !args.includes('--protect-args') && args.includes('--checksum') && args.includes('--max-size')));
    const escaped = w.spec.remoteCwd.replace(' ', '\\ ');
    assert.equal(w.transfers[0]!.at(-1), `owner@fake-wsl:${escaped}/dist/`);
    assert.equal(w.transfers[1]!.at(-2), `owner@fake-wsl:${escaped}/results/`);
  });
}

it('RSYNCARGS0337: GNU rsync 3.x keeps --protect-args and the remote path as it is; the local rsync is asked once', async () => {
  const w = perfWorld('GNU rsync 3.2.7');
  w.spec.remoteCwd = await stagePerfArtifacts(w.ctx, w.spec);
  await mirrorPerfResults(w.ctx, { ...recordFromSpec(w.spec, w.config, w.runner.now()), remoteCwd: w.spec.remoteCwd });
  assert.equal(w.transfers.length, 2);
  assert.ok(w.transfers.every(args => args.includes('--protect-args')));
  assert.equal(w.versionChecks(), 1);
  assert.equal(w.transfers[0]!.at(-1), `owner@fake-wsl:${w.spec.remoteCwd}/dist/`);
  assert.equal(w.transfers[1]!.at(-2), `owner@fake-wsl:${w.spec.remoteCwd}/results/`);
});
