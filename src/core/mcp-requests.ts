import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile, atomicWriteFileAsync } from './atomic-file.ts';
import type { GlobalConfig } from './config.ts';
import type { Context } from './context.ts';
import { tryFileLock, withFileLock } from './file-lock.ts';
import { indexedJournalChange, journalChangeIds, readJournal, recordJournalChanges } from './journal.ts';
import type { Notifier } from './notify.ts';
import { watchAlive } from './queue.ts';
import { withoutResponseBudget } from './response-budget.ts';
import { errorMessage } from './util.ts';
import type { GcPlan } from './gc.ts';

/*
 * P93b: the confirm of an MCP write that can wait on start.lock, git, tmux or a scan of every task (unblock, queue_up, queue_rm, queue_retry,
 * close, cancel, send, mark, hide/unhide, archive, cohort_*) answers within the 8 s response budget on a loaded host. It records the request
 * here, one file per request under a short lock (never start.lock), and returns. The watcher applies the pending requests at its next tick,
 * outside any response budget: it computes the scope of the preview again (a changed scope is refused, as the synchronous confirm refused it),
 * runs the operation and records an `mcp-applied` event, or an `mcp-failed` event and a notification.
 */

export type McpRequestStatus = 'pending' | 'applying' | 'done' | 'failed';

export interface McpRequest {
  id: string;
  /** The order of the confirms: the watcher applies the requests in it (two confirms of one millisecond included). */
  seq: number;
  tool: string;
  /** The arguments the preview validated, without confirm and preview_token. */
  args: Record<string, unknown>;
  /** The scope identity of the preview; the watcher computes the scope again and refuses a changed one. null: the tool has no preview scope. */
  scope: string | null;
  /** Canonical resource keys from the confirmed preview, persisted with the request. */
  resources?: string[] | '*';
  /** A terminal outcome stays in the outbox until its journal entry is durable. */
  eventPending?: boolean;
  /** The preview's argument key (audit) and its token: a repeated confirm of one token records one request. */
  key: string;
  token?: string;
  /** What the events name: the task(s), the cohort or the operation. */
  label: string;
  /** The one task the request is about, when there is one (events_since filters by task and cohort). */
  task?: string;
  requestedAt: string;
  status: McpRequestStatus;
  appliedAt?: string;
  /** done: the first lines of what the operation answered; failed: why nothing (or not everything) was done. */
  result?: string;
  error?: string;
}

/** `<config dir>/mcp-requests/<id>.json`. */
export const mcpRequestDir = (config: Pick<GlobalConfig, 'path'>): string => path.join(path.dirname(config.path), 'mcp-requests');
const requestFile = (config: Pick<GlobalConfig, 'path'>, id: string): string => path.join(mcpRequestDir(config), `${id}.json`);
export const gcPreviewPlanFile = (config: Pick<GlobalConfig, 'path'>, id: string): string => path.join(mcpRequestDir(config), `${id}.gc-plan`);

export function readMcpRequest(config: Pick<GlobalConfig, 'path'>, id: string): McpRequest | undefined {
  if (!/^[a-f0-9-]{36}$/.test(id)) return undefined;
  try {
    const request = JSON.parse(fs.readFileSync(requestFile(config, id), 'utf8')) as McpRequest;
    if (request.id === id) return request;
  } catch { /* unavailable or expired */ }
  return undefined;
}

/** How long applied and failed requests stay readable (queue of events_since covers the rest). */
const KEEP_MS = 7 * 24 * 3600_000;

export function readMcpRequests(config: Pick<GlobalConfig, 'path'>): McpRequest[] {
  let names: string[];
  try { names = fs.readdirSync(mcpRequestDir(config)).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out: McpRequest[] = [];
  for (const name of names) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(mcpRequestDir(config), name), 'utf8')) as McpRequest;
      if (typeof data.id === 'string' && typeof data.tool === 'string' && typeof data.requestedAt === 'string' && data.args && typeof data.args === 'object') out.push(data);
    } catch { /* removed or half written: the writer is atomic, so a later read sees it */ }
  }
  return out.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || a.requestedAt.localeCompare(b.requestedAt) || a.id.localeCompare(b.id));
}

/** readMcpRequests without blocking the event loop: the watcher's write loop reads the folder every second. */
export async function readMcpRequestsAsync(config: Pick<GlobalConfig, 'path'>): Promise<McpRequest[]> {
  let names: string[];
  try { names = (await fs.promises.readdir(mcpRequestDir(config))).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = await Promise.all(names.map(async (name) => {
    try {
      const data = JSON.parse(await fs.promises.readFile(path.join(mcpRequestDir(config), name), 'utf8')) as McpRequest;
      return typeof data.id === 'string' && typeof data.tool === 'string' && typeof data.requestedAt === 'string' && data.args && typeof data.args === 'object' ? data : undefined;
    } catch { return undefined; }
  }));
  return out.filter((r): r is McpRequest => r !== undefined)
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || a.requestedAt.localeCompare(b.requestedAt) || a.id.localeCompare(b.id));
}

async function readMcpRequestAsync(config: Pick<GlobalConfig, 'path'>, id: string): Promise<McpRequest | undefined> {
  try {
    const request = JSON.parse(await fs.promises.readFile(requestFile(config, id), 'utf8')) as McpRequest;
    if (request.id === id) return request;
  } catch { /* unavailable or expired */ }
  return undefined;
}

/** The short lock of the request directory: held for one read and one file write, never across git, tmux or a start. */
function withRequestLock<T>(ctx: Context, action: () => Promise<T>): Promise<T> {
  return withFileLock(path.join(ctx.config.stateDir, 'mcp-requests.lock'), action);
}

/** The confirm's write (MCP server): synchronous, it answers within the response budget without waiting for the threadpool. */
function writeRequest(config: Pick<GlobalConfig, 'path'>, request: McpRequest): void {
  fs.mkdirSync(mcpRequestDir(config), { recursive: true });
  atomicWriteFile(requestFile(config, request.id), `${JSON.stringify(request, null, 2)}\n`);
}

/** The watcher's writes (claim, result): off the event loop, so the write loop and the heartbeat keep running during an fsync. */
async function writeRequestAsync(config: Pick<GlobalConfig, 'path'>, request: McpRequest): Promise<void> {
  await fs.promises.mkdir(mcpRequestDir(config), { recursive: true });
  await atomicWriteFileAsync(requestFile(config, request.id), `${JSON.stringify(request, null, 2)}\n`);
}

/** A confirm hands its write to the watcher only when one runs (else nothing would apply it) and the run is real. */
export function deferMcpWrites(ctx: Context): boolean {
  return !ctx.runner.dryRun && watchAlive(ctx.config, ctx.runner.now());
}

/** Record a confirmed write for the watcher. A token that was recorded already returns that request (`existing`), nothing is added. */
export async function recordMcpRequest(ctx: Context, input: Omit<McpRequest, 'id' | 'seq' | 'requestedAt' | 'status'>): Promise<{ request: McpRequest; existing: boolean }> {
  return withRequestLock(ctx, async () => {
    const all = readMcpRequests(ctx.config);
    const known = input.token ? all.find((r) => r.token === input.token) : input.tool === 'gc_preview' ? all.find(r => r.tool === input.tool && r.key === input.key && (r.status === 'pending' || r.status === 'applying')) : undefined;
    if (known) return { request: known, existing: true };
    const seq = all.reduce((n, r) => Math.max(n, r.seq ?? 0), 0) + 1;
    const request: McpRequest = { ...input, id: randomUUID(), seq, requestedAt: new Date(ctx.runner.now()).toISOString(), status: 'pending' };
    writeRequest(ctx.config, request);
    return { request, existing: false };
  });
}

/** A watcher-generated proposal uses the same durable request and plan files as an on-demand preview. */
export async function saveGcProposal(ctx: Context, key: string, label: string, plan: GcPlan): Promise<McpRequest> {
  return withRequestLock(ctx, async () => {
    const all = readMcpRequests(ctx.config);
    const known = all.find(r => r.tool === 'gc_preview' && r.key === key && r.status === 'done');
    if (known) return known;
    const at = ctx.runner.now();
    const iso = new Date(at).toISOString();
    const request: McpRequest = { id: randomUUID(), seq: (all.at(-1)?.seq ?? 0) + 1, tool: 'gc_preview', args: {}, scope: null, key, label, requestedAt: iso, appliedAt: iso, status: 'done', eventPending: false };
    fs.mkdirSync(mcpRequestDir(ctx.config), { recursive: true });
    atomicWriteFile(gcPreviewPlanFile(ctx.config, request.id), JSON.stringify({ at, plan }));
    writeRequest(ctx.config, request);
    return request;
  });
}

/** "close NC-1: przyjęte – watch wykona przy najbliższym ticku": what the confirm answers. */
export function acceptedText(config: Pick<GlobalConfig, 'watch'>, request: McpRequest, existing: boolean): string {
  return `${existing ? 'already accepted' : 'Accepted'}: ${request.tool} ${request.label} (request ${request.id.slice(0, 8)}). The watcher applies it within seconds on its own write loop (with no write loop, at its next tick, about ${config.watch.interval} s), not this call: ` +
    'it checks the scope of the preview again, then does it. Follow it with events_since: "MCP WYKONANE" when it is done, "MCP BŁĄD" with the reason (and a notification) when it was refused or failed; then preview again. Calling confirm again with the same preview_token records nothing twice.';
}

const firstLines = (text: string, n = 6): string => text.split('\n').filter((l) => l.trim() !== '').slice(0, n).join('\n').slice(0, 2000);

export interface ApplyOptions {
  log?: ((line: string) => Promise<void> | void) | undefined;
}

type Apply = (request: McpRequest) => Promise<{ text: string; announce?: string }>;
const applyLock = (ctx: Context): string => path.join(ctx.config.stateDir, 'mcp-apply.lock');
const nowIso = (ctx: Context): string => new Date(ctx.runner.now()).toISOString();

function interrupted(ctx: Context, request: McpRequest): McpRequest {
  return { ...request, status: 'failed', appliedAt: nowIso(ctx),
    error: 'interrupted: the watcher stopped while applying it; check status and preview again' };
}

const terminal = (request: McpRequest): boolean => request.status === 'done' || request.status === 'failed';
const needsEvent = (request: McpRequest): boolean =>
  terminal(request) && request.eventPending !== false && !(request.tool === 'gc_preview' && !request.result && request.status === 'done');

/**
 * pending → applying, durable before the request runs. Only the holder of mcp-apply.lock claims, and a confirm only creates new request
 * files, so the claim takes no request lock: a confirm never waits for the watcher's fsync.
 */
async function claimRequest(ctx: Context, id: string): Promise<McpRequest | undefined> {
  const fresh = await readMcpRequestAsync(ctx.config, id);
  if (fresh?.status !== 'pending') return undefined;
  const applying: McpRequest = { ...fresh, status: 'applying' };
  await writeRequestAsync(ctx.config, applying);
  return applying;
}

async function applyClaimed(ctx: Context, notifier: Notifier, apply: Apply, claimed: McpRequest, opts: ApplyOptions): Promise<McpRequest> {
  let next: McpRequest;
  try {
    const done = await apply(claimed);
    next = { ...claimed, status: 'done', appliedAt: nowIso(ctx), result: firstLines(done.announce ?? done.text) };
  } catch (e) {
    next = { ...claimed, status: 'failed', appliedAt: nowIso(ctx), error: errorMessage(e) };
  }
  return finish(ctx, notifier, next, opts);
}

async function expireRequests(ctx: Context): Promise<void> {
  for (const old of await readMcpRequestsAsync(ctx.config)) {
    if (terminal(old) && !needsEvent(old) && ctx.runner.now() - Date.parse(old.appliedAt ?? old.requestedAt) > KEEP_MS) {
      if (old.tool === 'gc_preview') await fs.promises.rm(gcPreviewPlanFile(ctx.config, old.id), { force: true });
      await fs.promises.rm(requestFile(ctx.config, old.id), { force: true });
    }
  }
}

/**
 * The synchronous half (a tick without the write loop, tests, the CLI queue tick): apply every pending request, oldest first. A request is
 * marked `applying` before it runs, so a watcher that dies in the middle never runs it a second time (it becomes failed, "interrupted", and
 * the chat previews again). Done and failed requests are kept for a week.
 */
export async function applyMcpRequests(ctx: Context, notifier: Notifier, apply: Apply, opts: ApplyOptions = {}): Promise<McpRequest[]> {
  if (ctx.runner.dryRun) return [];
  // Both watch and its queue step can reach this path while a long plan is still running; the write loop holds the lock while it runs.
  const release = tryFileLock(applyLock(ctx));
  if (!release) return [];
  try {
    const finished: McpRequest[] = [];
    for (const request of await readMcpRequestsAsync(ctx.config)) {
      if (request.status === 'applying') finished.push(await finish(ctx, notifier, interrupted(ctx, request), opts));
      else if (needsEvent(request)) await publishFinal(ctx, notifier, request, opts);
      else if (request.status === 'pending') {
        const claimed = await claimRequest(ctx, request.id);
        if (claimed) finished.push(await applyClaimed(ctx, notifier, apply, claimed, opts));
      }
    }
    await expireRequests(ctx);
    return finished;
  } finally {
    release();
  }
}

/**
 * WRITEQ0298: what a request must wait for. Requests about one task, one cohort, the queue line or GC run in confirm order; requests about
 * different resources do not wait for each other (a close is not held behind a long GC plan). `*`: archive moves state of many tasks and
 * waits for, and holds, everything.
 */
export function mcpRequestResources(request: Pick<McpRequest, 'tool' | 'args' | 'task' | 'resources'> & Partial<Pick<McpRequest, 'scope'>>): string[] | '*' {
  if (request.resources) return request.resources;
  const { tool, args } = request;
  // Old confirmed previews did not persist their resolved keys. Serialize their replay with all other writes.
  if (typeof request.scope === 'string' || (tool === 'send' && args.enter_only)) return '*';
  if (tool === 'archive' || tool === 'cohort_archive') return '*';
  const keys = new Set<string>();
  const tasks = [request.task, args.task, ...(Array.isArray(args.tasks) ? args.tasks : [])];
  for (const task of tasks) if (typeof task === 'string' && task) keys.add(`task:${task.toUpperCase()}`);
  for (const cohort of [args.cohort, ...(Array.isArray(args.cohorts) ? args.cohorts : [])]) if (typeof cohort === 'string' && cohort) keys.add(`cohort:${cohort.toLowerCase()}`);
  // Adding and reordering change the line itself; queue_rm, queue_retry and unblock change one entry (its task key orders them).
  if (tool === 'queue' || tool === 'queue_up') keys.add('queue');
  if (tool === 'gc' || tool === 'gc_preview') keys.add('gc');
  if (!keys.size) keys.add(`tool:${tool}`);
  return [...keys];
}

/** One promise chain per resource; a job starts when the earlier jobs of each of its resources settled. */
export class ResourceChains {
  private readonly tails = new Map<string, Promise<void>>();
  run<T>(resources: string[] | '*', job: () => Promise<T>): Promise<T> {
    const keys = resources === '*' ? ['*'] : resources;
    const before = resources === '*' ? [...this.tails.values()] : [...keys.map((k) => this.tails.get(k)), this.tails.get('*')];
    const result = Promise.allSettled(before).then(job);
    const tail = result.then(() => undefined, () => undefined);
    for (const key of keys) this.tails.set(key, tail);
    void tail.then(() => { for (const key of keys) if (this.tails.get(key) === tail) this.tails.delete(key); });
    return result;
  }
}

export interface McpWriteLoopOptions extends ApplyOptions {
  /** Fallback when the folder watch misses a change; default 1 s. */
  pollMs?: number;
  /** Called at every poll, independent of the watch tick (the heartbeat). */
  pulse?: () => Promise<void> | void;
}

/**
 * WRITEQ0298: the watch process applies accepted MCP writes on its own loop, woken by a watch of the request folder and a 1 s poll. It
 * never waits for the tick, status collection or a maintenance child. It holds mcp-apply.lock while it runs, so a request is applied
 * by one process only; on taking the lock it fails requests a dead watcher left `applying` (never applied twice) and applies the
 * pending ones (nothing accepted is lost by a restart).
 */
export class McpWriteLoop {
  private readonly chains = new ResourceChains();
  private readonly scheduled = new Set<string>();
  private readonly final = new Set<string>();
  private readonly jobs = new Set<Promise<unknown>>();
  private release: (() => void) | undefined;
  private watcher: fs.FSWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private passing: Promise<void> | undefined;
  private again = false;
  private stopped = false;
  private expiredAt = -Infinity;
  private pulsing = false;
  private readonly ctx: Context;
  private readonly notifier: Notifier;
  private readonly apply: Apply;
  private readonly opts: McpWriteLoopOptions;

  constructor(ctx: Context, notifier: Notifier, apply: Apply, opts: McpWriteLoopOptions = {}) {
    this.ctx = ctx; this.notifier = notifier; this.apply = apply; this.opts = opts;
  }

  start(): void {
    if (this.ctx.runner.dryRun) return;
    try {
      fs.mkdirSync(mcpRequestDir(this.ctx.config), { recursive: true });
      this.watcher = fs.watch(mcpRequestDir(this.ctx.config), (_event, file) => {
        if (!file || /^[a-f0-9-]{36}\.json$/.test(file)) this.kick();
      });
      this.watcher.on('error', () => undefined);
      // WRITEQHANG0333: the loop never keeps its process alive (the watch lives by its tick loop); a loop left running after an
      // error kept a process, and a test file whose assertion failed before stop(), running forever.
      this.watcher.unref();
    } catch { /* no folder watch here: the poll applies */ }
    this.timer = setInterval(() => {
      this.kick();
      if (this.opts.pulse && !this.pulsing) {
        this.pulsing = true;
        void Promise.resolve().then(this.opts.pulse).catch(() => undefined).finally(() => { this.pulsing = false; });
      }
    }, this.opts.pollMs ?? 1000);
    this.timer.unref();
    this.kick();
  }

  /** Look at the folder now (coalesced with a pass already running). */
  kick(): void {
    if (this.stopped) return;
    if (this.passing) { this.again = true; return; }
    this.passing = this.pass().catch((e: unknown) => this.log(`mcp: ${errorMessage(e)}`)).finally(() => {
      this.passing = undefined;
      if (this.again) { this.again = false; this.kick(); }
    });
  }

  /**
   * Every request scheduled so far has settled. WRITEQIDLE0330: the pass running now is awaited (it may schedule requests), but not the
   * passes the poll starts later: while a pass took longer than the poll interval, a running loop always had a next pass and this never
   * returned.
   */
  async idle(): Promise<void> {
    let pass = this.passing;
    while (pass || this.jobs.size) {
      await Promise.allSettled([pass, ...this.jobs]);
      pass = undefined;
    }
  }

  /** Stop looking; the requests already running finish (a started close is not abandoned half way), the rest stay pending. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.watcher?.close();
    if (this.timer) clearInterval(this.timer);
    await this.idle();
    this.release?.();
    this.release = undefined;
  }

  private async log(line: string): Promise<void> { try { await this.opts.log?.(line); } catch { /* the log is not worth a lost write */ } }

  private async pass(): Promise<void> {
    if (!this.release) {
      this.release = tryFileLock(applyLock(this.ctx));
      if (!this.release) return;
    }
    // Done and failed requests never change again: a pass reads only the files that may still be pending.
    let names: string[];
    try { names = (await fs.promises.readdir(mcpRequestDir(this.ctx.config))).filter((n) => n.endsWith('.json')); } catch { return; }
    for (const name of this.final) if (!names.includes(name)) this.final.delete(name);
    const requests = (await Promise.all(names.filter((n) => !this.final.has(n)).map(async (name) => {
      try {
        const request = JSON.parse(await fs.promises.readFile(path.join(mcpRequestDir(this.ctx.config), name), 'utf8')) as McpRequest;
        if (terminal(request) && !needsEvent(request)) this.final.add(name);
        return typeof request.id === 'string' && (request.status === 'pending' || request.status === 'applying' || needsEvent(request)) ? request : undefined;
      } catch { return undefined; }
    }))).filter((r): r is McpRequest => r !== undefined).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || a.requestedAt.localeCompare(b.requestedAt) || a.id.localeCompare(b.id));
    for (const request of requests) {
      if (this.scheduled.has(request.id) || this.stopped) continue;
      this.schedule(request);
    }
    if (this.ctx.runner.now() - this.expiredAt >= 60 * 60_000) {
      this.expiredAt = this.ctx.runner.now();
      await expireRequests(this.ctx);
    }
  }

  private schedule(request: McpRequest): void {
    this.scheduled.add(request.id);
    // Outside any response budget, like the tick stage it replaces.
    const job = this.chains.run(mcpRequestResources(request), () => withoutResponseBudget(async () => {
      if (this.stopped) return;
      const fresh = request.status === 'pending' ? request : await readMcpRequestAsync(this.ctx.config, request.id);
      if (!fresh) return;
      if (needsEvent(fresh)) await publishFinal(this.ctx, this.notifier, fresh, this.opts);
      else if (fresh.status === 'applying') await finish(this.ctx, this.notifier, interrupted(this.ctx, fresh), this.opts);
      else {
        const claimed = await claimRequest(this.ctx, fresh.id);
        if (claimed) await applyClaimed(this.ctx, this.notifier, this.apply, claimed, this.opts);
      }
    })).catch((e: unknown) => this.log(`mcp: ${request.tool} ${request.label}: ${errorMessage(e)}`)).finally(() => {
      this.scheduled.delete(request.id);
      this.jobs.delete(job);
    });
    this.jobs.add(job);
  }
}

async function finish(ctx: Context, notifier: Notifier, request: McpRequest, opts: ApplyOptions): Promise<McpRequest> {
  const final = { ...request, eventPending: true };
  await writeRequestAsync(ctx.config, final);
  return publishFinal(ctx, notifier, final, opts);
}

async function publishFinal(ctx: Context, notifier: Notifier, request: McpRequest, opts: ApplyOptions): Promise<McpRequest> {
  const failed = request.status === 'failed';
  const reason = (request.error ?? '').split('\n').map((l) => l.trim().replace(/^- /, '')).filter(Boolean).slice(0, 2).join(' ');
  const text = failed
    ? `${request.tool} ${request.label}: nie wykonano – ${reason || 'n/d'} (request ${request.id.slice(0, 8)})`
    : request.tool === 'gc' && request.result?.startsWith('gc') ? request.result
      : `${request.tool} ${request.label}: wykonane przez watch – ${(request.result ?? '').split('\n')[0] ?? ''} (request ${request.id.slice(0, 8)})`;
  const kind = failed ? 'mcp-failed' : 'mcp-applied';
  const legacyPublished = request.eventPending === undefined && readJournal(ctx.config, -1).some(entry =>
    entry.kind === kind && entry.text === text && Date.parse(entry.at) >= Date.parse(request.appliedAt ?? request.requestedAt));
  const alreadyPublished = legacyPublished || indexedJournalChange(await journalChangeIds(ctx.config), kind, request.id);
  if (!alreadyPublished) {
    const recorded = await recordJournalChanges(ctx, [{ kind, changeId: request.id, ...(request.task ? { task: request.task } : {}),
      ...(typeof request.args.cohort === 'string' ? { cohort: request.args.cohort } : {}), text }], {useTaskHeader: true});
    if (!recorded) throw new Error(`could not publish final MCP event for ${request.id}`);
  }
  const published = { ...request, eventPending: false };
  await writeRequestAsync(ctx.config, published);
  if (!alreadyPublished) {
    try { await opts.log?.(`mcp: ${text}`); } catch { /* journal already recorded */ }
    if (failed) await notifier.notify('agentctl', text).catch(() => undefined);
  }
  return published;
}
