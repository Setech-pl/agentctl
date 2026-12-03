import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { liveCacheRoot } from './live-cache.ts';
import { loadGlobalConfig } from '../src/core/config.ts';
import { Context } from '../src/core/context.ts';
import { RecordingRunner } from '../src/core/runner.ts';
import type { ExecOptions, ExecResult } from '../src/core/runner.ts';
import { collectStatus, statusCollectStats } from '../src/core/status.ts';
import { renderTaskMd } from '../src/core/taskstore.ts';
import type { TaskRecord } from '../src/core/taskstore.ts';
import { localDay } from '../src/core/usage-parse.ts';

/*
 * ACTL-0275 A: status-collection cost at 90 synthetic sessions, before (watch.native_state: false, every live window captured)
 * and after (session files settle working/idle windows). 60 Claude windows (registry + transcript; 40 busy, 20 idle) and
 * 30 Codex windows (rollouts; 20 in a running turn, 10 finished). tmux is simulated: each capture-pane costs the latency
 * measured on this host against a private tmux server (own socket, stopped at the end). No agent runs; no network.
 *   npm run bench:status            (writes $AGENTCTL_LIVE_CACHE/evidence/bench-status-90.json)
 */
const root = path.join(liveCacheRoot(), 'bench-status'); // fails closed without AGENTCTL_LIVE_CACHE
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });
const fixtures = path.resolve(import.meta.dirname, '..', 'tests', 'fixtures', 'native');
const claudeTurn = fs.readFileSync(path.join(fixtures, 'claude-turn-done.jsonl'), 'utf8').split('\n').filter(Boolean);
const codexTurn = fs.readFileSync(path.join(fixtures, 'codex-turn-done.jsonl'), 'utf8').split('\n').filter(Boolean);
const WORKING = '● Running npm test\n\n✻ Thinking… (12s · esc to interrupt)\n';

/** Mean wall time of one `tmux capture-pane -p` on this host (private server, 30 samples after 3 warm-ups). */
function calibrate(): { meanMs: number; samples: number } {
  const socket = `agentctl-bench-${process.pid}`;
  try {
    execFileSync('tmux', ['-L', socket, '-f', '/dev/null', 'new-session', '-d', '-s', 'bench', '-x', '200', '-y', '50', 'sh', '-c', 'printf "%s\\n" "● Working" "esc to interrupt"; sleep 120']);
    const times: number[] = [];
    for (let i = 0; i < 33; i++) {
      const t = performance.now();
      execFileSync('tmux', ['-L', socket, 'capture-pane', '-p', '-t', 'bench']);
      if (i >= 3) times.push(performance.now() - t);
    }
    return { meanMs: times.reduce((a, b) => a + b, 0) / times.length, samples: times.length };
  } finally {
    try { execFileSync('tmux', ['-L', socket, 'kill-server']); } catch { /* already gone */ }
  }
}

function world(nativeState: boolean, latencyMs: number) {
  const dir = path.join(root, nativeState ? 'after' : 'before');
  const home = path.join(dir, 'home'), state = path.join(dir, 'state'), claude = path.join(dir, 'claude-home'), codex = path.join(dir, 'codex-home');
  for (const d of [home, state, path.join(claude, 'sessions'), path.join(codex, 'sessions', ...localDay(Date.now()).split('-'))]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.yaml'), `cache: ${path.join(dir, 'cache')}\nstate_dir: ${state}\nusage:\n  claude_dir: ${claude}\n  codex_dir: ${codex}\nreport: {settle_s: 0}\nwatch: {native_state: ${nativeState}}\n`);
  const config = loadGlobalConfig(home);
  const started = new Date(Date.now() - 600_000).toISOString();
  const windows: { id: string; name: string; screen: string }[] = [];
  for (let i = 1; i <= 90; i++) {
    const isClaude = i <= 60, busy = isClaude ? i <= 40 : i <= 80;
    const task = `B-${i}`, window = task.toLowerCase(), id = `@${i}`, session = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const record: TaskRecord = { task, window, session: 'agentctl', agent: isClaude ? 'claude' : 'codex', model: 'm', effort: 'high', repos: [], links: [], env: {}, report: path.join(dir, 'cache', window, `${task}.md`), started, attemptStarted: started, attemptId: `a${i}`, windowId: id, requested: { agent: isClaude ? 'claude' : 'codex', model: 'm', effort: 'high' } };
    fs.mkdirSync(path.join(state, window), { recursive: true });
    fs.writeFileSync(path.join(state, window, 'TASK.md'), renderTaskMd(record, 'Bench.'));
    if (isClaude) {
      const transcript = path.join(claude, 'projects', 'w', `${session}.jsonl`);
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, `${(busy ? claudeTurn.slice(0, 3) : claudeTurn).join('\n').replaceAll('11111111-2222-4333-8444-555555555555', session)}\n`);
      fs.writeFileSync(path.join(state, window, 'native-session.json'), JSON.stringify({ sessionId: session, transcript, at: new Date().toISOString(), source: 'session-start' }));
      fs.writeFileSync(path.join(claude, 'sessions', `${process.pid}${String(i).padStart(3, '0')}.json`), JSON.stringify({ pid: process.pid, sessionId: session, tmux: `agentctl:${id}.%${i}`, status: busy ? 'busy' : 'idle', statusUpdatedAt: Date.now() }));
    } else {
      const lines = busy ? codexTurn.filter((l) => !l.includes('task_complete')) : codexTurn;
      fs.writeFileSync(path.join(codex, 'sessions', ...localDay(Date.now()).split('-'), `rollout-2026-11-28T10-00-00-${session}.jsonl`), `${lines.join('\n').replace(/"id":"[^"]*"/, `"id":"${session}"`)}\n`);
      fs.writeFileSync(path.join(state, window, 'sessions.json'), JSON.stringify({ claude: [], codex: [{ id: session }] }));
    }
    windows.push({ id, name: window, screen: busy ? WORKING : isClaude ? '❯ \n' : '› \n' });
  }
  let captures = 0;
  class BenchRunner extends RecordingRunner {
    override async exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
      if (cmd === 'tmux' && args.includes('list-windows')) {
        const format = args[args.indexOf('-F') + 1] ?? '';
        return { code: 0, stderr: '', stdout: windows.map((w) => format.replace('#{window_id}', w.id).replace('#{window_name}', w.name).replace('#{@agentctl-role}', 'task').replace('#{pane_dead}', '0').replace('#{pane_dead_status}', '')).join('\n') };
      }
      if (cmd === 'tmux' && args.includes('capture-pane')) {
        captures++;
        await new Promise((resolve) => setTimeout(resolve, latencyMs));
        const target = args[args.indexOf('-t') + 1] ?? '';
        return { code: 0, stderr: '', stdout: windows.find((w) => target === w.id || target.endsWith(`:${w.name}`))?.screen ?? '' };
      }
      return super.exec(cmd, args, opts);
    }
  }
  const runner = new BenchRunner({ dryRun: false, startTime: Date.now() });
  return { ctx: new Context(runner, config, () => {}), captures: () => captures };
}

async function measure(nativeState: boolean, latencyMs: number, polls = 6) {
  const w = world(nativeState, latencyMs);
  const out: { poll: number; pollMs: number; captures: number; reused: number; states: Record<string, number> }[] = [];
  for (let poll = 1; poll <= polls; poll++) {
    const before = w.captures();
    const t = performance.now();
    const rows = await collectStatus(w.ctx, { progress: false });
    const states: Record<string, number> = {};
    for (const r of rows) states[r.state] = (states[r.state] ?? 0) + 1;
    out.push({ poll, pollMs: Math.round(performance.now() - t), captures: w.captures() - before, reused: statusCollectStats()?.reused ?? 0, states });
  }
  return out;
}

const calibration = calibrate();
const before = await measure(false, calibration.meanMs);
const after = await measure(true, calibration.meanMs);
/** Polls 4-6: the idle-confirmation files of the first polls are written by then (they are only written when they change). */
const steady = (runs: typeof before) => { const tail = runs.slice(3); return { pollMs: Math.round(tail.reduce((a, r) => a + r.pollMs, 0) / tail.length), captures: Math.round(tail.reduce((a, r) => a + r.captures, 0) / tail.length) }; };
const result = { sessions: 90, claude: { busy: 40, idle: 20 }, codex: { working: 20, done: 10 }, captureLatencyMs: Number(calibration.meanMs.toFixed(2)), calibrationSamples: calibration.samples, host: `${process.platform} ${process.arch} node ${process.version}`, before, after, steady: { before: steady(before), after: steady(after) } };
const evidence = path.join(liveCacheRoot(), 'evidence');
fs.mkdirSync(evidence, { recursive: true });
fs.writeFileSync(path.join(evidence, 'bench-status-90.json'), `${JSON.stringify(result, null, 2)}\n`);
fs.rmSync(root, { recursive: true, force: true });
console.log(`capture-pane ${result.captureLatencyMs} ms (n=${calibration.samples}); steady state per poll: before ${result.steady.before.pollMs} ms / ${result.steady.before.captures} captures, after ${result.steady.after.pollMs} ms / ${result.steady.after.captures} captures; first poll: before ${before[0]!.pollMs} ms, after ${after[0]!.pollMs} ms`);
