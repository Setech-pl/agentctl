import type { Context } from './context.ts';
import type { TaskRecord } from './taskstore.ts';
import { syncRemoteOnce } from './host-runtime.ts';

/**
 * WATCHSTALL0318 (prod 09.12, 57 min without a fresh snapshot): status collection read remote hosts itself (window listing, pane
 * captures, report/transcript mirrors over SSH). The snapshot waits for status collection, so a host that flapped (8 s connect + 10 s
 * keep-alive, a stuck mux socket) held publication tick after tick. Remote reads now happen here, one sample per host at a time, outside
 * the publication path: status collection reads the last sample (`remoteCachedOnly`) and marks it stale (`hostSampleNote`).
 */
export const HOST_SAMPLE_STEP_MS = 12_000;
/** A host sample older than this is shown as stale on its rows. */
export const HOST_SAMPLE_STALE_MS = 60_000;

const inFlight = new Map<string, Promise<void>>();

async function sampleHost(ctx: Context, host: string, records: readonly TaskRecord[]): Promise<void> {
  const windows = await ctx.hosts.windows(false, records, host);
  const connection = ctx.hosts.connection(host);
  if (connection.unreachable || ctx.runner.now() < connection.retryAt) return;
  // Report and receipt mirrors first (the classification reads them), then the screens of the live windows, one SSH call at a time.
  await Promise.allSettled(records.map(record => syncRemoteOnce(ctx, record)));
  for (const record of records) {
    const info = windows.find(w => w.plain === record.window);
    if (!info || info.exitCode !== undefined) continue;
    if (ctx.runner.now() < ctx.hosts.connection(host).retryAt) return;
    await ctx.tmux.capture(record.window, undefined, windows, record.windowId).catch(() => undefined);
  }
  await ctx.hosts.markSampled(host);
}

/**
 * One bounded pass: every host with open tasks gets a sample unless its previous one is still running (that host is reported as
 * pending and never started twice). Returns within `budgetMs`; a slower host finishes in the background and the next status collection
 * reads its result.
 */
export async function sampleRemoteHosts(ctx: Context, records: readonly TaskRecord[], budgetMs = HOST_SAMPLE_STEP_MS, signal?: AbortSignal): Promise<{ pending: string[] }> {
  if (ctx.runner.dryRun) return { pending: [] };
  const open = records.filter(r => r.host && !r.closed && !r.cancelled && ctx.config.hosts[r.host]);
  const hosts = [...new Set(open.map(r => r.host!))];
  const pending: string[] = [];
  const work = hosts.map(host => {
    const key = `${ctx.config.stateDir}\0${host}`;
    const running = inFlight.get(key);
    if (running) { pending.push(host); return running; }
    const sample = sampleHost(ctx, host, open.filter(r => r.host === host)).catch(() => undefined).finally(() => inFlight.delete(key));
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
    if (signal?.aborted) stop();
  })]);
  clearTimeout(timer);
  signal?.removeEventListener('abort', stop);
  if (late) for (const host of hosts) if (!pending.includes(host) && inFlight.has(`${ctx.config.stateDir}\0${host}`)) pending.push(host);
  return { pending };
}

/** The stale marker of a remote row read from the sample: undefined while the sample is fresh. */
export function hostSampleNote(ctx: Context, host: string, now = ctx.runner.now()): string | undefined {
  const at = ctx.hosts.connection(host).sampledAt;
  if (at === undefined) return `brak próbki hosta ${host} – dane z ostatniego odczytu`;
  const age = now - at;
  if (age > HOST_SAMPLE_STALE_MS) return `próbka hosta ${host} sprzed ${Math.floor(age / 1000)} s – dane mogą być nieaktualne`;
  return undefined;
}
