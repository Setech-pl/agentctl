import { spawn } from 'node:child_process';
import type { Context } from './context.ts';
import { appendStartLog, startLogPath } from './boardstart.ts';
import { recordJournal } from './journal.ts';
import { WATCH_IO_THREADS, WATCH_STALL_MS, describeStages, runningWatchStages } from './watch-steps.ts';
import { OWNER_IDENTITY, postMessage } from './wall.ts';
import { wallNoteChanged } from './wall-dedupe.ts';
import { WATCH_SAFE_MODE_TEXT } from './watch-snapshot.ts';
import { HeartbeatWatchdog, resumedText, type WatchClock } from './watch-clock.ts';

const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 600_000;
const STALL_WINDOW_MS = 30 * 60_000;
/** The worker's verdict when its heartbeat stopped; WATCHBLOCK0334 appends "; stages: …" (what ran at its last report). */
export const STALL_REASON = 'event loop unresponsive for 10 minutes';
const STAGES_MARK = '; stages: ';

export async function superviseWatch(ctx: Context, worker: (safeMode: boolean) => Promise<string>, signal?: AbortSignal): Promise<void> {
  const log = startLogPath(ctx.config, 'watch');
  const restarts: number[] = [];
  const stalls: number[] = [];
  let safeMode = false;
  let safeStalledAt: number | undefined;
  let reason: string | undefined;
  while (!signal?.aborted) {
    const running = worker(safeMode);
    if (reason !== undefined) {
      restarts.push(ctx.runner.now());
      const text = `Watch uruchomiony ponownie (${restarts.length}/${MAX_RESTARTS} w ciągu 10 min): ${reason}`;
      appendStartLog(log, text, ctx.runner.now());
      ctx.out(text);
      void recordJournal(ctx, { kind: 'watch-resumed', text }).catch(() => undefined);
    }
    reason = await running;
    if (signal?.aborted) return;
    const now = ctx.runner.now();
    const stall = reason.startsWith(STALL_REASON);
    if (reason === 'exit 75' || stall) {
      while (stalls.length && stalls[0]! <= now - STALL_WINDOW_MS) stalls.shift();
      stalls.push(now);
      if (safeMode && safeStalledAt !== undefined && now - safeStalledAt < STALL_WINDOW_MS) {
        // A safe worker can still suffer a real event-loop hang. Do not retry it indefinitely.
        const text = `Watch stopped after a stall in safe mode: ${reason}. Run agentctl watch --tmux --restart.`;
        appendStartLog(log, text, now);
        throw new Error(text);
      }
      if (safeMode) safeStalledAt = now;
      if (!safeMode && stalls.length >= 2) {
        safeMode = true;
        appendStartLog(log, WATCH_SAFE_MODE_TEXT, now);
        ctx.out(WATCH_SAFE_MODE_TEXT);
        void recordJournal(ctx, {kind: 'watch-resumed', text: WATCH_SAFE_MODE_TEXT}).catch(() => undefined);
      }
    }
    if (stall) {
      const stages = reason.includes(STAGES_MARK) ? reason.slice(reason.indexOf(STAGES_MARK) + STAGES_MARK.length) : undefined;
      const text = 'Watch: pętla zdarzeń nie odpowiadała przez 10 minut. Proces nadrzędny zatrzymał i wznawia watch.' +
        (stages ? ` Etapy w toku przy ostatnim sygnale (czas od ich startu): ${stages}.` : '');
      appendStartLog(log, `Watch stalled: ${reason}`, now);
      await recordJournal(ctx, {kind: 'watch-stage-restarted', owner: 'owner', text}).catch(() => undefined);
      // The ages change with every stall: the WALL note changes only with the stage names.
      if (wallNoteChanged(ctx, 'watch-supervisor-restart', stages ? `${STALL_REASON}${STAGES_MARK}${stages.replace(/ \([^)]*\)/g, '')}` : reason)) await postMessage(ctx, OWNER_IDENTITY, {kind: 'info', channel: 'agentctl', to: 'owner', subject: 'Watch wznowiony', body: text}).catch(() => undefined);
    }
    while (restarts.length && restarts[0]! <= now - RESTART_WINDOW_MS) restarts.shift();
    if (restarts.length >= MAX_RESTARTS) {
      const text = `Watch stopped after ${MAX_RESTARTS} restarts in 10 minutes: ${reason}. Run agentctl watch --tmux --restart.`;
      appendStartLog(log, text, now);
      throw new Error(text);
    }
    const delay = 1000 * 2 ** restarts.length;
    appendStartLog(log, `Watch worker exited (${reason}); restarting in ${delay / 1000}s`, now);
    await ctx.runner.sleep(delay, signal);
  }
}

export interface WorkerOptions { clock?: WatchClock; log?: (line: string) => void; stallMs?: number; pollMs?: number }

/** The parent can terminate a worker whose event loop is blocked and reap its command groups. */
export function runWatchWorker(argv: string[], signal?: AbortSignal, cwd?: string, safeMode = false, opts: WorkerOptions = {}): Promise<string> {
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const [executable, ...args] = argv;
  if (!executable) throw new Error('Watch worker command is missing');
  return new Promise(resolve => {
    const child = spawn(executable, [...args, 'watch'], {
      env: { UV_THREADPOOL_SIZE: WATCH_IO_THREADS, ...process.env, AGENTCTL_WATCH_WORKER: '1', AGENTCTL_WATCH_SAFE_MODE: safeMode ? '1' : '0' },
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      ...(cwd ? { cwd } : {}),
    });
    const groups = new Set<number>();
    let stages: [string, number][] | undefined;
    // WATCHHEALTH0305: the heartbeat is judged on the monotonic clock; a sleep of the machine is one event, not a stall.
    const beats = new HeartbeatWatchdog(opts.stallMs ?? WATCH_STALL_MS, opts.clock, gap => log(resumedText(gap)));
    let reason: string | undefined;
    let escalation: NodeJS.Timeout | undefined;
    const killGroups = () => {
      for (const pid of groups) {
        try { process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL'); }
        catch { /* command already exited */ }
      }
    };
    const stop = () => {
      if (escalation) return;
      child.kill('SIGTERM');
      escalation = setTimeout(() => { killGroups(); child.kill('SIGKILL'); }, 5000);
    };
    const watchdog = setInterval(() => {
      if (!beats.stalled()) return;
      // WATCHBLOCK0334: the stages the worker reported last are the ones its event loop stopped in.
      reason = stages?.length ? `${STALL_REASON}${STAGES_MARK}${describeStages(stages, (opts.clock ?? { wall: Date.now }).wall())}` : STALL_REASON;
      if (!escalation) process.stderr.write(`Watch exiting: ${reason} (PID ${child.pid})\n`);
      stop();
    }, opts.pollMs ?? 5000);
    const finish = (code: number | null, exitSignal?: string | null) => {
      clearInterval(watchdog);
      clearTimeout(escalation);
      signal?.removeEventListener('abort', stop);
      killGroups();
      resolve(reason ?? exitSignal ?? `exit ${code ?? 1}`);
    };
    child.on('message', (data: { heartbeat?: boolean; watchCommand?: number; active?: boolean; stages?: unknown }) => {
      if (data.heartbeat) beats.beat();
      if (Array.isArray(data.stages)) stages = data.stages.filter((item): item is [string, number] => Array.isArray(item) && typeof item[0] === 'string' && Number.isFinite(item[1]));
      if (Number.isSafeInteger(data.watchCommand) && data.watchCommand! > 1) {
        if (data.active) groups.add(data.watchCommand!);
        else groups.delete(data.watchCommand!);
      }
    });
    child.once('error', error => { reason = error.message; finish(null); });
    child.once('exit', finish);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
  });
}

export function watchWorkerHeartbeat(): () => void {
  if (process.env.AGENTCTL_WATCH_WORKER !== '1' || !process.send) return () => {};
  const beat = () => { if (process.connected) process.send?.({ heartbeat: true, stages: runningWatchStages() }, () => {}); };
  const disconnected = () => process.kill(process.pid, 'SIGTERM');
  process.on('disconnect', disconnected);
  beat();
  const timer = setInterval(beat, 5000);
  timer.unref();
  // WATCHBLOCK0334: a stage that starts between two heartbeats is reported within half a second (only when the set changed).
  let reported = '';
  const report = setInterval(() => {
    const now = runningWatchStages(), key = now.map(([name, at]) => `${name}@${at}`).join('|');
    if (key === reported || !process.connected) return;
    reported = key;
    process.send?.({ stages: now }, () => {});
  }, 500);
  report.unref();
  return () => {
    clearInterval(timer);
    clearInterval(report);
    process.off('disconnect', disconnected);
    if (process.connected) process.disconnect?.();
  };
}
