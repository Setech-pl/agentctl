import { spawn } from 'node:child_process';
import type { Context } from './context.ts';
import { appendStartLog, startLogPath } from './boardstart.ts';
import { recordJournal } from './journal.ts';
import { WATCH_IO_THREADS, WATCH_STALL_MS } from './watch-steps.ts';
import { OWNER_IDENTITY, postMessage } from './wall.ts';
import { wallNoteChanged } from './wall-dedupe.ts';
import { WATCH_SAFE_MODE_TEXT } from './watch-snapshot.ts';
import { HeartbeatWatchdog, resumedText, type WatchClock } from './watch-clock.ts';

const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 600_000;
const STALL_WINDOW_MS = 30 * 60_000;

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
    if (reason === 'exit 75' || reason === 'event loop unresponsive for 10 minutes') {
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
    if (reason === 'event loop unresponsive for 10 minutes') {
      const text = 'Watch: pętla zdarzeń nie odpowiadała przez 10 minut. Proces nadrzędny zatrzymał i wznawia watch.';
      await recordJournal(ctx, {kind: 'watch-stage-restarted', owner: 'owner', text}).catch(() => undefined);
      if (wallNoteChanged(ctx, 'watch-supervisor-restart', reason)) await postMessage(ctx, OWNER_IDENTITY, {kind: 'info', channel: 'agentctl', to: 'owner', subject: 'Watch wznowiony', body: text}).catch(() => undefined);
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
      reason = 'event loop unresponsive for 10 minutes';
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
    child.on('message', (data: { heartbeat?: boolean; watchCommand?: number; active?: boolean }) => {
      if (data.heartbeat) beats.beat();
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
  const beat = () => { if (process.connected) process.send?.({ heartbeat: true }, () => {}); };
  const disconnected = () => process.kill(process.pid, 'SIGTERM');
  process.on('disconnect', disconnected);
  beat();
  const timer = setInterval(beat, 5000);
  timer.unref();
  return () => {
    clearInterval(timer);
    process.off('disconnect', disconnected);
    if (process.connected) process.disconnect?.();
  };
}
