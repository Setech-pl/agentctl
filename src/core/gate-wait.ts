import fs from 'node:fs';
import path from 'node:path';

/*
 * `agentctl gate wait`: one blocking call (at most 10 minutes) instead of an agent polling `npm run gate` every few seconds,
 * where every poll costs a turn (owner decision 2026-11-28). The gate (scripts/gate.ts) keeps a marker in its own work dir
 * `$AGENTCTL_LIVE_CACHE/gate-work-<pid>/gate-running.json` and updates it at every step; the work dir is removed when the gate ends
 * (`npm run gate -- clean` removes the dir of a gate that was killed). The result is the gate's own `<tier>-<runId>.json`.
 */

export const GATE_MARKER = 'gate-running.json';
/** The longest wait of one call: an agent's tool call is limited to 10 minutes. */
export const GATE_WAIT_MAX_S = 600;
/** How long a wait that finds no gate waits for one that is just starting (`npm run gate` reads git before it writes the marker). */
export const GATE_START_GRACE_MS = 15_000;
/** The gate removes its work dir just before it writes the result file. */
const RESULT_GRACE_MS = 10_000;
const TAIL_LINES = 20;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

export interface GateMarker {
  pid: number;
  tier: string;
  sha: string;
  runId: string;
  started: string;
  /** The per-run result file the gate writes when it ends. */
  result: string;
  /** The step that runs now and its log. */
  step?: string;
  log?: string;
}

/** Write the marker atomically (scripts/gate.ts). */
export function writeGateMarker(work: string, marker: GateMarker): void {
  fs.mkdirSync(work, { recursive: true });
  const file = path.join(work, GATE_MARKER), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(marker)}\n`);
  fs.renameSync(tmp, file);
}

function readMarker(file: string): GateMarker | undefined {
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as GateMarker;
    return Number.isSafeInteger(m.pid) && typeof m.result === 'string' && typeof m.tier === 'string' ? m : undefined;
  } catch { return undefined; }
}

const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};

/** The markers of the gates in this cache (a marker whose process is gone counts as ended). */
export function gateMarkers(cache: string): GateMarker[] {
  let names: string[];
  try { names = fs.readdirSync(cache); } catch { return []; }
  return names.filter((n) => /^gate-work-\d+$/.test(n)).flatMap((n) => { const m = readMarker(path.join(cache, n, GATE_MARKER)); return m ? [m] : []; });
}

export interface GateRun {
  tier: string;
  sha: string;
  runId: string;
  status: 'PASS' | 'FAIL' | 'running' | 'ended-without-result';
  /** PASS 0, FAIL 1, still running 124, ended without a result 1. */
  exitCode: number;
  summary: string;
  /** The last lines of the newest step log. */
  tail: string[];
  log?: string;
  result: string;
}

function tailOf(file: string | undefined): string[] {
  if (!file) return [];
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size, length = Math.min(size, 64 * 1024), buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, size - length);
      // The test reporter's machine lines (GATE_EVENT {...}) and terminal control sequences say nothing to a reader.
      return buf.toString('utf8').replace(ANSI, '').split('\n').filter((l) => l.trim() !== '' && !l.startsWith('GATE_EVENT ')).slice(-TAIL_LINES);
    } finally { fs.closeSync(fd); }
  } catch { return []; }
}

/** The newest step log of a run: `<tier>-<runId>-<n>-<step>.log` next to its result file, highest n. */
function lastStepLog(m: GateMarker): string | undefined {
  const dir = path.dirname(m.result), prefix = `${m.tier}-${m.runId}-`;
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return m.log; }
  const logs = names.filter((n) => n.startsWith(prefix) && n.endsWith('.log')).map((n) => ({ n, i: Number(n.slice(prefix.length).split('-')[0]) })).filter((x) => Number.isInteger(x.i)).sort((a, b) => b.i - a.i);
  return logs[0] ? path.join(dir, logs[0].n) : m.log;
}

function describe(m: GateMarker, running: boolean): GateRun {
  const base = { tier: m.tier, sha: m.sha, runId: m.runId, result: m.result };
  if (running) {
    const log = m.log ?? lastStepLog(m);
    return { ...base, status: 'running', exitCode: 124, summary: `gate ${m.tier} still running sha=${m.sha.slice(0, 12)} step=${m.step ?? '?'} since ${m.started}`, tail: tailOf(log), ...(log ? { log } : {}) };
  }
  const log = lastStepLog(m);
  let result: { status?: string; counts?: { pass: number; fail: number; skip: number }; durationMs?: number; error?: string } | undefined;
  try { result = JSON.parse(fs.readFileSync(m.result, 'utf8')); } catch { /* no result file */ }
  if (!result) return { ...base, status: 'ended-without-result', exitCode: 1, summary: `gate ${m.tier} ended without a result (process ${m.pid} gone; killed?) sha=${m.sha.slice(0, 12)}`, tail: tailOf(log), ...(log ? { log } : {}) };
  const pass = result.status === 'PASS';
  const counts = result.counts ? ` pass=${result.counts.pass} fail=${result.counts.fail} skip=${result.counts.skip}` : '';
  return { ...base, status: pass ? 'PASS' : 'FAIL', exitCode: pass ? 0 : 1, summary: `gate ${m.tier} ${pass ? 'PASS' : 'FAIL'} sha=${m.sha.slice(0, 12)}${counts} duration=${result.durationMs ?? '?'}ms result=${m.result}${result.error ? `\n${result.error}` : ''}`, tail: tailOf(log), ...(log ? { log } : {}) };
}

export interface GateWaitDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  alive?: (pid: number) => boolean;
  pollMs?: number;
  startGraceMs?: number;
}

export interface GateWaitResult {
  /** finished: every gate seen has ended; timeout: one still runs; none: no gate ran during the wait (`runs` holds the newest result, if any). */
  state: 'finished' | 'timeout' | 'none';
  runs: GateRun[];
  exitCode: number;
}

/**
 * Block until every gate running in `cache` has ended or `timeoutS` passes. Exit code: 0 all PASS, 1 a FAIL (or a gate that ended
 * without a result), 124 still running at the timeout; with no running gate the newest result in the cache decides, 2 when there is none.
 */
export async function waitForGates(cache: string, timeoutS: number, deps: GateWaitDeps = {}): Promise<GateWaitResult> {
  const now = deps.now ?? Date.now, alive = deps.alive ?? pidAlive, pollMs = deps.pollMs ?? 2000;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeoutS * 1000, graceEnd = now() + Math.min(deps.startGraceMs ?? GATE_START_GRACE_MS, timeoutS * 1000);
  const seen = new Map<string, GateMarker>();
  const ended = new Map<string, number>();
  for (;;) {
    const present = gateMarkers(cache);
    for (const m of present) seen.set(m.runId, { ...seen.get(m.runId), ...m });
    const live = new Set(present.filter((m) => alive(m.pid)).map((m) => m.runId));
    for (const id of seen.keys()) if (!live.has(id) && !ended.has(id)) ended.set(id, now());
    // An ended gate writes its result just after it removes the work dir: give it a moment before calling it lost.
    const waitingForResult = [...ended].some(([id, at]) => !fs.existsSync(seen.get(id)!.result) && now() - at < RESULT_GRACE_MS);
    const finished = seen.size > 0 && live.size === 0 && !waitingForResult;
    if (finished || now() >= deadline || (seen.size === 0 && now() >= graceEnd)) {
      if (seen.size === 0) {
        // Nothing runs (it may have ended before this call): the newest result in the cache answers, with its own exit code.
        const last = latestGateRun(cache);
        if (!last) return { state: 'none', runs: [], exitCode: 2 };
        const run = describe(last, false);
        return { state: 'none', runs: [run], exitCode: run.exitCode };
      }
      const runs = [...seen.values()].map((m) => describe(m, live.has(m.runId)));
      const exitCode = runs.some((r) => r.status === 'running') ? 124 : runs.some((r) => r.exitCode !== 0) ? 1 : 0;
      return { state: live.size > 0 ? 'timeout' : 'finished', runs, exitCode };
    }
    await sleep(Math.max(0, Math.min(pollMs, deadline - now())));
  }
}

/** The newest finished run in the cache (any SHA), as the marker it had: used when no gate is running any more. */
export function latestGateRun(cache: string): GateMarker | undefined {
  const root = path.join(cache, 'gate-results');
  let best: { marker: GateMarker; mtime: number } | undefined;
  let shas: string[];
  try { shas = fs.readdirSync(root); } catch { return undefined; }
  for (const sha of shas) {
    let names: string[];
    try { names = fs.readdirSync(path.join(root, sha)); } catch { continue; }
    for (const n of names) {
      const m = /^([a-z]+)-(\d+-\d+)\.json$/.exec(n);
      if (!m) continue;
      const file = path.join(root, sha, n), mtime = fs.statSync(file).mtimeMs;
      if (!best || mtime > best.mtime) best = { marker: { pid: Number(m[2]!.split('-')[1]), tier: m[1]!, sha, runId: m[2]!, started: new Date(Number(m[2]!.split('-')[0])).toISOString(), result: file }, mtime };
    }
  }
  return best?.marker;
}

/** The lines `agentctl gate wait` prints. */
export function renderGateWait(result: GateWaitResult, cache: string, timeoutS: number): string[] {
  const lines: string[] = [];
  if (result.state === 'none') lines.push(result.runs.length ? `no gate is running in ${cache}; the newest result:` : `no gate is running in ${cache} and it has no gate result`);
  for (const run of result.runs) {
    lines.push(run.summary);
    if (run.tail.length) lines.push(`--- last ${run.tail.length} lines of ${run.log}`, ...run.tail, '---');
  }
  if (result.state === 'timeout') lines.push(`still running after ${timeoutS} s; call "agentctl gate wait --timeout ${timeoutS}" again`);
  lines.push(`exit code: ${result.exitCode}`);
  return lines;
}
