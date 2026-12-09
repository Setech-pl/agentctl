import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { RealRunner, type ExecOptions } from '../src/core/runner.ts';
import { collectStatus } from '../src/core/status.ts';
import { FakeTmux, makeConfig, makeContext, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
const REPORT_TIME = new Date('2026-10-31T11:30:00Z');
const PULL_TIME = '2026-10-31T11:45:00Z';

it('GITCACHE0294: status batches open report refs and skips final tasks', async (t) => {
  const root = scratch.sub('refs');
  const config = makeConfig(root);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture', '--allow-empty');
  const sha = git('rev-parse', 'HEAD');
  const open = Array.from({ length: 10 }, (_, i) => {
    git('branch', `feature-${i}`);
    return `feature-${i}`;
  });
  const seed = (branch: string, extra: Parameters<typeof seedTask>[2] = {}) => {
    const record = seedTask(config, branch.toUpperCase(), { repos: [{ path: repo, worktree: repo }], ...extra });
    fs.mkdirSync(path.dirname(record.report), { recursive: true });
    fs.writeFileSync(record.report, [
      'Werdykt: PASS', '```agentctl-outputs', 'version: 1', 'verdict: PASS',
      `commits: [{repo: repo, branch: ${branch}, sha: '${sha}'}]`, '```', '<!-- agentctl:report-end -->',
    ].join('\n'));
    fs.utimesSync(record.report, REPORT_TIME, REPORT_TIME);
    return record;
  };
  const final = Array.from({ length: 300 }, (_, i) =>
    seed(`final-${i}`, i % 4 === 0 ? { closed: true } : i % 4 === 1 ? { cancelled: true } : i % 4 === 2 ? { pulled: PULL_TIME } : {}));
  const records = {
    current: [...final.filter((_, i) => i % 4 !== 3), ...open.map(branch => seed(branch))],
    archived: final.filter((_, i) => i % 4 === 3),
  };
  let spawns = 0;
  class CountingRunner extends RealRunner {
    override exec(cmd: string, args: string[], opts?: ExecOptions) {
      assert.equal(cmd, 'git');
      spawns++;
      return super.exec(cmd, args, opts);
    }
  }
  const tmux = new FakeTmux();
  const { ctx } = makeContext(config, {
    respond: (cmd, args, opts) => cmd === 'git' ? undefined : tmux.respond(cmd, args, opts),
    readRunner: new CountingRunner(),
  });
  async function collect(inventory: typeof records) {
    spawns = 0;
    const rows = await collectStatus(ctx, { progress: false, archived: true, records: inventory, orphans: false });
    return { rows, spawns };
  }
  const cold = await collect(records);
  const warm = await collect(records);
  const historical = await collect({ ...records, current: records.current.slice(0, -open.length) });
  t.diagnostic(`git spawns cold=${cold.spawns} warm=${warm.spawns} final-only=${historical.spawns}`);
  assert.equal(cold.rows.length, 310);
  assert.equal(cold.rows.filter(row => row.task.startsWith('FEATURE-') && row.outputs_valid).length, open.length);
  assert.deepEqual(warm.rows.map(row => row.outputs_valid), cold.rows.map(row => row.outputs_valid));
  assert.ok(cold.spawns <= 2, 'at most two Git batches for the open repository');
  assert.ok(warm.spawns <= 1, 'at most one Git child on a warm tick');
  assert.equal(historical.spawns, 0);

  const edited = records.current.at(-1)!;
  const missingSha = '0000000000000000000000000000000000000000';
  fs.writeFileSync(edited.report, fs.readFileSync(edited.report, 'utf8').replace('feature-9', 'missing').replace(sha, missingSha));
  const changed = await collect(records);
  assert.deepEqual(changed.rows.find(row => row.task === edited.task)?.outputs_errors, [
    'repo: branch missing does not exist', `repo: commit ${missingSha} does not exist`,
  ]);
});
