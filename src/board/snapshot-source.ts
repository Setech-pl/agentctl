import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '../core/context.ts';
import type { GlobalConfig } from '../core/config.ts';
import { loadBoard, MANAGER_SELECT, PREVIEW_LINES } from '../core/board.ts';
import type { BoardRow, BoardSnapshot, Preview, ProgressCache } from '../core/board.ts';
import type { StatusRow } from '../core/status.ts';
import type { LiveWindow } from '../core/checks.ts';
import type { DiskReport } from '../core/disk.ts';
import { refreshDiskFreeSpace } from '../core/disk.ts';
import { liveWindows } from '../core/plan.ts';
import { collectStatus } from '../core/status.ts';
import { taskProgress } from '../core/progress.ts';
import type { Progress } from '../core/progress.ts';
import { attachCollisions, collideText } from '../core/collisions.ts';
import { describeQueue, isPaused, queueStartVolumes, readQueue } from '../core/queue.ts';
import type { QueueView } from '../core/queue.ts';
import { findResumable } from '../core/resume.ts';
import { managerView } from '../core/manager.ts';
import { MANAGER_WINDOW } from '../core/windows.ts';
import { listCohorts } from '../core/cohort.ts';
import { readHostsCache, summarizeHosts } from '../core/hosts.ts';
import { boardBanners } from '../core/status-banners.ts';
import { awayView } from '../core/away.ts';
import { peekWindow } from '../core/peek.ts';
import { pulledOpen } from '../core/pulled.ts';
import { shortPath } from '../core/report-detect.ts';
import { archiveDir, listArchivedRecords, readTaskRecord, taskFile } from '../core/taskstore.ts';
import type { TaskRecord } from '../core/taskstore.ts';
import { readPlans, sharedReader } from '../core/usage.ts';
import type { PlanState, TaskTokens } from '../core/usage.ts';
import { readUsageSnapshot, usageSnapshotPath, USAGE_REFRESH_MS } from '../core/usage-snapshot.ts';
import { freshTokens } from '../core/usage-parse.ts';
import type { Tokens } from '../core/usage-parse.ts';
import type { ProviderValues } from '../core/providers/registry.ts';
import { WATCH_STALE_MS, rememberWatchSnapshot, snapshotTimes, watchSnapshotPath, type SnapshotTimes } from '../core/watch-snapshot.ts';
import { watchHealth } from '../core/watch-health.ts';
import { cohortKey, errorMessage } from '../core/util.ts';

/*
 * BOARDSNAP0297: the board is no longer a second status collector. Its rows come from the watch snapshot (the file MCP status reads),
 * read again only when the file changes. While the snapshot is fresh the board never runs collectStatus and never spawns Git for the
 * list; Git progress, tokens, plans and archive history are loaded on demand (the selected row only for Git) and cached by file identity.
 * A missing or stale snapshot gets one collection at start; later collections only on a user action, at most every COLLECT_MIN_MS.
 */

/** A collection the user caused (a board action finished) runs at most this often while the watch snapshot is not fresh. */
export const COLLECT_MIN_MS = 30_000;
/** Without a usage snapshot from the watch, plans are read from the usage caches at most this often. */
const PLANS_FALLBACK_MS = USAGE_REFRESH_MS;
/** The free-space counters of the snapshot's disk report are refreshed at most this often (statfs per volume). */
const DISK_REFRESH_MS = 15_000;

/** dev/inode/size/mtime/ctime, or '-' when the file is missing: the identity a cached value is keyed by. */
export function fileStamp(file: string): string {
  try {
    const st = fs.statSync(file, { bigint: true });
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch { return '-'; }
}

/** The parts of the watch snapshot the board renders. */
export interface WatchBoardData extends SnapshotTimes {
  at: number;
  rows: StatusRow[];
  live: LiveWindow[];
  disk?: DiskReport;
}

/** The watch snapshot, parsed again only when the file changes. */
export class WatchSnapshotCache {
  private stamp = '';
  private value: WatchBoardData | undefined;
  /** Parses done (tests and metrics). */
  parses = 0;
  read(config: GlobalConfig): WatchBoardData | undefined {
    const file = watchSnapshotPath(config);
    const identity = fileStamp(file);
    const stamp = `${file}\0${identity}`;
    if (stamp === this.stamp) return this.value;
    this.stamp = stamp;
    this.value = undefined;
    if (identity === '-') return undefined;
    try {
      this.parses++;
      const stat = fs.statSync(file, { bigint: true });
      const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (snap?.version !== 1 || !Number.isFinite(snap.at) || !Array.isArray(snap.rows)) return undefined;
      const times = snapshotTimes(snap);
      rememberWatchSnapshot(config, stat, times);
      const disk = snap.disk ?? snap.capacity?.disk;
      this.value = { ...times, at: snap.at, rows: snap.rows, live: Array.isArray(snap.live) ? snap.live : [], ...(disk && Array.isArray(disk.volumes) ? { disk } : {}) };
    } catch {
      // In the middle of a replace or not JSON: the next reload reads it again.
      this.stamp = '';
    }
    return this.value;
  }
}

/** Fresh: no stale marker (watchSnapshotWarning) would be shown for this snapshot. */
export const snapshotFresh = (config: GlobalConfig, data: Pick<WatchBoardData, 'at'> | undefined, now: number): boolean => data !== undefined && watchHealth(config, now).dataFresh;

/** A task record per window, parsed again only when its TASK.md changes. */
class RecordCache {
  private entries = new Map<string, { stamp: string; record: TaskRecord | undefined }>();
  get(config: GlobalConfig, window: string): TaskRecord | undefined {
    const file = taskFile(config, window);
    const stamp = fileStamp(file);
    const hit = this.entries.get(window);
    if (hit && hit.stamp === stamp) return hit.record;
    let record: TaskRecord | undefined;
    try { record = stamp === '-' ? undefined : readTaskRecord(config, window); } catch { record = undefined; }
    this.entries.set(window, { stamp, record });
    return record;
  }
  stamp(config: GlobalConfig, window: string): string { return this.entries.get(window)?.stamp ?? fileStamp(taskFile(config, window)); }
  retain(windows: Set<string>): void { for (const w of this.entries.keys()) if (!windows.has(w)) this.entries.delete(w); }
}

/** What happened to a row since the snapshot was written, from its own record (the board's actions write it): no directory scans. */
function overlayRow(row: StatusRow, record: TaskRecord | undefined, archived: () => boolean): StatusRow {
  if (row.state === 'orphan' || row.closed || row.cancelled) return row;
  if (!record) return archived() ? { ...row, closed: true, archived: true, state: 'closed', hidden: true, hiddenBy: 'closed' } : row;
  if (record.closed) return { ...row, closed: true, closedAt: record.closedAt ?? row.closedAt, state: 'closed', hidden: true, hiddenBy: 'closed' };
  if (record.cancelled) return { ...row, cancelled: true, cancelledAt: record.cancelledAt ?? row.cancelledAt, cancelReason: record.cancelReason ?? row.cancelReason, state: 'cancelled', hidden: true, hiddenBy: 'cancelled' };
  let next = row;
  if (record.hidden === true && !row.hidden) next = { ...next, hidden: true, hiddenBy: 'user' };
  else if (record.hidden === false && row.hidden) next = { ...next, hidden: false, hiddenBy: null };
  if (record.pulled && row.report === 'yes' && (row.pulled === null || record.pulled > row.pulled)) next = { ...next, pulled: record.pulled };
  return next;
}

/** The git directory of a worktree (`.git` is a folder, or a file naming it), without spawning git. */
function gitDirOf(worktree: string): string | undefined {
  const dotgit = path.join(worktree, '.git');
  try {
    if (fs.statSync(dotgit).isDirectory()) return dotgit;
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8'));
    return m ? path.resolve(worktree, m[1]!.trim()) : undefined;
  } catch { return undefined; }
}

function commonDirOf(gitDir: string): string {
  try { return path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); } catch { return gitDir; }
}

/** The files whose change can change the Git progress of a task: its record, and per worktree HEAD, index, reflog and the base refs. */
export function progressIdentity(config: GlobalConfig, record: TaskRecord, recordStamp: string): string {
  const parts = [recordStamp];
  for (const repo of record.repos) {
    const gitDir = gitDirOf(repo.worktree);
    parts.push(repo.worktree, fileStamp(repo.worktree));
    if (!gitDir) { parts.push('nogit'); continue; }
    const common = commonDirOf(gitDir);
    parts.push(...['HEAD', 'index', path.join('logs', 'HEAD')].map(f => fileStamp(path.join(gitDir, f))), fileStamp(path.join(common, 'packed-refs')));
    for (const ref of repo.base ? [repo.base] : ['main', 'master']) parts.push(fileStamp(path.join(common, 'refs', 'heads', ref)));
  }
  return parts.join('|');
}

/** Usage-snapshot tokens per task, rebuilt only when that file changes. */
class TokenCache {
  private stamp = '';
  private value = new Map<string, TaskTokens>();
  private plansValue: ProviderValues<PlanState> | undefined;
  read(config: GlobalConfig): { tokens: Map<string, TaskTokens>; plans: ProviderValues<PlanState> | undefined } {
    const stamp = fileStamp(usageSnapshotPath(config));
    if (stamp !== this.stamp) {
      this.stamp = stamp;
      this.value = new Map();
      this.plansValue = undefined;
      const snap = readUsageSnapshot(config);
      if (snap) {
        this.plansValue = snap.plans;
        for (const t of snap.tasks) {
          if (!t.sessions) continue;
          const total: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
          for (const b of Object.values(t.buckets)) { total.input += b.input; total.output += b.output; total.cacheRead += b.cacheRead; total.cacheWrite += b.cacheWrite; }
          this.value.set(t.task, { fresh: freshTokens(total), tokens: total, sessions: t.sessions, ...(t.observed ? { observed: t.observed } : {}) });
        }
      }
    }
    return { tokens: this.value, plans: this.plansValue };
  }
}

/** The preview of a queued task (as the collecting loadBoard shows it). */
function queuePreview(v: QueueView): string[] {
  const e = v.entry;
  const body = e.spec.replace(/\r\n/g, '\n').split(/\n---\n/).slice(1).join('\n---\n').split('\n');
  return [
    `${e.task} · ${e.status}${e.owner ? ` · ${e.owner}` : ''}${v.position ? ` · position ${v.position}` : ''}`,
    `${e.agent} ${e.model}/${e.effort} · priority ${e.priority}`,
    ...(e.after.length > 0 ? [`after: ${e.after.join(', ')}`] : []),
    `start: ${v.condition.text}`,
    ...(e.error ? ['', ...e.error.split('\n').slice(0, 8)] : []),
    '',
    ...body.slice(0, PREVIEW_LINES - 8),
  ];
}

const clock = (ms: number): string => {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
};
const groupOf = (cohort: string | null | undefined): string => (cohort ? cohortKey(cohort) : '');

/** The row whose details are loaded: the selected task, or before the first selection the row the preview falls back to. */
function detailTarget<T extends StatusRow>(rows: readonly T[], selected: string | null): T | undefined {
  if (selected !== null) return rows.find((r) => r.task === selected);
  return rows.find((r) => !r.hidden && !r.finished) ?? rows.find((r) => !r.hidden) ?? rows[0];
}

export interface BoardLoadRequest {
  selected: string | null;
  previewLines?: number;
  /** The closed/cancelled section is listed (`a`): archive history is loaded on demand. */
  deepClosed?: boolean;
  /** A user action asked for this refresh: a stale or missing snapshot may get one (rate-limited) collection. */
  manual?: boolean;
  /** BOARDHANG0334: names what the load waits for next (the board shows it when a refresh stalls). */
  stage?: (label: string) => void;
}

export interface BoardLoad {
  snap: BoardSnapshot;
  /** watch: rows from a fresh watch snapshot; stale: from an old one (the stale marker shows); collected: the board's own collection. */
  source: 'watch' | 'stale' | 'collected';
  /** Archived tasks not in `snap.rows` (the header's hidden count); 0 when they are listed. */
  archivedHidden: number;
}

export interface BoardSourceDeps {
  collect?: typeof loadBoard;
  progress?: typeof taskProgress;
  collectArchive?: (ctx: Context, records: TaskRecord[]) => Promise<StatusRow[]>;
}

/** Counters for the storm/soak tests and the report. */
export interface BoardSourceStats { loads: number; collections: number; detailLoads: number; archiveLoads: number }

export class BoardSource {
  readonly stats: BoardSourceStats = { loads: 0, collections: 0, detailLoads: 0, archiveLoads: 0 };
  readonly snapshots = new WatchSnapshotCache();
  private readonly records = new RecordCache();
  private readonly tokens = new TokenCache();
  private readonly details = new Map<string, { identity: string; progress: Progress | null }>();
  private archive: { stamp: string; records: TaskRecord[]; rows?: StatusRow[] } | undefined;
  private collected: { at: number; snap: BoardSnapshot; live: LiveWindow[]; deep: boolean } | undefined;
  /** When a user action last caused a collection (the start-up collection does not count). */
  private manualAt: number | undefined;
  private plansFallback: { at: number; plans: ProviderValues<PlanState> } | undefined;
  private disk: { source: DiskReport; at: number; value: DiskReport } | undefined;
  private readonly deps: Required<BoardSourceDeps>;

  constructor(deps: BoardSourceDeps = {}) {
    this.deps = {
      collect: deps.collect ?? loadBoard,
      progress: deps.progress ?? taskProgress,
      collectArchive: deps.collectArchive ?? ((ctx, records) => collectStatus(ctx, { records: { current: [], archived: records }, archived: true, orphans: false, progress: false, cachedOnly: true })),
    };
  }

  /** Entries held per task (bounded by the listed tasks). */
  get size(): number { return this.details.size; }

  /** BOARDLATE0336: loads started and the newest one that wrote the shared caches; an older load that settles later writes nothing. */
  private loadGeneration = 0;
  private committedGeneration = 0;
  private mayCommit(generation: number): boolean {
    if (generation < this.committedGeneration) return false;
    this.committedGeneration = generation;
    return true;
  }

  /** Forget the selected row's details so the next load asks Git again (a board action changed the task). */
  invalidate(task: string | null): void { if (task) this.details.delete(task); }

  async load(ctx: Context, cache: ProgressCache, req: BoardLoadRequest): Promise<BoardLoad> {
    this.stats.loads++;
    const generation = ++this.loadGeneration;
    const now = ctx.runner.now();
    const watch = this.snapshots.read(ctx.config);
    const health = watchHealth(ctx.config, now, watch);
    const fresh = watch !== undefined && health.dataFresh;
    // BOARDIDLE0318: a watch that still publishes (degraded: its data is old, the stale marker shows it) is trusted at start too. The
    // board's own collection (current + archive, tokens from transcripts) kept a core busy for minutes on a loaded host while it only
    // repeated what the watch was already working on; it remains for a missing or dead watch and for a board action.
    const publishing = watch !== undefined && health.publicationAgeMs !== undefined && health.publicationAgeMs <= WATCH_STALE_MS;
    // Not fresh: one collection at start, one when the closed section is first listed (history on demand), then only when a user action
    // asks, at most once per COLLECT_MIN_MS. Never on a timer or a file event.
    const deep = req.deepClosed === true;
    const c = this.collected;
    const manual = req.manual === true && (this.manualAt === undefined || now - this.manualAt >= COLLECT_MIN_MS || now < this.manualAt);
    if (!fresh && ((c === undefined && !publishing) || (deep && !c?.deep && !publishing) || manual)) {
      if (c !== undefined && manual) this.manualAt = now;
      this.stats.collections++;
      req.stage?.('zbieranie stanu zadań (tmux, Git)');
      const snap = await this.deps.collect(ctx, req.selected, cache, req.previewLines ?? PREVIEW_LINES, { deepClosed: deep });
      req.stage?.('lista okien tmux');
      const live = await liveWindows(ctx, snap.rows);
      if (!this.mayCommit(generation)) return { snap, source: 'collected', archivedHidden: 0 };
      this.collected = { at: now, snap, live, deep };
      // The collection asked Git for every row: its answer for the detail row is the cached detail until that row's files change.
      const target = detailTarget(snap.rows, req.selected);
      const record = target ? this.records.get(ctx.config, target.windowName) : undefined;
      if (target && record && target.progress !== undefined) this.details.set(target.task, { identity: progressIdentity(ctx.config, record, this.records.stamp(ctx.config, target.windowName)), progress: target.progress });
      return { snap, source: 'collected', archivedHidden: 0 };
    }
    req.stage?.('szczegóły zadania (Git, transkrypt)');
    if (watch && (fresh || !this.collected || watch.at > this.collected.at)) {
      return { ...(await this.assemble(ctx, req, watch.rows, watch.live, watch.disk, true, generation)), source: fresh ? 'watch' : 'stale' };
    }
    const last = this.collected!;
    return { ...(await this.assemble(ctx, req, last.snap.rows, last.live, last.snap.disk, false, generation)), source: 'collected' };
  }

  private async assemble(ctx: Context, req: BoardLoadRequest, baseRows: StatusRow[], live: LiveWindow[], baseDisk: DiskReport | undefined, fromWatch: boolean, generation: number): Promise<Omit<BoardLoad, 'source'>> {
    const { config, runner } = ctx;
    const now = runner.now();
    const selected = req.selected;
    const previewLines = req.previewLines ?? PREVIEW_LINES;
    // Archive history: the watch snapshot holds the state folder only. The records are read when the archive folder changes; their rows
    // are collected only while the closed section is listed.
    let archivedHidden = 0;
    let archivedRows: StatusRow[] = [];
    if (fromWatch) {
      const stamp = fileStamp(archiveDir(config));
      if (!this.archive || this.archive.stamp !== stamp) {
        let records: TaskRecord[] = [];
        try { records = listArchivedRecords(config); } catch { records = []; }
        this.archive = { stamp, records };
      }
      const known = new Set([...baseRows.map(r => r.windowName), ...live.flatMap(w => w.window ? [w.window] : [])]);
      const pending = this.archive.records.filter(r => !known.has(r.window));
      if (req.deepClosed) {
        if (!this.archive.rows) { this.stats.archiveLoads++; this.archive.rows = await this.deps.collectArchive(ctx, this.archive.records); }
        archivedRows = this.archive.rows.filter(r => !known.has(r.windowName));
      } else archivedHidden = pending.length;
    }
    const windows = new Set<string>();
    const recordMap = new Map<string, TaskRecord>();
    const archived = (window: string) => () => fs.existsSync(path.join(archiveDir(config), window));
    const statusRows = [...baseRows.map((row) => {
      windows.add(row.windowName);
      const record = this.records.get(config, row.windowName);
      if (record) recordMap.set(row.windowName, record);
      return overlayRow(row, record, archived(row.windowName));
    }), ...archivedRows];
    this.records.retain(windows);
    const { tokens, plans: snapshotPlans } = this.tokens.read(config);
    const rows: BoardRow[] = [];
    const tasks = new Set<string>();
    const detail = detailTarget(statusRows, selected)?.task;
    for (const row of statusRows) {
      tasks.add(row.task);
      const record = recordMap.get(row.windowName);
      const board = row as Partial<BoardRow> & StatusRow;
      const known = this.details.get(row.task);
      let progress: BoardRow['progress'] = known ? known.progress : board.progress ?? null;
      // Git is asked for the selected row only (before the first selection: the row the preview shows), and again only after its
      // record, HEAD, index, reflog or base ref changed. Other rows keep the progress last loaded for them.
      if (row.task === detail && record && !record.host && record.repos.length > 0 && !row.hidden) {
        const identity = progressIdentity(config, record, this.records.stamp(config, row.windowName));
        const hit = this.details.get(row.task);
        if (hit && hit.identity === identity) progress = hit.progress;
        else {
          this.stats.detailLoads++;
          progress = await this.deps.progress(runner, record.repos);
          if (this.mayCommit(generation)) this.details.set(row.task, { identity, progress });
        }
      }
      const worktrees = board.worktrees ?? (record?.repos ?? []).filter((r) => path.resolve(r.worktree) !== path.resolve(r.path)).map((r) => r.worktree);
      rows.push({ ...row, tokens: row.tokens ?? tokens.get(row.task) ?? null, progress, worktrees });
    }
    for (const task of this.details.keys()) if (!tasks.has(task)) this.details.delete(task);
    attachCollisions(rows, config.collisions.ignore, config.collisions.enabled);
    const entries = readQueue(config);
    const queue = entries.length > 0 ? describeQueue(config, entries, live, statusRows, Date.now(), await queueStartVolumes(ctx, entries)) : [];
    const queuePaused = isPaused(config) || !config.queue.enabled;
    const resumable = (await findResumable(ctx, { rows: statusRows, records: recordMap })).map((c) => c.task);
    const manager = await managerView(ctx);
    const cohortMetas = listCohorts(config);
    const cohortNotes = Object.fromEntries(cohortMetas.filter(m => m.note?.startsWith('CONSULT ')).map(m => [cohortKey(m.name), m.note!]));
    const archivedCohorts = cohortMetas.filter((m) => m.archived).map((m) => cohortKey(m.name));
    const plans = snapshotPlans ?? this.fallbackPlans(config, now);
    const disk = await this.freeSpace(ctx, baseDisk, now, generation);
    const hosts = Object.keys(config.hosts).length === 0 ? undefined : summarizeHosts(readHostsCache(), Object.keys(config.hosts)).map(h => ctx.hosts.connection(h.name).unreachable ? { ...h, state: 'unreachable' as const } : h);
    const base: Omit<BoardSnapshot, 'preview'> = {
      rows, queue, queuePaused, ...(disk ? { disk } : {}), ...(plans ? { plans } : {}), resumable, away: awayView(config), manager, archivedCohorts, cohortNotes,
      cohortsRecent: config.board.cohortsRecent, ...(hosts === undefined ? {} : { hosts }), pulledCollapseAfter: config.board.pulledCollapseAfter,
      // PERFREAD0336: the perf banner uses the records this load already has (RecordCache), no header is reopened for it.
      banners: boardBanners(config, statusRows, now, window => recordMap.get(window)), now, refreshedAt: clock(now),
    };
    return { snap: { ...base, preview: await this.preview(ctx, selected, rows, queue, manager.state !== 'missing', previewLines) }, archivedHidden };
  }

  private fallbackPlans(config: GlobalConfig, now: number): ProviderValues<PlanState> | undefined {
    if (!this.plansFallback || now - this.plansFallback.at >= PLANS_FALLBACK_MS || now < this.plansFallback.at) {
      try {
        const reader = sharedReader(config);
        this.plansFallback = { at: now, plans: readPlans(config, reader, now) };
        void reader.saveAsync().catch(() => undefined);
      } catch { return this.plansFallback?.plans; }
    }
    return this.plansFallback.plans;
  }

  private async freeSpace(ctx: Context, source: DiskReport | undefined, now: number, generation: number): Promise<DiskReport | undefined> {
    if (!source) return this.disk?.value;
    if (this.disk && this.disk.source === source && now - this.disk.at < DISK_REFRESH_MS && now >= this.disk.at) return this.disk.value;
    const value = await refreshDiskFreeSpace(ctx, source).catch(() => source);
    if (this.mayCommit(generation)) this.disk = { source, at: now, value };
    return value;
  }

  /** The preview of the selected item, as the collecting loadBoard builds it (the screen of a live window is captured on every load). */
  private async preview(ctx: Context, selected: string | null, rows: BoardRow[], queue: QueueView[], manager: boolean, previewLines: number): Promise<Preview | null> {
    if (selected?.startsWith('@pulled:')) {
      const cohort = selected.slice(8);
      const tasks = rows.filter(r => pulledOpen(r) && groupOf(r.cohort) === cohort).map(r => r.task);
      return { task: selected, lines: ['Odebrane, do zamknięcia:', ...tasks, 'Enter rozwija · B zamyka po potwierdzeniu; worktree pozostają.'] };
    }
    if (selected === MANAGER_SELECT && manager) {
      let lines: string[];
      try { lines = await peekWindow(ctx, MANAGER_WINDOW, previewLines); } catch (e) { lines = [`(cannot read the window: ${errorMessage(e)})`]; }
      return { task: MANAGER_SELECT, lines };
    }
    const queued = queue.find((v) => v.entry.task === selected);
    if (queued) return { task: queued.entry.task, model: `${queued.entry.agent} · model: ${queued.entry.model} · effort: ${queued.entry.effort}`, lines: queuePreview(queued) };
    const target = rows.find((r) => r.task === selected) ?? rows.find((r) => !r.hidden && !r.finished) ?? rows.find((r) => !r.hidden) ?? rows[0];
    if (!target) return null;
    let lines: string[];
    if (target.cancelled) lines = [`(cancelled${target.cancelledAt ? ` ${target.cancelledAt.slice(0, 16).replace('T', ' ')} UTC` : ''}${target.cancelReason ? `: ${target.cancelReason}` : ''}; the report ${target.report === 'yes' ? 'is still there: c copies it' : 'was never written'})`];
    else if (target.closed) lines = [`(closed${target.closedAt ? ` ${target.closedAt.slice(0, 16).replace('T', ' ')} UTC` : ''}${target.archived ? ', archived' : ''}; the report ${target.report === 'yes' ? 'is still there: c copies it' : 'was never written'})`];
    else if (target.window !== 'alive') lines = [`(finished: no tmux window${target.report === 'yes' ? `; the report is ${target.pulled ? 'pulled' : 'ready: c copies it'}` : '; no report was written'})`];
    else {
      try {
        lines = target.host ? ctx.hosts.cachedCapture(target.host, target.windowName).stdout.split('\n').slice(-previewLines) : await peekWindow(ctx, target.windowName, previewLines);
      } catch (e) {
        lines = [`(cannot read the window: ${errorMessage(e)})`];
      }
    }
    const notes = [...(target.owner ? [`owner: ${target.owner}`] : []), ...(target.collide.length > 0 ? [collideText(target.collide)] : []), ...(target.reportSource ? [`report from ${shortPath(target.reportSource)}`] : []), ...(target.reportCandidate && target.report !== 'yes' ? [`report-candidate ${shortPath(target.reportCandidate)}; użyj report_from ze ścieżką ${shortPath(target.reportCandidate)}`] : []), ...(target.usage_hint ? [`usage_hint: ${target.usage_hint}`] : []), ...(target.draft_input ? [`draft_input: ${target.draft_input}`] : [])];
    if (target.report === 'yes') notes.push(`decisions ${target.decisionsCount ?? 0}, actions ${target.actionsCount ?? 0}`);
    if (target.promptQueue?.length) notes.push(`${target.promptQueue.length} messages (${target.promptDelivery ?? 'queued'})`);
    return { task: target.task, model: `${target.agent} · model: ${target.model} · effort: ${target.effort}`, lines, ...(notes.length > 0 ? { note: notes.join(' · ') } : {}) };
  }
}
