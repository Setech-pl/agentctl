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

const inFlight = new Map<string, Promise<void>>();

export const hostSampleIdentity = (record: TaskRecord): string =>
  JSON.stringify([record.attemptId, record.started, record.remoteDir]);

async function sampleHost(ctx: Context, host: string, records: readonly TaskRecord[]): Promise<void> {
  const { config, hosts, runner } = ctx;
  const at = runner.now();
  const windows = await hosts.windows(false, records, host, true);
  const connection = hosts.connection(host);
  if (connection.unreachable || runner.now() < connection.retryAt || ctx.config !== config) return;

  const tmux = hosts.tmux(host);
  const byWindow = new Map(windows.map(info => [info.plain, info]));
  const updates = new Map<string, HostTaskSample>();
  const previous = hosts.sampledTasks(host) ?? {};
  const seenBefore = records.filter(record => previous[record.window]?.window && previous[record.window]!.identity === hostSampleIdentity(record));
  const conclusive = connection.listing?.answered === true && connection.listing.at >= at && (seenBefore.length === 0 || seenBefore.some(record => byWindow.has(record.window)));
  let next = 0;
  // Limit concurrent transfers and keep successful observations independent of a failed read on the same host.
  await Promise.all(Array.from({ length: Math.min(4, records.length) }, async () => {
    for (let record = records[next++]; record && commandStageRemaining() > 0 && ctx.config === config; record = records[next++]) {
      try {
        if (!await syncRemoteOnce(ctx, record)) continue;
        const info = byWindow.get(record.window);
        const before = previous[record.window];
        if (!info && !conclusive && before?.window && before.identity === hostSampleIdentity(record)) {
          const since = before.absentSince ?? at;
          // Unknown, not vanished: keep the last window and screen (with their age) until the absence is confirmed.
          if (at - since < HOST_ABSENCE_CONFIRM_MS) { updates.set(record.window, { ...before, absentSince: since }); continue; }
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
