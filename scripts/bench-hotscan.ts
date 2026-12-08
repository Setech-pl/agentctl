import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { liveCacheRoot } from './live-cache.ts';
import { Context } from '../src/core/context.ts';
import { loadGlobalConfig } from '../src/core/config.ts';
import { RecordingRunner, type ExecOptions } from '../src/core/runner.ts';
import { renderTaskMd, type TaskRecord } from '../src/core/taskstore.ts';
import { setTimeout as delay } from 'node:timers/promises';

const repo = path.resolve(import.meta.dirname, '..');
const anchor = 'ca516b09eb8d370c01313d2887e0998eeb10d1df';
const DAY = 86_400_000;
const windows = 45;
const historyFiles = 300;
const idle = '❯ \n';
const working = 'Running tests (esc to interrupt)\n';
const sha = 'a'.repeat(40);
const report = `Werdykt: PASS
\`\`\`agentctl-outputs
version: 1
verdict: PASS
commits: [{repo: fixture, branch: done, sha: '${sha}'}]
\`\`\`
<!-- agentctl:report-end -->
`;

function fixture(root: string, now: number): void {
  for (const dir of ['home/usage', 'fixture', 'state']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'home/config.yaml'), `state_dir: ${root}/state
cache: ${root}/reports
providers: [claude, codex]
watch: {native_state: false}
usage: {claude_dir: ${root}/claude, codex_dir: ${root}/codex}
`);
  for (let i = 1; i <= windows; i++) {
    const window = `hot-${i}`, task = window.toUpperCase();
    const order = { agent: 'claude', model: 'opus', effort: 'high' } as const;
    const record: TaskRecord = {
      ...order, window, task, session: 'agentctl', windowId: `@${i}`, started: new Date(now - 60_000).toISOString(),
      links: [], env: {}, requested: order, repos: [{ path: path.join(root, 'fixture'), worktree: path.join(root, 'fixture') }],
      report: path.join(root, 'reports', window, `${task}.md`), attemptId: `bench-${i}`,
      ...(i <= 35 ? { pulled: new Date(now + 1000).toISOString() } : {}),
    };
    fs.mkdirSync(path.join(root, 'state', window));
    fs.writeFileSync(path.join(root, 'state', window, 'TASK.md'), renderTaskMd(record, 'Fixture.'));
    if (i <= 40) {
      fs.mkdirSync(path.dirname(record.report), { recursive: true });
      fs.writeFileSync(record.report, report);
    }
  }
  for (let i = 0; i < historyFiles; i++) {
    const dir = path.join(root, 'history', String(i));
    fs.mkdirSync(dir, { recursive: true });
    const lines = Array.from({ length: 205 }, (_, j) => JSON.stringify({
      v: 1, event: 'report', task: `H-${i}-${j}`, at: new Date(now - (j < 200 ? 30 : 1) * DAY).toISOString(),
      effective: { agent: 'claude', model: 'opus', effort: 'high' }, durationMs: 1000,
    }));
    fs.writeFileSync(path.join(dir, 'history.jsonl'), lines.join('\n') + '\n');
  }
  fs.writeFileSync(path.join(root, 'home/usage/claude-plan.json'), JSON.stringify({ at: now - 60_000, windows: [{ usedPercent: 20, minutes: 300, resetsAt: (now + 60_000) / 1000 }] }));
}

function calibrate(root: string): number {
  const socket = path.join(root, 'tmux.sock');
  const tmux = (...args: string[]) => execFileSync('tmux', ['-S', socket, ...args]);
  try {
    tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'bench', 'sleep 30');
    for (let i = 0; i < 3; i++) tmux('capture-pane', '-p', '-t', 'bench:');
    const start = performance.now();
    for (let i = 0; i < 30; i++) tmux('capture-pane', '-p', '-t', 'bench:');
    return (performance.now() - start) / 30;
  } finally {
    try { tmux('kill-server'); } catch { /* server already stopped */ }
  }
}

async function tick(source: string, root: string, now: number, latency: number, after: boolean) {
  const moduleUrl = (file: string) => pathToFileURL(path.join(source, 'src/core', file)).href;
  const { collectStatus } = await import(moduleUrl('status.ts')) as typeof import('../src/core/status.ts');
  const { currentRecords } = await import(moduleUrl('taskstore.ts')) as typeof import('../src/core/taskstore.ts');
  const { selectHistory, selectCapacityHistory } = await import(moduleUrl('history.ts')) as typeof import('../src/core/history.ts');
  const { openReader, readPlanStates } = await import(moduleUrl('usage.ts')) as typeof import('../src/core/usage.ts');
  const cache = after ? (await import(moduleUrl('poll-cache.ts')) as typeof import('../src/core/poll-cache.ts')).withPollCache : undefined;
  const counters = { captures: 0, git: 0, sourceReads: 0, historyReads: 0, historyParses: 0, planParses: 0 };
  const counted = (p: unknown) => {
    if (typeof p !== 'string' || !p.startsWith(root) || !/(?:TASK\.md|HOT-\d+\.md|history\.jsonl|claude-plan\.json)$/.test(p)) return;
    counters.sourceReads++;
    if (p.endsWith('history.jsonl')) counters.historyReads++;
  };
  const readFileSync = fs.readFileSync, openSync = fs.openSync, openAsync = fs.promises.open, parse = JSON.parse;
  fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    const result = readFileSync(...args);
    counted(args[0]);
    return result;
  }) as typeof fs.readFileSync;
  fs.openSync = (...args) => { const result = openSync(...args); counted(args[0]); return result; };
  fs.promises.open = async (...args) => { const result = await openAsync(...args); counted(args[0]); return result; };
  JSON.parse = (text, reviver) => {
    if (text.startsWith('{"v":1,"event":"report","task":"H-')) counters.historyParses++;
    if (text.startsWith('{"at":') && text.includes('"usedPercent"')) counters.planParses++;
    return parse(text, reviver);
  };
  const config = loadGlobalConfig(path.join(root, 'home'));
  const all = Array.from({ length: windows }, (_, i) => i + 1);
  class BenchRunner extends RecordingRunner {
    override async exec(cmd: string, args: string[], opts?: ExecOptions) {
      if (cmd === 'git') {
        counters.git++;
        return { code: 0, stderr: '', stdout: args.includes('cat-file') ? `${sha} commit 1\n` : 'refs/heads/done\n' };
      }
      if (cmd === 'tmux' && args[0] === 'list-windows') return { code: 0, stderr: '', stdout: all.map(i => `@${i}\thot-${i}\ttask\t0\t`).join('\n') };
      if (cmd === 'tmux' && args[0] === 'list-panes') {
        const activity = Math.floor(now / 1000) - 60;
        return { code: 0, stderr: '', stdout: all.map(i => [config.session, `@${i}`, 1, `%${i}`, activity, 1, 10, i, 0, 100, 0, 0, 0, 0, 80, 24].join('\t')).join('\n') };
      }
      if (cmd === 'tmux' && args[0] === 'capture-pane') {
        counters.captures++;
        await delay(latency);
        const i = Number(args[args.indexOf('-t') + 1]?.slice(1));
        return { code: 0, stderr: '', stdout: i <= 40 ? idle : working };
      }
      return super.exec(cmd, args, opts);
    }
  }
  const ctx = new Context(new BenchRunner({ startTime: now, dryRun: false }), config, () => {});
  const status = async () => collectStatus(ctx, { watchPanes: after, progress: false, verifyWatchLoss: true, records: await currentRecords(config, true) });
  const capacityReads = async () => {
    for (let i = 0; i < historyFiles; i++) {
      const current = new Context(ctx.runner, { ...config, path: path.join(root, 'history', String(i), 'config.yaml') }, () => {});
      const rows = after ? selectCapacityHistory(current) : selectHistory(current, { since: '7d' });
      assert.equal(rows.length, 5);
    }
    assert.equal(readPlanStates(config, openReader(config), now).claude?.maxPercent, 20);
  };
  try {
    const start = performance.now();
    const rows = await (cache ? cache(path.join(root, 'state/cache/status.json'), status) : status());
    await (cache ? cache(path.join(root, 'state/cache/snapshot.json'), capacityReads) : capacityReads());
    assert.equal(rows.filter(row => row.state === 'report-ready').length, 40);
    assert.equal(rows.filter(row => row.state === 'working').length, 5);
    return { ms: Math.round(performance.now() - start), ...counters };
  } finally {
    fs.readFileSync = readFileSync;
    fs.openSync = openSync;
    fs.promises.open = openAsync;
    JSON.parse = parse;
  }
}

if (process.argv[2] === '--tick') {
  const [, , , source, root, now, latency, mode] = process.argv;
  console.log(JSON.stringify(await tick(source!, root!, Number(now), Number(latency), mode === 'after')));
} else {
  const root = fs.mkdtempSync(path.join(liveCacheRoot(), 'gate-work-hotscan-'));
  const baseline = path.join(root, 'baseline');
  fs.mkdirSync(baseline);
  const archive = execFileSync('git', ['archive', anchor, 'src', 'data', 'package.json'], { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', baseline], { input: archive });
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(baseline, 'node_modules'));
  const latency = calibrate(root);
  const now = Date.now();
  const run = (mode: 'before' | 'after') => {
    const world = path.join(root, mode);
    fixture(world, now);
    const poll = (): Awaited<ReturnType<typeof tick>> => JSON.parse(execFileSync(process.execPath, [
      '--experimental-strip-types', '--no-warnings', import.meta.filename, '--tick',
      mode === 'after' ? repo : baseline, world, String(now), String(latency), mode,
    ], { encoding: 'utf8' }));
    return { cold: poll(), warm: [poll(), poll(), poll()] };
  };
  const result = { anchor, windows, idleReady: 40, working: 5, historyFiles, captureLatencyMs: latency, before: run('before'), after: run('after') };
  console.log(JSON.stringify(result, null, 2));
}
