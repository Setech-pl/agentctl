import { createHash } from 'node:crypto';
import { withFileLock } from './file-lock.ts';
import { mirrorPerfResults } from './perf-transfer.ts';
import { recordJournal } from './journal.ts';
import { fetchRemoteBranches } from './host-branches.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { checkReportPath } from './report-path.ts';
import { remoteMirrorScript } from './host-mirror.ts';
import { claudeMessages, codexMessages } from './transcript.ts';
import { sameMessage } from './paste-wrapper.ts';
import { kimiEvents } from './providers/kimi-events.ts';
import { wireObject, wireProtocol, wireTime } from './providers/kimi-usage.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from './context.ts';
import type { GlobalConfig } from './config.ts';
import { HostRunner, HostUnreachable } from './host-runner.ts';
import { knownIcons } from './icons.ts';
import type { Runner } from './runner.ts';
import { cachedRequest } from './response-budget.ts';
import { listTaskRecords, readTaskRecord, setHeaderField, taskFile } from './taskstore.ts';
import type { TaskRecord } from './taskstore.ts';
import { Tmux } from './tmux.ts';
import type { WindowInfo, Capture } from './tmux.ts';
import { firstConnectCommand, reachabilityAfterPing } from './hosts.ts';
import type { HostState } from './hosts.ts';
import { pingHost } from './host-ssh.ts';
import { commandStageRemaining } from './command-stage.ts';
import { shellQuote } from './util.ts';

const liveHostRequest = new AsyncLocalStorage<'preview' | 'confirm'>();
const observing = () => liveHostRequest.getStore() === 'preview';
/** MCP previews may observe remote panes without updating task records or report mirrors. */
export function observeHostWindows<T>(read: () => Promise<T>): Promise<T> {
  return liveHostRequest.run('preview', read);
}

/** MCP confirmations that run inline must verify the actual pane and delivery. */
export function applyWithLiveHosts<T>(write: () => Promise<T>): Promise<T> {
  return liveHostRequest.run('confirm', write);
}

export interface HostTaskSample {
  at: number;
  identity: string;
  window?: WindowInfo;
  screen?: Capture;
  /** VANISH0331: since when listings that are not conclusive no longer show the window; it is kept until the absence is confirmed. */
  absentSince?: number;
}
/** `answered`: the last live listing came from the tmux server itself (exit 0), not "no server running" or "can't find session". */
interface Connection { unreachable: boolean; failures: number; retryAt: number; detail: string; reachabilityState?: HostState; windows: WindowInfo[]; screens?: Record<string, Capture>; sample?: { endpoint: string; tasks: Record<string, HostTaskSample> }; listing?: { at: number; answered: boolean } }

/** Per-context clients, with durable backoff so a watcher restart cannot flood an offline host. */
export class HostRuntime {
  private connections = new Map<string, Connection>();
  readonly runner: Runner;
  readonly config: GlobalConfig;
  constructor(runner: Runner, config: GlobalConfig) { this.runner = runner; this.config = config; }
  hasTrackedHosts(): boolean { return Object.keys(this.config.hosts).length > 0 || this.connections.size > 0 || fs.existsSync(path.join(this.config.stateDir, 'hosts')); }
  async trackHost(name: string): Promise<void> { await this.persist(name); }
  private file(name: string): string { return path.join(this.config.stateDir, 'hosts', `${name}.json`); }
  connection(name: string): Connection {
    let c = this.connections.get(name);
    if (!c) {
      try { const text = fs.readFileSync(this.file(name), 'utf8'); c = JSON.parse(text); this.persisted.set(name, text); } catch { /* first sample */ }
      if (!c || !Array.isArray(c.windows) || !Number.isFinite(c.retryAt)) c = { unreachable: false, failures: 0, retryAt: 0, detail: '', windows: [] };
      if (!c.reachabilityState) Object.assign(c, { unreachable: false, failures: 0, retryAt: 0, detail: '' });
      this.connections.set(name, c);
    }
    if (!this.config.hosts[name]) { c.unreachable = true; c.detail = 'host removed from config; restore its hosts: entry'; }
    return c;
  }
  /** What each host file holds on disk, so an unchanged state is not rewritten (and fsynced) on every windows() call. */
  private readonly persisted = new Map<string, string>();
  private async persist(name: string): Promise<void> {
    if (this.runner.dryRun || observing()) return;
    const text = JSON.stringify(this.connection(name));
    if (this.persisted.get(name) === text) return;
    await this.runner.writeFile(this.file(name), text);
    this.persisted.set(name, text);
  }
  forHost(name: string): HostRunner {
    const host = this.config.hosts[name];
    if (!host) throw new HostUnreachable(name, 'host removed from config; restore its hosts: entry');
    return new HostRunner(this.runner, name, host, async up => {
      if (!up) await this.checkReachability(name);
    });
  }
  private readonly pings = new Map<string, Promise<void>>();
  private async checkReachability(name: string): Promise<void> {
    const host = this.config.hosts[name];
    const c = this.connection(name);
    if (!host || this.runner.now() < c.retryAt || commandStageRemaining() <= 0) return;
    const pending = this.pings.get(name);
    if (pending) return pending;
    const check = (async () => {
      const ping = await pingHost(this.runner, name, host);
      if (ping.state !== 'reachable' && commandStageRemaining() <= 0) return;
      const { state, failures } = reachabilityAfterPing(ping.state, c.failures, c.reachabilityState, host.reachabilityFailures);
      c.reachabilityState = state;
      c.unreachable = state !== 'reachable';
      c.failures = failures;
      c.detail = ping.state === 'reachable' ? '' : `${ping.state}: ${ping.stderr.trim()}`;
      c.retryAt = ping.state === 'reachable' ? 0 : this.runner.now() + 5000;
      await this.persist(name);
    })();
    this.pings.set(name, check);
    try { await check; } finally { this.pings.delete(name); }
  }
  tmux(name: string): Tmux {
    return new Tmux(this.forHost(name), `agentctl-${name}`, { taskRoles: true, icons: knownIcons(this.config.watch.windowIcons), idFor: window => readTaskRecord(this.config, window)?.windowId });
  }
  cachedCapture(name: string, window: string): Capture {
    return this.connection(name).screens?.[window] ?? { code: 1, stdout: '', stderr: 'No host screen sample yet; leave watch running' };
  }
  async rememberCapture(name: string, window: string, screen: Capture): Promise<void> {
    if (screen.code !== 0) return;
    (this.connection(name).screens ??= {})[window] = { ...screen, stdout: screen.stdout.slice(-256 * 1024) };
    await this.persist(name);
  }
  private sampleEndpoint(name: string): string | undefined {
    const host = this.config.hosts[name];
    if (host) return createHash('sha256').update(JSON.stringify([host.ssh, host.port, host.identityFile, host.workDir])).digest('hex');
  }
  sampledTasks(name: string): Record<string, HostTaskSample> | undefined {
    const sample = this.connection(name).sample;
    return sample && sample.endpoint === this.sampleEndpoint(name) ? sample.tasks : undefined;
  }
  /** Publish each complete task observation, keeping earlier observations for tasks whose read failed. */
  async markSampled(name: string, open: readonly TaskRecord[], updates: Map<string, HostTaskSample>): Promise<void> {
    const endpoint = this.sampleEndpoint(name);
    if (!endpoint) return;
    const connection = this.connection(name);
    const previous = this.sampledTasks(name);
    const sampled = open.flatMap(record => {
      const task = updates.get(record.window) ?? previous?.[record.window];
      return task ? [[record.window, task] as const] : [];
    });
    connection.sample = { endpoint, tasks: Object.fromEntries(sampled) };
    connection.windows = sampled.flatMap(([, task]) => task.window ? [task.window] : []);
    connection.screens = Object.fromEntries(sampled.flatMap(([window, task]) => task.screen ? [[window, task.screen]] : []));
    await this.persist(name);
  }
  /**
   * VANISH0331: one live listing of a host's task windows (also inside a cached MCP request), and whether the tmux server itself answered.
   * undefined: the host did not answer (unreachable, backing off, or the listing failed) – nothing is known about its windows.
   */
  async liveWindows(name: string): Promise<{ windows: WindowInfo[]; answered: boolean; names: ReadonlySet<string> } | undefined> {
    if (this.connection(name).unreachable || this.runner.now() < this.connection(name).retryAt) return undefined;
    const asked = this.runner.now();
    try {
      // AMBIGUOUS0333: every name the server listed, also windows whose identity was too ambiguous to adopt.
      const names = new Set<string>();
      const windows = await this.windows(false, undefined, name, true, names);
      const c = this.connection(name);
      if (c.unreachable || !c.listing || c.listing.at < asked) return undefined;
      // The server's own list is the truth for every reader of the cached listing (limits, a resume's occupied windows).
      if (c.listing.answered) { c.windows = windows; await this.persist(name); }
      return { windows, answered: c.listing.answered, names };
    } catch { return undefined; }
  }
  /** REMOTEPEEK0279: the windows of one host read now, also inside a cached (MCP) request: peek and send must not trust a stale listing. */
  async windowsOf(name: string): Promise<WindowInfo[]> {
    return this.windows(false, undefined, name);
  }
  async windows(cachedOnly = false, current?: readonly TaskRecord[], only?: string, forSample = false, seen?: Set<string>): Promise<WindowInfo[]> {
    if (!this.hasTrackedHosts()) return [];
    const records = (current ?? listTaskRecords(this.config)).filter(r => r.host && !r.closed && !r.cancelled && (only === undefined || r.host === only));
    const names = [...new Set(records.map(r => r.host!))];
    return (await Promise.all(names.map(async name => {
      const c = this.connection(name);
      if (cachedOnly || only === undefined && cachedRequest() && !liveHostRequest.getStore() || this.runner.now() < c.retryAt) return c.windows;
      if (c.retryAt) {
        await this.checkReachability(name);
        if (c.retryAt) return c.windows;
      }
      try {
        // VANISH0331: every live listing must be the server's own answer or tmux's "no server/session": a failed listing (exit 1 from
        // a host waking up, a killed ssh child) is unknown and keeps the last windows instead of emptying them.
        const listing = await this.tmux(name).windowListing(true);
        const discovered = listing.infos;
        for (const info of discovered) seen?.add(info.plain);
        c.listing = { at: this.runner.now(), answered: listing.answered };
        const windows: WindowInfo[] = [];
        for (const record of records.filter(r => r.host === name)) {
          const matches = discovered.filter(w => w.role === record.window || w.plain === record.window);
          // REMOTEPEEK0279: a leftover window of an earlier attempt made the identity ambiguous and hid the task's own window; the
          // window ID the record holds settles it. Without that ID an ambiguous identity is still never adopted.
          const found = matches.length === 1 ? matches[0] : matches.find(w => record.windowId !== undefined && w.id === record.windowId);
          if (!found) continue;
          windows.push({ ...found, plain: record.window, host: name });
          if (!observing() && found.id && found.id !== record.windowId) await setHeaderField(this.runner, taskFile(this.config, record.window), 'window_id', found.id);
        }
        if (forSample) return windows;
        // LISTING0333: tmux's "no server running" / "can't find session" is not the server's own list (VANISH0331): the caller gets the
        // empty answer, but the stored windows that limits and cached reads use stay until a listing the server gave, or the sampler's
        // confirmed absence, replaces them.
        if (!listing.answered) return windows;
        c.windows = windows;
      }
      catch (error) {
        if (forSample) throw error;
        if (!(error instanceof HostUnreachable)) return c.windows;
      }
      await this.persist(name);
      return c.windows;
    }))).flat();
  }
}

/** All task-window methods route by the durable record, never by tmux ID (IDs collide across servers). */
export function taskTmux(local: Tmux, hosts: HostRuntime, config: GlobalConfig): Tmux {
  const routed = new Set(['target', 'targetFor', 'newSession', 'newWindow', 'startWindow', 'paneDead', 'respawn', 'typeCommand', 'sendKey', 'pressEnter', 'pasteText', 'submitPrompt', 'capture', 'selectWindow', 'killWindow']);
  return new Proxy(local, {
    get(target, key) {
      if (key === 'windows' || key === 'listWindows') {
        const windows = target.windows.bind(target);
        return async () => { const all = [...await windows(), ...await hosts.windows()]; return key === 'windows' ? all : all.map(w => w.plain); };
      }
      if (typeof key === 'string' && routed.has(key)) {
        const localMethod = Reflect.get(target, key) as Function;
        return (...args: unknown[]) => {
          const window = String(args[0]);
          const host = readTaskRecord(config, window)?.host;
          if (host && key === 'capture' && cachedRequest() && !liveHostRequest.getStore()) return Promise.resolve(hosts.cachedCapture(host, window));
          const listedCapture = host && key === 'capture' && Array.isArray(args[2]) && !args[4];
          if (listedCapture && hosts.runner.now() < hosts.connection(host).retryAt) return Promise.resolve(hosts.cachedCapture(host, window));
          const client = host ? hosts.tmux(host) : target;
          // A caller may pass the aggregate listing; remote capture/lookup must see only this host's windows.
          if (host && key === 'capture' && Array.isArray(args[2])) args[2] = (args[2] as WindowInfo[]).filter(w => w.host === host);
          if (host && key === 'targetFor' && Array.isArray(args[1])) args[1] = (args[1] as WindowInfo[]).filter(w => w.host === host);
          const result = (host ? client[key as keyof Tmux] as Function : localMethod).apply(client, args);
          if (host && key === 'capture' && !observing()) return Promise.resolve(result).then(async screen => {
            await hosts.rememberCapture(host, window, screen);
            const record = readTaskRecord(config, window);
            // WATCHHOST0279: a capture never waits longer than its budget for the task's mirror (a hung host held every capture).
            if (record) await withinBudget(syncRemoteOnce({ runner: hosts.runner, config, hosts } as Context, record), CAPTURE_SYNC_BUDGET_MS);
            return screen;
          }).catch(error => {
            if (listedCapture && error instanceof HostUnreachable && !hosts.connection(host).unreachable) return hosts.cachedCapture(host, window);
            throw error;
          });
          return result;
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function remoteAttachHint(config: GlobalConfig, record: Pick<TaskRecord, 'host' | 'window'> & { windowId?: string }): string | undefined {
  const host = record.host && config.hosts[record.host];
  if (!host) return record.host ? `restore hosts.${record.host} in config` : undefined;
  const id = record.windowId ?? readTaskRecord(config, record.window)?.windowId;
  return `${firstConnectCommand(host).replace(/^ssh /, 'ssh -t ')} ${shellQuote(`tmux attach -t =agentctl-${record.host}:${id ?? record.window}`)}`;
}

async function syncRemoteReport(ctx: Context, record: TaskRecord, text: string | undefined, closing: boolean): Promise<boolean> {
  const state = path.join(ctx.config.stateDir, record.window, 'remote-transfers.json');
  return withFileLock(`${state}.lock`, async () => {
    if (typeof text !== 'string') {
      if (closing) await fetchRemoteBranches(ctx, record);
      return false;
    }
    checkReportPath(ctx.config, record, record.report);
    let previous: string | undefined;
    try { previous = fs.readFileSync(record.report, 'utf8'); } catch { /* first report */ }
    const hash = createHash('sha256').update(text).digest('hex');
    let receipt: { hash?: string; branch?: boolean; perf?: boolean; retryAt?: number } = {};
    try { receipt = JSON.parse(fs.readFileSync(state, 'utf8')); } catch { /* first transfer */ }
    if (receipt.hash !== hash) receipt = { hash };
    const isComplete = !record.attemptId || text.includes(`<!-- agentctl:attempt ${record.attemptId} -->`) && /<!-- agentctl:report-end -->\s*$/.test(text);
    const now = ctx.runner.now();
    if (closing || isComplete && (receipt.retryAt ?? 0) <= now && (!receipt.branch || record.perf && !receipt.perf)) {
      if (closing || !receipt.branch) receipt.branch = await fetchRemoteBranches(ctx, record);
      if (record.perf && isComplete && !receipt.perf) {
        try {
          await mirrorPerfResults(ctx, record);
          receipt.perf = true;
        } catch (error) {
          await recordJournal(ctx, { kind: 'perf-transfer', task: record.task, text: `[${record.host}] transfer wyników perf: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
      receipt.retryAt = now + 30_000;
      await ctx.runner.writeFile(state, JSON.stringify(receipt));
    }
    if (previous === text) return false;
    await ctx.runner.mkdir(path.dirname(record.report));
    await ctx.runner.writeFile(record.report, text);
    return true;
  });
}

/** WATCHHOST0279: how long a status collection waits for the remote mirrors, and a single capture for its task's mirror. */
export const REMOTE_SYNC_BUDGET_MS = 8000;
export const CAPTURE_SYNC_BUDGET_MS = 2000;
const remoteSyncs = new Map<string, Promise<boolean>>();
/** One remote mirror read per task at a time: a caller joins a read still in flight instead of starting another. */
export function syncRemoteOnce(ctx: Context, record: TaskRecord): Promise<boolean> {
  const key = `${ctx.config.stateDir}\0${record.window}\0${record.attemptId ?? record.started}`;
  let running = remoteSyncs.get(key);
  if (!running) {
    running = syncRemoteFiles(ctx, record, false, true).then(() => true, () => false).finally(() => remoteSyncs.delete(key));
    remoteSyncs.set(key, running);
  }
  return running;
}
async function withinBudget(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, ms); timer.unref?.(); })]);
  clearTimeout(timer);
}

/** Canonical report mirror and hook receipts. Missing files are normal; SSH loss is never a missing window. */
export async function syncRemoteFiles(ctx: Context, record: TaskRecord, closing = false, requireRead = false): Promise<boolean> {
  if (!record.host || !record.remoteReport || !record.remoteDir || ctx.runner.dryRun || cachedRequest()) return false;
  const connection = ctx.hosts.connection(record.host);
  if (ctx.runner.now() < connection.retryAt) {
    if (requireRead) throw new HostUnreachable(record.host, connection.detail);
    return false;
  }
  const remote = ctx.hosts.forHost(record.host);
  // Read one bounded JSON envelope; files use a rename on the host, so partial transfers cannot replace the mirror.
  const script = remoteMirrorScript(record);
  try {
    const r = await remote.checked('node', ['-e', script], { readOnly: true });
    const data = JSON.parse(r.stdout) as { report?: string; receipt?: string; transcript?: string; wire?: string };
    const current = readTaskRecord(ctx.config, record.window);
    if (!closing && (!current || current.attemptId !== record.attemptId || current.started !== record.started || current.host !== record.host || current.remoteDir !== record.remoteDir)) {
      if (requireRead) throw new Error('Remote task changed during mirror read');
      return false;
    }
    const changed = typeof data.report === 'string' || closing ? await syncRemoteReport(ctx, record, data.report, closing) : false;
    if (typeof data.receipt === 'string') {
      const receipt = JSON.parse(data.receipt);
      if (receipt.attempt === record.attemptId) {
        if (receipt.event?.outcome === 'turn-complete' && typeof receipt.event.at === 'string' && receipt.event.at !== record.turnEndedAt) await setHeaderField(ctx.runner, taskFile(ctx.config, record.window), 'turn_ended_at', receipt.event.at);
        if (receipt.event) await ctx.runner.writeFile(path.join(ctx.config.stateDir, record.window, 'event.json'), JSON.stringify(receipt.event));
        if (receipt.evidence?.deliveryId === record.deliveryId) await ctx.runner.writeFile(path.join(ctx.config.stateDir, record.window, 'delivery-evidence.json'), JSON.stringify({ ...receipt.evidence, at: new Date(ctx.runner.now()).toISOString() }));
      }
    }
    if (record.pendingPrompt && record.deliveryStartedAt && data.transcript && (record.agent === 'codex' || record.agent === 'claude' || record.agent === 'glm')) {
      const agent = record.agent;
      const rows = agent === 'codex' ? codexMessages(data.transcript) : claudeMessages(data.transcript).filter(row => row.kind === 'user' && !row.ambiguous);
      const seen = rows.some(row => row.at >= Date.parse(record.deliveryStartedAt!) && sameMessage(row.text, record.pendingPrompt!, agent));
      if (seen) await ctx.runner.writeFile(path.join(ctx.config.stateDir, record.window, 'delivery-evidence.json'), JSON.stringify({ deliveryId: record.deliveryId, accepted: true, at: new Date(ctx.runner.now()).toISOString() }));
    }
    if (data.wire && record.agent === 'kimi') {
      let protocol: string | undefined;
      for (const line of data.wire.split('\n')) {
        const row = wireObject(line);
        if (!row) continue;
        protocol = wireProtocol(row) ?? protocol;
        if (protocol !== '1.5') continue;
        const ms = wireTime(row);
        if (ms === null || ms < Date.parse(record.attemptStarted ?? record.started)) continue;
        const at = new Date(ms).toISOString();
        const event = kimiEvents.parse({ payload: row });
        if (event?.outcome === 'turn-complete' && at !== record.turnEndedAt) await setHeaderField(ctx.runner, taskFile(ctx.config, record.window), 'turn_ended_at', at);
        if (event && event.outcome !== 'ignored') await ctx.runner.writeFile(path.join(ctx.config.stateDir, record.window, 'event.json'), JSON.stringify({ outcome: event.outcome === 'idle' ? 'turn-complete' : event.outcome, type: event.type, text: event.text, at }));
        if (record.deliveryStartedAt && ms >= Date.parse(record.deliveryStartedAt) && kimiEvents.acknowledgesPrompt?.({ payload: row, prompt: record.pendingPrompt })) await ctx.runner.writeFile(path.join(ctx.config.stateDir, record.window, 'delivery-evidence.json'), JSON.stringify({ deliveryId: record.deliveryId, accepted: true, at: new Date(ctx.runner.now()).toISOString() }));
      }
    }
    return changed;
  } catch (error) { if (!requireRead && error instanceof HostUnreachable) return false; throw error; }
}

export async function prepareRemoteDelivery(ctx: Context, record: TaskRecord): Promise<void> {
  if (!record.host || !record.remoteDir) return;
  await ctx.hosts.forHost(record.host).writeFile(path.posix.join(record.remoteDir, 'delivery.json'), JSON.stringify({ id: record.deliveryId, prompt: record.pendingPrompt, attempt: record.attemptId }));
}
