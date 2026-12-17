import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { RealRunner, type ExecOptions } from '../src/core/runner.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

/*
 * Low findings of the 0.27.17 review, fixed in 0.27.18. Each test is the scenario of one catalog entry.
 */
const scratch = useScratch();
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

it('DEGRADEDTEXT0331: the degraded alarm says new local starts wait only when the watch is overloaded', async () => {
  const { watchDegradedAlarm } = await import('../src/core/watch-alarm.ts');
  const alarm = async (name: string, overload: { since?: number; reason?: string }) => {
    const config = makeConfig(scratch.sub(name), 'watch: {interval: 15, degraded_alarm_min: 5}\n');
    const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
    fs.mkdirSync(config.stateDir, { recursive: true });
    fs.writeFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'), JSON.stringify({ version: 1, at: runner.now() - 400_000, rows: [] }));
    return await watchDegradedAlarm(new Context(runner, config, () => {}), overload) ?? '';
  };
  const old = await alarm('old-data', {});
  assert.match(old, /dane sprzed 6 min/);
  assert.doesNotMatch(old, /starty czekają/);
  assert.match(old, /Kolejka startuje zadania dalej/);
  // QUEUESTARVE0337: an overloaded watch no longer holds starts either; the alarm says what it sheds.
  const overloaded = await alarm('overloaded', { since: Date.UTC(2026, 9, 31, 11, 0, 0), reason: '9 przekroczeń czasu etapów w 2 min' });
  assert.doesNotMatch(overloaded, /starty czekają/);
  assert.match(overloaded, /etapy dodatkowe są rzadsze, kolejka startuje zadania dalej/);
});

it('WSLSLEEP0331: a live holder keeps its lock taken before a WSL2 sleep, although the lock looks older than the boot', async () => {
  const { tryFileLock, processIdentity } = await import('../src/core/file-lock.ts');
  const start = processIdentity(process.pid)?.start;
  assert.ok(start, 'own identity');
  const file = path.join(scratch.sub('wslsleep'), 'state.write.lock');
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, start }));
  // The uptime does not count the sleep: the lock's age reads as "before the boot".
  const beforeBoot = (Date.now() - os.uptime() * 1000 - 10 * 60_000) / 1000;
  fs.utimesSync(file, beforeBoot, beforeBoot);
  assert.equal(tryFileLock(file), undefined, 'the lock of the live recorded holder is not taken');
  assert.ok(fs.existsSync(file));
  // A holder of a previous boot (no recorded start, or another start time) is still reclaimed.
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, start: 'another start' }));
  fs.utimesSync(file, beforeBoot, beforeBoot);
  const release = tryFileLock(file);
  assert.ok(release, 'a holder of a previous boot does not keep the lock');
  release!();
});

function residueWorld(name: string, trashFails = false) {
  const root = scratch.sub(name), repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README'), 'fixture\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'fixture');
  const trash = process.platform === 'darwin' ? path.join(os.homedir(), '.Trash') : path.join(os.homedir(), '.local/share/Trash/files');
  fs.mkdirSync(trash, { recursive: true });
  const config = makeConfig(root, 'limits: {claude: 2}\n');
  const tmux = new FakeTmux(config.session), real = new RealRunner();
  const moves: string[] = [];
  class FixtureRunner extends DiskRunner {
    override async exec(cmd: string, args: string[], opts: ExecOptions = {}) {
      if (cmd === 'git' || cmd === 'sh') return real.exec(cmd, args, opts);
      if (cmd === 'osascript' || cmd === 'gio') {
        if (trashFails) return { code: 127, stdout: '', stderr: `spawn ${cmd} ENOENT` };
        const target = args.at(-1)!, destination = path.join(trash, `${moves.length}-${path.basename(target)}`);
        moves.push(target);
        fs.renameSync(target, destination);
        return { code: 0, stdout: (process.platform === 'darwin' ? 'file://' : '') + destination, stderr: '' };
      }
      if (cmd.endsWith('lsof')) return { code: 1, stdout: '', stderr: '' };
      if (cmd === 'ps') return { code: 0, stdout: '', stderr: '' };
      return super.exec(cmd, args, opts);
    }
  }
  const runner = new FixtureRunner({ dryRun: false, respond: tmux.respond.bind(tmux), startTime: Date.now() });
  const ctx = new Context(runner, config, () => {});
  const worktree = path.join(root, 'wt', 'residue-1');
  const resolved = { path: repo, worktree, branch: 'residue-1', base: 'main' } as never;
  return { root, repo, worktree, resolved, runner, ctx, config, moves };
}

it('GIOTRASH0331: without gio the residue of a failed start stays untouched and the error gives the exact manual command', async () => {
  const { addWorktree, trashOwnedResidue } = await import('../src/core/git.ts');
  const w = residueWorld('giotrash', true);
  await addWorktree(w.runner, w.resolved, 30, 'RESIDUE-1');
  await assert.rejects(trashOwnedResidue(w.ctx, w.resolved, 'RESIDUE-1'), (error: Error & { hint?: string }) => {
    assert.match(error.message, /could not be moved to the Trash \(Trash unavailable: spawn \w+ ENOENT\); nothing was changed/);
    const hint = String(error.hint ?? '');
    assert.match(hint, /Clear it by hand after saving any work in it: /);
    if (process.platform === 'linux') assert.match(hint, /mkdir -p ~\/\.local\/share\/Trash\/files && mv ".*residue-1" ~\/\.local\/share\/Trash\/files\/"residue-1-agentctl" && git -C ".*repo" worktree prune && agentctl queue retry RESIDUE-1/);
    return true;
  });
  assert.ok(fs.existsSync(path.join(w.worktree, 'README')), 'the residue is left in place');
});

it('NOAGENTRESIDUE0331: the checkout of a finished --no-agent start (a person\'s edits) never goes to the Trash as start residue', async () => {
  const { newTasks } = await import('../src/core/new.ts');
  const { resolveSpec, splitSpecs } = await import('../src/core/spec.ts');
  const { trashOwnedResidue } = await import('../src/core/git.ts');
  const w = residueWorld('noagent');
  const spec = resolveSpec(splitSpecs(`---\ntask: RESIDUE-1\nagent: claude\nrepos: [{path: ${w.repo}, worktree: ${w.worktree}, branch: residue-1}]\n---\nManual work.\n`, 'test')[0]!, { config: w.config });
  await newTasks(w.ctx, [spec], { noAgent: true });
  fs.writeFileSync(path.join(w.worktree, 'README'), 'the person\'s edit\n');
  assert.equal(await trashOwnedResidue(w.ctx, w.resolved, 'RESIDUE-1'), false);
  assert.deepEqual(w.moves, []);
  assert.equal(fs.readFileSync(path.join(w.worktree, 'README'), 'utf8'), 'the person\'s edit\n');
});

it('CLISCOPE0331: pull_ready of a chat also takes reports of tasks without a chat owner (CLI-created), never another chat\'s', async () => {
  const { MCP_TOOLS } = await import('../src/core/mcp-tools.ts');
  const config = makeConfig(scratch.sub('cliscope'), 'wall:\n  chats:\n    nc: {channels: [nc, agentctl]}\n    hems: {channels: [hems, agentctl]}\n');
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
  const ctx = new Context(runner, config, () => {});
  for (const [task, owner] of [['OWN-1', 'chat:nc'], ['OTHER-1', 'chat:hems'], ['CLI-1', undefined]] as const) {
    const record = seedTask(config, task, owner ? { owner } : {});
    fs.mkdirSync(path.dirname(record.report), { recursive: true });
    fs.writeFileSync(record.report, `Werdykt: PASS\nReport of ${task}.\n<!-- agentctl:report-end -->\n`);
    fs.utimesSync(record.report, new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
  }
  const pull = MCP_TOOLS.find(tool => tool.name === 'pull_ready')!;
  const mine = await pull.run({ context: () => ctx, notify: async () => {} }, { as: 'chat:nc' });
  assert.match(mine.text, /OWN-1/);
  assert.match(mine.text, /CLI-1/);
  assert.doesNotMatch(mine.text, /OTHER-1/);
});

it('ROLLOUTWALK0331: the Codex session lookup of resume planning yields to the event loop instead of walking the tree synchronously', async () => {
  const { savedSessionPresence } = await import('../src/core/session-check.ts');
  const config = makeConfig(scratch.sub('rollout'), '');
  const home = scratch.sub('rollout/codex-home');
  for (let day = 1; day <= 20; day++) fs.mkdirSync(path.join(home, 'sessions', '2026', '12', String(day).padStart(2, '0')), { recursive: true });
  fs.writeFileSync(path.join(home, 'sessions', '2026', '12', '01', 'rollout-2026-12-01T10-00-00-thread-1.jsonl'), '{}\n');
  const record = { agent: 'codex', env: { CODEX_HOME: home }, repos: [], window: 'r-1' } as never;
  let yielded = false;
  setImmediate(() => { yielded = true; });
  const presence = savedSessionPresence(config, record, 'thread-1');
  assert.equal(yielded, false);
  assert.equal(await presence, 'present');
  assert.equal(yielded, true, 'other work ran while the sessions tree was read');
  assert.equal(await savedSessionPresence(config, record, 'thread-404'), 'missing');
});
