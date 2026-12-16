import fs from 'node:fs';
import path from 'node:path';
import type { GlobalConfig } from './config.ts';
import type { Context } from './context.ts';
import type { Notifier } from './notify.ts';
import { exclusivePerf } from './perf-spec.ts';
import { recordJournal } from './journal.ts';
import type { StatusRow } from './status.ts';
import { readTaskRecord, taskFile } from './taskstore.ts';
import type { TaskRecord } from './taskstore.ts';
import { formatDuration } from './util.ts';
import { OWNER_IDENTITY, postMessage } from './wall.ts';

/**
 * PERF0279 (agentctl-698, prod 03.12): an exclusive perf task holds its host until its report, close, cancel or a dead window. Who holds a
 * host, since when and in what state is said in status, board and hosts; a holder that waits for the owner (folder trust, a startup dialog,
 * a question) longer than `perf.holder_wait_max` is said once (desktop/ntfy + WALL note), never again for the same attempt.
 */
export interface PerfHolder { host: string; task: string; window: string; since: string; state: string; waitingOwner: boolean; attempt: string }

const OWNER_STATES: Record<string, string> = { 'needs-trust': 'czeka na zaufanie folderu (trust)', 'needs-input': 'czeka na odpowiedź właściciela', 'needs-attention': 'wymaga uwagi właściciela', waiting: 'czeka na polecenie' };

/** A task record by window name; callers that already hold the records (the board) pass theirs. */
export type RecordLookup = (window: string) => TaskRecord | undefined;

/**
 * PERFREAD0336 (review ACTL-0335, perf-holder.ts:26): the perf banner reopened the TASK.md of every live task at every status, MCP status,
 * watch tick and board refresh, even for local tasks that can never hold a host. Without the caller's records a header is now parsed again
 * only when its file identity (device, inode, size, mtime, ctime) changed; the cache keeps only the windows of the last call.
 */
const headers = new Map<string, { stamp: string; record: TaskRecord | undefined }>();
function cachedRecord(config: GlobalConfig, window: string, seen: Set<string>): TaskRecord | undefined {
  const file = taskFile(config, window);
  seen.add(file);
  let stamp = '-';
  try {
    const st = fs.statSync(file, { bigint: true });
    stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch { /* missing record */ }
  const hit = headers.get(file);
  if (hit && hit.stamp === stamp) return hit.record;
  let record: TaskRecord | undefined;
  try { record = stamp === '-' ? undefined : readTaskRecord(config, window); } catch { record = undefined; }
  headers.set(file, { stamp, record });
  return record;
}

/** The open exclusive perf tasks without a report: each holds its host. */
export function perfHolders(config: GlobalConfig, rows: readonly StatusRow[], records?: RecordLookup): PerfHolder[] {
  const seen = new Set<string>();
  const lookup: RecordLookup = records ?? (window => cachedRecord(config, window, seen));
  const holders = rows.flatMap(row => {
    if (row.closed || row.cancelled || row.window !== 'alive' || ['report-ready', 'dead', 'closed', 'cancelled', 'superseded', 'orphan'].includes(row.state)) return [];
    const record = lookup(row.windowName);
    if (!record?.host || !exclusivePerf(record.perf)) return [];
    return [{ host: record.host, task: row.task, window: row.windowName, since: record.attemptStarted ?? record.started, state: row.state, waitingOwner: row.state in OWNER_STATES, attempt: record.attemptId ?? record.started }];
  });
  if (!records) for (const file of headers.keys()) if (!seen.has(file)) headers.delete(file);
  return holders;
}

export function perfHolderText(holder: PerfHolder, now: number): string {
  const owner = OWNER_STATES[holder.state];
  return `perf [${holder.host}]: ${holder.task} trzyma rezerwację od ${holder.since.slice(11, 16)} (${formatDuration(now - Date.parse(holder.since))}), stan ${holder.state}${owner ? ` – ${owner}; zadania hosta czekają` : ''}`;
}

export const perfHolderLines = (config: GlobalConfig, rows: readonly StatusRow[], now: number, records?: RecordLookup): string[] => perfHolders(config, rows, records).map(h => perfHolderText(h, now));

const noticeFile = (config: GlobalConfig) => path.join(config.stateDir, 'perf-holder-notices.json');

/** Watch: one notice per holder attempt that waits for the owner longer than perf.holder_wait_max. `waitingSince` is when the row entered its state. */
export async function perfHolderTick(ctx: Context, rows: readonly StatusRow[], notifier: Notifier, waitingSince: (task: string, state: string) => number | undefined): Promise<string[]> {
  const now = ctx.runner.now(), said: string[] = [];
  let seen: Record<string, string> = {};
  try { seen = JSON.parse(fs.readFileSync(noticeFile(ctx.config), 'utf8')) as Record<string, string>; } catch { /* first notice */ }
  const holders = perfHolders(ctx.config, rows);
  const live = new Set(holders.map(h => `${h.task}:${h.attempt}`));
  let changed = Object.keys(seen).some(key => !live.has(key));
  if (changed) seen = Object.fromEntries(Object.entries(seen).filter(([key]) => live.has(key)));
  for (const holder of holders) {
    const key = `${holder.task}:${holder.attempt}`;
    const since = waitingSince(holder.task, holder.state);
    if (!holder.waitingOwner || seen[key] || since === undefined || now - since < ctx.config.perf.holderWaitMaxMs) continue;
    const text = `${perfHolderText(holder, now)}; czeka na właściciela od ${formatDuration(now - since)} (perf.holder_wait_max) – otwórz okno zadania albo zamknij/anuluj je, aby zwolnić host`;
    await notifier.notify('agentctl', text).catch(() => undefined);
    await recordJournal(ctx, { kind: 'perf-holder', task: holder.task, text });
    await postMessage(ctx, OWNER_IDENTITY, { kind: 'info', channel: 'agentctl', to: 'owner', subject: `Rezerwacja perf [${holder.host}] czeka na właściciela`, body: text }).catch(() => undefined);
    seen[key] = new Date(now).toISOString();
    changed = true;
    said.push(text);
  }
  if (changed && !ctx.runner.dryRun) await ctx.runner.writeFile(noticeFile(ctx.config), JSON.stringify(seen));
  return said;
}
