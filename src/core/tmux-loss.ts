import fs from 'node:fs';
import path from 'node:path';
import type { Context } from './context.ts';
import type { GlobalConfig } from './config.ts';
import type { TaskRecord } from './taskstore.ts';
import { taskDir } from './taskstore.ts';
import { readTaskSessions } from './usage.ts';
import { withFileLock } from './file-lock.ts';
import { recordJournal } from './journal.ts';
import { readSessionEnd } from './event-command.ts';
import { readyLoadSample } from './ready.ts';

/** Where the queue records the intentional closure of a never-ready start window, so it is not later reported as a tmux loss. */
export const expectedCloseFile = (config: GlobalConfig, window: string): string => path.join(taskDir(config, window), 'window-close.json');

/** VANISHED0279: the hint of a window that died while its tmux session lives; status shows such a task as dead. */
export const WINDOW_GONE = 'Okno zadania zniknęło';

/** A missing launched window is recoverable work, even after watch recreates the server/session. */
export async function tmuxLoss(ctx: Context, record: TaskRecord, alive: boolean, complete: boolean, sessionAlive = false, readOnly = false): Promise<string | undefined> {
  if (complete || record.cancelled || record.closed || !record.started) return undefined;
  const file = path.join(taskDir(ctx.config, record.window), 'tmux-loss.json');
  let previous: { identity?: string; active?: boolean; server?: boolean } | undefined;
  try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* no observation yet */ }
  const identity = `${record.attemptId ?? record.started}:${record.windowId ?? ''}`;
  // TASK.md is written only for agent launches; legacy records may predate window IDs.
  if (alive) {
    if (!readOnly && !ctx.runner.dryRun && previous?.active) await ctx.runner.writeFile(file, JSON.stringify({ identity, active: false }));
    // The window is back (a human reopened it): the note of the intentional close is spent.
    if (!readOnly && !ctx.runner.dryRun) try { if (JSON.parse(fs.readFileSync(expectedCloseFile(ctx.config, record.window), 'utf8')).identity === identity) await ctx.runner.remove(expectedCloseFile(ctx.config, record.window)); } catch { /* no expected closure */ }
    return undefined;
  }
  // The queue closes a window whose start never became ready on purpose (queue.ts, expectedClose): that closure is not a loss.
  let expected: { identity?: string } | undefined;
  try { expected = JSON.parse(fs.readFileSync(expectedCloseFile(ctx.config, record.window), 'utf8')); } catch { /* no expected closure */ }
  if (expected?.identity === identity) return undefined;
  const sessions = record.agent === 'unknown' ? [] : readTaskSessions(ctx.config, record.window)[record.agent] ?? [];
  const launched = record.agent !== 'unknown' && (record.promptDelivery !== 'launching' || !!record.windowId);
  if (!launched) return undefined;
  const recovery = sessions.length > 0
    ? `agentctl resume ${record.task}`
    : `re-queue as a new task from the old worktree ${record.repos[0]?.worktree ?? '(see TASK.md)'}; prepare a new task ID/spec pointing at it, then agentctl new --reuse`;
  // Only the window died when the session still answers: say so, instead of "server/session lost". VANISHED0279: a window that vanished
  // after a denied command or a session end is dead with a one-line resume hint; the event keeps the Mac load of the moment of loss.
  const end = record.agent === 'claude' || record.agent === 'glm' ? readSessionEnd(ctx.config, record)?.reason : undefined;
  // The first observation of a loss decides its kind: a server loss stays one after watch recreates the session.
  const windowOnly = previous?.identity === identity && previous.active && previous.server !== undefined ? !previous.server : sessionAlive;
  const hint = windowOnly
    ? `${WINDOW_GONE}${end ? ` po zakończeniu sesji (SessionEnd: ${end})` : ''}, serwer/sesja tmux działa (the task window is gone; the tmux server lives); wznów: ${recovery}`
    : `${SERVER_LOST} (tmux server/session lost); ${recovery}`;
  const load = readyLoadSample();
  if (!readOnly && !ctx.runner.dryRun) await withFileLock(`${file}.lock`, async () => {
    let last: typeof previous;
    try { last = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first loss */ }
    if (last?.identity === identity && last.active) return;
    await ctx.runner.writeFile(file, JSON.stringify({ identity, active: true, server: !windowOnly }));
    await recordJournal(ctx, { kind: 'tmux-lost', task: record.task, text: `${hint}; obciążenie Maca w chwili utraty: ${load.load1.toFixed(1)} (${load.cores} CPU)` });
  });
  return hint;
}

/** TMUXLOSS0328: the current loss of the tmux server (or session) with the tasks it took; one incident until no task shows it. */
export const tmuxServerLossPath = (config: GlobalConfig): string => path.join(config.stateDir, 'tmux-server-loss.json');
export const SERVER_LOST = 'Utracono serwer/sesję tmux';

/**
 * TMUXLOSS0328 (prod 12.12 ~15:07Z: all six task windows vanished with the tmux server, and the owner saw only "WATCH NIE DZIAŁA"): the
 * loss of the server is one incident with all its tasks, told once (desktop notice, journal `tmux-server-lost`, WALL); tasks lost later
 * in the same incident join it silently. Returns the text when the incident was announced in this call.
 */
export async function tmuxServerLossTick(ctx: Context, rows: { task: string; tmuxLost?: boolean | null | undefined; hint?: string | null | undefined; closed?: boolean | null | undefined; cancelled?: boolean | null | undefined }[],
  hooks: { notify?: (text: string) => Promise<void>; post?: (subject: string, body: string) => Promise<void> } = {}): Promise<string | undefined> {
  if (ctx.runner.dryRun) return undefined;
  const lost = rows.filter(r => r.tmuxLost && !r.closed && !r.cancelled && r.hint?.startsWith(SERVER_LOST)).map(r => r.task).sort();
  const file = tmuxServerLossPath(ctx.config);
  let incident: { at: number; tasks: string[] } | undefined;
  try { incident = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* no incident */ }
  if (!lost.length) {
    if (incident) fs.rmSync(file, { force: true });
    return undefined;
  }
  if (incident && Array.isArray(incident.tasks)) {
    if (lost.some(task => !incident!.tasks.includes(task))) await ctx.runner.writeFile(file, JSON.stringify({ ...incident, tasks: [...new Set([...incident.tasks, ...lost])].sort() }));
    return undefined;
  }
  await ctx.runner.writeFile(file, JSON.stringify({ at: ctx.runner.now(), tasks: lost }));
  const load = readyLoadSample();
  const text = `⚠ SERWER TMUX UTRACONY: ${lost.length} ${lost.length === 1 ? 'okno zadania zniknęło' : 'okien zadań zniknęło naraz'} (${lost.slice(0, 8).join(', ')}${lost.length > 8 ? ', …' : ''}); ` +
    `obciążenie Maca ${load.load1.toFixed(1)} (${load.cores} CPU). Agenci tych zadań nie działają – sprawdź pamięć/obciążenie, potem agentctl resume.`;
  // One lost window already has its own per-task desktop notice saying "tmux server/session lost"; the incident notice is for several.
  if (lost.length > 1) await hooks.notify?.(text).catch(() => undefined);
  await recordJournal(ctx, { kind: 'tmux-server-lost', text }).catch(() => undefined);
  await hooks.post?.('Serwer tmux utracony', text).catch(() => undefined);
  return text;
}
