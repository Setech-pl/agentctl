import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GlobalConfig } from './config.ts';
import type { Context } from './context.ts';
import { instanceName } from './instance.ts';
import { recordJournal } from './journal.ts';
import { notifyPhone } from './phone-send.ts';
import { watchPublicationTime } from './watch-snapshot.ts';

/**
 * WATCHDEAD0279 (prod 03.12: the dev watch was dead for more than 30 minutes and nobody noticed): per instance, a watch snapshot older
 * than `watch.stale_alarm_s` (default 300) puts one line on top of events_since, status, board and doctor with the exact restart command,
 * and one desktop/ntfy notification per incident (an incident is one last snapshot: a watch that publishes again ends it).
 */
export const DEFAULT_STALE_ALARM_S = 300;
export const watchDeadIncidentPath = (config: GlobalConfig): string => path.join(config.stateDir, 'watch-dead-alarm.json');

/** The restart command for this instance, run from the home folder; a non-default AGENTCTL_HOME is part of it. */
export function watchRestartCommand(config: Pick<GlobalConfig, 'path'>, home = os.homedir()): string {
  const dir = path.dirname(config.path);
  const shown = dir === home ? '~' : dir.startsWith(`${home}${path.sep}`) ? `~/${dir.slice(home.length + 1)}` : dir;
  return dir === path.join(home, '.agentctl') ? 'cd ~ && agentctl watch --tmux --restart' : `cd ~ && AGENTCTL_HOME=${shown} agentctl watch --tmux --restart`;
}

/** The alarm line, or undefined while the watch publishes (or has never published: a fresh instance is not an incident). */
export function watchDeadLine(config: GlobalConfig, now: number, at = watchPublicationTime(config)): string | undefined {
  if (at === undefined) return undefined;
  const limit = (config.watch.staleAlarmS ?? DEFAULT_STALE_ALARM_S) * 1000;
  if (now - at <= limit) return undefined;
  return `⚠ WATCH NIE DZIAŁA (${instanceName(config)}): ostatnia próbka ${Math.floor((now - at) / 60_000)} min temu – uruchom: ${watchRestartCommand(config)}`;
}

/** The alarm line; the first caller that sees a new incident sends the notification (desktop + ntfy) and journals it. */
export async function watchDeadAlarm(ctx: Context, notify?: (text: string) => Promise<void>): Promise<string | undefined> {
  const at = watchPublicationTime(ctx.config);
  const line = watchDeadLine(ctx.config, ctx.runner.now(), at);
  if (!line || ctx.runner.dryRun) return line;
  const file = watchDeadIncidentPath(ctx.config);
  try { if (JSON.parse(fs.readFileSync(file, 'utf8')).snapshotAt === at) return line; } catch { /* a new incident */ }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ snapshotAt: at, notifiedAt: new Date(ctx.runner.now()).toISOString() }), { flag: 'w' });
  } catch { return line; }
  await notify?.(line).catch(() => undefined);
  await recordJournal(ctx, { kind: 'watch-dead', text: line }).catch(() => undefined);
  await notifyPhone(ctx, { kind: 'watch-dead', text: line }, { forceActive: true }).catch(() => undefined);
  return line;
}
