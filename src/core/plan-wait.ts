import fs from 'node:fs';
import path from 'node:path';
import type { AgentName, GlobalConfig } from './config.ts';
import { providerHolds } from './provider-hold.ts';
import { activeProviders } from './providers/registry.ts';
import { readQueue } from './queue.ts';
import type { StatusRow } from './status.ts';
import { formatReset } from './usage.ts';
import { formatDuration } from './util.ts';

/**
 * PLANWAIT0279 (agentctl-662, VS65): tasks that wait on an exhausted provider plan say so in status and on the board: the provider, the
 * reason, the reset time and which tasks wait (limited windows and queued tasks). After the reset watch continues the limited windows
 * (`limited.auto_resume`) and starts the queued tasks by itself; the line says that, or how to continue when auto-resume is off.
 */
const clip = (text: string, max = 80): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text).replace(/\s+/g, ' ').trim();

function episodeResets(config: Pick<GlobalConfig, 'path'>): Partial<Record<AgentName, number>> {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(path.dirname(config.path), 'limited-retries.json'), 'utf8')) as Record<string, { reset?: number | null }>;
    return Object.fromEntries(Object.entries(state).flatMap(([agent, episode]) => typeof episode?.reset === 'number' ? [[agent, episode.reset]] : []));
  } catch { return {}; }
}

export function planWaitLines(config: GlobalConfig, rows: readonly StatusRow[], now: number): string[] {
  const holds = providerHolds(config, now), resets = episodeResets(config);
  // The queue is read only while a provider is held (the snapshot path of status stays free of directory scans otherwise).
  let queue: ReturnType<typeof readQueue> = [];
  if (Object.keys(holds).length) try { queue = readQueue(config); } catch { /* no queue */ }
  return activeProviders(config).flatMap(provider => {
    const limited = rows.filter(r => r.agent === provider && r.state === 'limited' && r.window === 'alive' && !r.closed && !r.cancelled);
    const hold = holds[provider];
    const queued = hold ? queue.filter(e => e.agent === provider && e.status === 'queued').map(e => e.task) : [];
    if (!limited.length && !queued.length) return [];
    const rowReset = limited.map(r => r.limitEvidence?.reset).filter((n): n is number => typeof n === 'number');
    const reset = resets[provider] ?? (rowReset.length ? Math.max(...rowReset) : undefined) ?? (hold ? Date.parse(hold.until) : undefined);
    const evidence = limited.find(r => r.limitEvidence?.text)?.limitEvidence?.text ?? hold?.reason;
    const when = reset === undefined || !Number.isFinite(reset) ? 'reset n/d' : reset > now ? `reset ${formatReset(reset, now)} (za ${formatDuration(reset - now)})` : `reset minął ${formatReset(reset, now)}`;
    const waiting = [...limited.map(r => `${r.task} (limited)`), ...queued.map(task => `${task} (kolejka)`)].join(', ');
    const after = limited.length && !config.limited.autoResume
      ? `limited.auto_resume wyłączone – po resecie: agentctl send ${limited[0]!.task} "${config.limited.message}"`
      : `po resecie watch ${[limited.length ? 'wznowi okna' : '', queued.length ? 'uruchomi kolejkę' : ''].filter(Boolean).join(' i ')} automatycznie`;
    return [`limit planu ${provider} wyczerpany${evidence ? ` (${clip(evidence)})` : ''}: ${when}; czekają: ${waiting}; ${after}`];
  });
}
