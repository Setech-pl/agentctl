import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GlobalConfig } from './config.ts';
import type { Context } from './context.ts';
import { instanceName } from './instance.ts';
import { recordJournal } from './journal.ts';
import { notifyPhone } from './phone-send.ts';
import { DEFAULT_STALE_ALARM_S, watchHealth, type WatchHealth } from './watch-health.ts';

/**
 * WATCHDEAD0279 (prod 03.12: the dev watch was dead for more than 30 minutes and nobody noticed): per instance, a watch snapshot older
 * than `watch.stale_alarm_s` (default 300) puts one line on top of events_since, status, board and doctor with the exact restart command,
 * and one desktop/ntfy notification per incident (an incident is one last snapshot: a watch that publishes again ends it).
 */
export { DEFAULT_STALE_ALARM_S };
export const watchDeadIncidentPath = (config: GlobalConfig): string => path.join(config.stateDir, 'watch-dead-alarm.json');

/** The restart command for this instance, run from the home folder; a non-default AGENTCTL_HOME is part of it. */
export function watchRestartCommand(config: Pick<GlobalConfig, 'path'>, home = os.homedir()): string {
  const dir = path.dirname(config.path);
  const shown = dir === home ? '~' : dir.startsWith(`${home}${path.sep}`) ? `~/${dir.slice(home.length + 1)}` : dir;
  return dir === path.join(home, '.agentctl') ? 'cd ~ && agentctl watch --tmux --restart' : `cd ~ && AGENTCTL_HOME=${shown} agentctl watch --tmux --restart`;
}

/** The alarm line, or undefined while the watch publishes (or has never published: a fresh instance is not an incident). */
export function watchDeadLine(config: GlobalConfig, now: number, health: WatchHealth = watchHealth(config, now)): string | undefined {
  if (health.verdict !== 'dead') return undefined;
  return `⚠ WATCH NIE DZIAŁA (${instanceName(config)}): ostatnia próbka ${Math.floor((health.publicationAgeMs ?? 0) / 60_000)} min temu – uruchom: ${watchRestartCommand(config)}`;
}

/** The alarm line; the first caller that sees a new incident sends the notification (desktop + ntfy) and journals it. */
export async function watchDeadAlarm(ctx: Context, notify?: (text: string) => Promise<void>): Promise<string | undefined> {
  const health = watchHealth(ctx.config, ctx.runner.now());
  const at = health.publicationAt;
  const line = watchDeadLine(ctx.config, ctx.runner.now(), health);
  if (!line || ctx.runner.dryRun) return line;
  const file = watchDeadIncidentPath(ctx.config);
  try { if (JSON.parse(fs.readFileSync(file, 'utf8')).snapshotAt === at) return line; } catch { /* a new incident */ }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ snapshotAt: at, notifiedAt: new Date(ctx.runner.now()).toISOString() }), { flag: 'w' });
  } catch { return line; }
  // TMUXLOSS0328: a watch runs in tmux; when it died because the tmux server went, the alarm says so, and the loss is an event of its own.
  const session = await ctx.localTmux.hasSession().catch(() => true);
  const lost = session ? undefined : `⚠ SERWER TMUX UTRACONY? Sesja ${ctx.config.session} nie istnieje, a watch nie publikuje od ${Math.floor((health.publicationAgeMs ?? 0) / 60_000)} min – okna zadań i watch zniknęły razem z serwerem tmux. Uruchom: agentctl up, potem agentctl resume.`;
  if (lost) await recordJournal(ctx, { kind: 'tmux-server-lost', text: lost }).catch(() => undefined);
  await notify?.(lost ? `${line}\n${lost}` : line).catch(() => undefined);
  await recordJournal(ctx, { kind: 'watch-dead', text: line }).catch(() => undefined);
  await notifyPhone(ctx, { kind: 'watch-dead', text: line }, { forceActive: true }).catch(() => undefined);
  return line;
}

/** WATCHOVERLOAD0328: the incident of a live watch that is overloaded or publishes only old data; survives watch restarts. */
export const watchDegradedIncidentPath = (config: GlobalConfig): string => path.join(config.stateDir, 'watch-degraded-alarm.json');
/**
 * WALLNOISE0334 (dev 15.12: "Watch zdegradowany" on the owner's WALL about once an hour). The incident ended at the first tick that
 * was not degraded and the next degraded tick opened a new one, so a watch flapping around the limits told the owner again and again,
 * and never said the incident was over. An incident now ends only after DEGRADED_RECOVERY_CONFIRM_MS without degradation (a relapse
 * before that continues it); the WALL gets one notice at its start and one at its end with the duration, and at most one start notice
 * per DEGRADED_WALL_MIN_GAP_MS (the end of a start that was not posted is not posted either).
 */
export const DEGRADED_RECOVERY_CONFIRM_MS = 10 * 60_000;
export const DEGRADED_WALL_MIN_GAP_MS = 3 * 60 * 60_000;
interface DegradedIncident { since: number; notifiedAt?: number; walled?: boolean; clearSince?: number; lastWallAt?: number }

function duration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
}

export interface DegradedAlarmHooks {
  notify?: (text: string) => Promise<void>;
  /** The owner's WALL. */
  post?: (subject: string, body: string) => Promise<void>;
}

/**
 * WATCHOVERLOAD0328 (prod 12.12: the watch timed out 300–540 stages an hour for hours and the owner saw one line in events_since): a
 * watch that is alive but overloaded, or whose published data is older than `watch.stale_alarm_s`, tells the owner once per incident
 * (desktop notice, journal, WALL) after `watch.degraded_alarm_min` minutes (old data: at once). The end of the incident is journaled
 * and posted to the WALL with its duration (WALLNOISE0334). Returns the alarm text when it was sent in this call.
 */
export async function watchDegradedAlarm(ctx: Context, overload: { since?: number | undefined; reason?: string | undefined }, hooks: DegradedAlarmHooks = {}): Promise<string | undefined> {
  if (ctx.runner.dryRun) return undefined;
  const now = ctx.runner.now();
  const health = watchHealth(ctx.config, now);
  if (health.verdict === 'unknown') return undefined;
  const staleLimitMs = (ctx.config.watch.staleAlarmS ?? DEFAULT_STALE_ALARM_S) * 1000;
  const oldData = health.dataAgeMs !== undefined && health.dataAgeMs > staleLimitMs;
  const degraded = overload.since !== undefined || health.verdict !== 'ok' || oldData;
  const file = watchDegradedIncidentPath(ctx.config);
  let incident: DegradedIncident | undefined;
  let lastWallAt: number | undefined;
  try {
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DegradedIncident>;
    if (Number.isFinite(stored.lastWallAt)) lastWallAt = stored.lastWallAt;
    if (Number.isFinite(stored.since)) incident = stored as DegradedIncident;
  } catch { /* no incident */ }
  const save = (value: Partial<DegradedIncident>) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  // Between incidents the file keeps only when the WALL last heard of one.
  const close = () => lastWallAt === undefined ? fs.rmSync(file, { force: true }) : save({ lastWallAt });
  if (!degraded) {
    if (!incident) return undefined;
    if (incident.notifiedAt === undefined) { close(); return undefined; }
    if (incident.clearSince === undefined) { save({ ...incident, clearSince: now }); return undefined; }
    if (now - incident.clearSince < DEGRADED_RECOVERY_CONFIRM_MS) return undefined;
    close();
    const text = `Watch (${instanceName(ctx.config)}) znowu nadąża: dane świeże, bez przeciążenia od ${new Date(incident.clearSince).toISOString()}; ` +
      `incydent trwał ${duration(incident.clearSince - incident.since)} (od ${new Date(incident.since).toISOString()}).`;
    await recordJournal(ctx, { kind: 'watch-recovered', text }).catch(() => undefined);
    if (incident.walled) await hooks.post?.('Watch znowu nadąża', text).catch(() => undefined);
    return undefined;
  }
  if (!incident) save(incident = { since: overload.since ?? now, ...(lastWallAt !== undefined ? { lastWallAt } : {}) });
  else if (incident.clearSince !== undefined) {
    // A relapse within the confirmation period continues the incident: the owner was told, and nothing changed for them.
    const { clearSince: _, ...continued } = incident;
    save(incident = continued);
  }
  if (incident.notifiedAt !== undefined) return undefined;
  const limitMs = (ctx.config.watch.degradedAlarmMin ?? 10) * 60_000;
  if (!oldData && now - incident.since < limitMs) return undefined;
  const minutes = Math.floor((now - incident.since) / 60_000);
  const parts = [
    overload.reason ? `przeciążony (${overload.reason})` : undefined,
    health.dataAgeMs !== undefined && !health.dataFresh ? `dane sprzed ${Math.floor(health.dataAgeMs / 60_000)} min` : undefined,
    health.skipped.length ? `pominięte etapy: ${health.skipped.slice(0, 6).join(', ')}` : undefined,
  ].filter(Boolean);
  // DEGRADEDTEXT0331 / QUEUESTARVE0337: neither overload nor old data holds the queue; an overloaded watch sheds only optional stages.
  const text = `⚠ WATCH ZDEGRADOWANY (${instanceName(ctx.config)}) od ${minutes} min: ${parts.join('; ') || health.verdict}. Watch żyje i publikuje – nie restartuj go; ` +
    (overload.since !== undefined ? 'odciąż maszynę (zamknij zbędne zadania); etapy dodatkowe są rzadsze, kolejka startuje zadania dalej.' : 'sprawdź obciążenie maszyny. Kolejka startuje zadania dalej.');
  const wall = hooks.post !== undefined && (lastWallAt === undefined || now - lastWallAt >= DEGRADED_WALL_MIN_GAP_MS);
  save({ ...incident, notifiedAt: now, ...(wall ? { walled: true, lastWallAt: now } : {}) });
  await hooks.notify?.(text).catch(() => undefined);
  await recordJournal(ctx, { kind: 'watch-degraded', text }).catch(() => undefined);
  if (wall) await hooks.post!('Watch zdegradowany', text).catch(() => undefined);
  return text;
}
