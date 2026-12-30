import type { Context } from './context.ts';
import type { TaskRecord } from './taskstore.ts';
import { syncRemoteOnce, type HostTaskSample } from './host-runtime.ts';
import { commandStage, withCommandStage, commandStageRemaining } from './command-stage.ts';
import type { Capture } from './tmux.ts';

/**
 * WATCHSTALL0318 (prod 09.12, 57 min without a fresh snapshot): status collection read remote hosts itself (window listing, pane
 * captures, report/transcript mirrors over SSH). The snapshot waits for status collection, so a host that flapped (8 s connect + 10 s
 * keep-alive, a stuck mux socket) held publication tick after tick. Remote reads now happen here, one sample per host at a time, outside
 * the publication path: status collection reads the last sample (`remoteCachedOnly`) and marks it stale (`hostSampleNote`).
 */
export const HOST_SAMPLE_STEP_MS = 12_000;
/** A host sample older than this is shown as stale on its rows. */
export const HOST_SAMPLE_STALE_MS = 60_000;
/**
 * VANISH0331 (prod 13.12, ACTL-0330 kept running): a window that a listing which is not conclusive no longer shows stays as it was for
 * this long before the sample records it gone. Not conclusive: tmux's "no server running" / "can't find session" (a host waking from
 * sleep), or a listing in which every task window of the previous sample is missing at once.
 */
export const HOST_ABSENCE_CONFIRM_MS = 60_000;
/*
 * REMOTEGONE0341 (WALL agentctl-931/932 on host pc: "okno zniknęło bez raportu" right after REVIEW-CLUTTER-PUSH-1, HEMS-2-PC-WSL-FIX-1,
 * PC-WSL-CLEAN-1 and RC2-GATE-PC-1 started; each agent kept working and reported 30–60 min later): VANISH0331 confirmed an absence only
 * for a window an earlier sample had seen. A new task's window had never been seen, so one sample without it recorded it gone at once:
 * a sample taken while the start was still opening the window (the pc tmux server exits with its last window, so the first start of a
 * batch also starts the server and the listing says "no server running"), or a listing with a dead window of an earlier attempt under
 * the same name (remain-on-exit) before the new window ID was recorded. Now every absence is confirmed over HOST_ABSENCE_CONFIRM_MS,
 * a window the server lists but cannot attribute is unknown, not absent, and a sample older than the window's launch says nothing.
 *
 * VANISHSPAM0346 (prod 29.12 from 06:48, host pc after its tmux server/WSL restarted): the sample after a confirmed absence started the
 * confirmation again, so the row went back to "unknown" and 60 s later to gone, and the journal said "okno zniknęło bez raportu" for each
 * task every 1–2 minutes for hours. A confirmed absence of the same attempt stays confirmed until a listing shows the window again; the
 * watch also journals and notifies a gone window once per attempt (`TransitionJournal`, `detectTransitions`).
 */

const inFlight = new Map<string, Promise<void>>();

export const hostSampleIdentity = (record: TaskRecord): string =>
  JSON.stringify([record.attemptId, record.started, record.remoteDir]);

async function sampleHost(ctx: Context, host: string, records: readonly TaskRecord[]): Promise<void> {
  const { config, hosts, runner } = ctx;
  const at = runner.now();
  // AMBIGUOUS0333: every name the server listed, also windows it could not attribute to a task.
  const listed = new Set<string>();
  const windows = await hosts.windows(false, records, host, true, listed);
  const connection = hosts.connection(host);
  if (connection.unreachable || runner.now() < connection.retryAt || ctx.config !== config) return;

  const tmux = hosts.tmux(host);
  const byWindow = new Map(windows.map(info => [info.plain, info]));
  const updates = new Map<string, HostTaskSample>();
  const previous = hosts.sampledTasks(host) ?? {};
  let next = 0;
  // Limit concurrent transfers and keep successful observations independent of a failed read on the same host.
  await Promise.all(Array.from({ length: Math.min(4, records.length) }, async () => {
    for (let record = records[next++]; record && commandStageRemaining() > 0 && ctx.config === config; record = records[next++]) {
      try {
        if (!await syncRemoteOnce(ctx, record)) continue;
        const info = byWindow.get(record.window);
        const before = previous[record.window];
        if (!info) {
          const identity = hostSampleIdentity(record);
          const same = before?.identity === identity ? before : undefined;
          const since = same?.absentSince ?? at;
          // VANISHSPAM0346: an absence this attempt already confirmed stays confirmed until a listing shows the window again.
          const confirmed = !!same && !same.window && same.absentSince === undefined;
          // Unknown, not vanished: keep the last window and screen (with their age), or no window yet, until the absence is confirmed.
          if (listed.has(record.window) || !confirmed && at - since < HOST_ABSENCE_CONFIRM_MS) {
            updates.set(record.window, { ...(same?.window ? same : { at, identity }), absentSince: since });
            continue;
          }
        }
        let screen: Capture | undefined;
        if (info && info.exitCode === undefined) {
          const capture = await tmux.capture(record.window, undefined, windows, info.id);
          if (capture.code !== 0) continue;
          screen = { ...capture, stdout: capture.stdout.slice(-256 * 1024) };
        }
        updates.set(record.window, { at, identity: hostSampleIdentity(record), ...(info ? { window: info } : {}), ...(screen ? { screen } : {}) });
      } catch { /* a later sample can retry this task */ }
    }
  }));
  if (updates.size && runner.now() - at <= HOST_SAMPLE_STALE_MS && ctx.config === config && !commandStage.getStore()?.signal?.aborted) {
    await hosts.markSampled(host, records, updates);
  }
}

/**
 * One bounded pass: every host with open tasks gets a sample unless its previous one is still running (that host is reported as
 * pending and never started twice). Returns within `budgetMs`; a slower host finishes in the background and the next status collection
 * reads its result.
 */
export async function sampleRemoteHosts(ctx: Context, records: readonly TaskRecord[], budgetMs = HOST_SAMPLE_STEP_MS, signal?: AbortSignal, shutdown?: AbortSignal): Promise<{ pending: string[] }> {
  if (ctx.runner.dryRun || shutdown?.aborted || signal?.aborted) return { pending: [] };
  const open = records.filter(r => r.host && !r.closed && !r.cancelled && ctx.config.hosts[r.host]);
  const hosts = [...new Set(open.map(r => r.host!))];
  const pending: string[] = [];
  const work = hosts.flatMap(host => {
    const key = `${ctx.config.stateDir}\0${host}`;
    const running = inFlight.get(key);
    if (running) { pending.push(host); return []; }
    const sample = withCommandStage(HOST_SAMPLE_STALE_MS, shutdown, () => sampleHost(ctx, host, open.filter(r => r.host === host)))
      .catch(() => undefined).finally(() => inFlight.delete(key));
    inFlight.set(key, sample);
    return sample;
  });
  if (!work.length) return { pending };
  let timer: NodeJS.Timeout | undefined;
  let late = false;
  let stop = () => {};
  // The watch step's own budget also ends the wait (its signal): the samples go on in the background either way.
  await Promise.race([Promise.allSettled(work), new Promise<void>(resolve => {
    stop = () => { late = true; resolve(); };
    timer = setTimeout(stop, budgetMs); timer.unref?.();
    signal?.addEventListener('abort', stop, { once: true });
    shutdown?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted || shutdown?.aborted) stop();
  })]);
  clearTimeout(timer);
  signal?.removeEventListener('abort', stop);
  shutdown?.removeEventListener('abort', stop);
  if (late) for (const host of hosts) if (!pending.includes(host) && inFlight.has(`${ctx.config.stateDir}\0${host}`)) pending.push(host);
  return { pending };
}

/** The stale marker of a remote row read from the sample: undefined while the sample is fresh. */
export function hostSampleNote(host: string, at: number | undefined, now: number, absentSince?: number): string | undefined {
  if (absentSince !== undefined) return `okna nie widać na hoście ${host} od ${Math.max(0, Math.floor((now - absentSince) / 1000))} s – stan nieznany, potwierdzam przed oznaczeniem jako zniknięte`;
  if (at === undefined || at > now) return `brak próbki hosta ${host} – stan niepotwierdzony`;
  const age = now - at;
  if (age > HOST_SAMPLE_STALE_MS) return `próbka hosta ${host} sprzed ${Math.floor(age / 1000)} s – dane mogą być nieaktualne`;
  return undefined;
}
