import { chatQuotaWait } from './chat-quotas.ts';
import { remoteBaseProblems } from './base-reach.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentName, GlobalConfig } from './config.ts';
import { diskStartHold, taskDiskStartHold } from './disk.ts';
import type { StartVolumeSamples } from './disk.ts';
import { hostAvailability } from './host-availability.ts';
import { foreignHostPaths, foreignPathText } from './host-paths.ts';
import { checkHostLimit } from './host-limits.ts';
import type { HostSlot } from './host-limits.ts';
import { hostCapabilitiesFresh, hostsCachePath, readHostsCache } from './hosts.ts';
import type { HostHealth, HostsCache } from './hosts.ts';
import { collectMachine } from './machine.ts';
import { legacyLocalTarget, resolveSpecForPlacement, specHost, splitSpecs } from './spec.ts';
import { findRecordAnywhere } from './taskstore.ts';

export interface PlacementOrder {
  task: string;
  spec: string;
  agent: AgentName;
  owner?: string;
  host?: string;
  after: string[];
  reviewOf?: string;
  queuedAt: string;
  reuse?: boolean;
  perf?: boolean;
}

/** HOSTTOOLS0343: a degraded toolchain sample holds starts for this long at most when no newer sample comes (the watch samples every 30-60 s). */
export const TOOLCHAIN_HOLD_MAX_AGE_MS = 10 * 60_000;

let cacheMemo: { key: string; cache: HostsCache | undefined } | undefined;
/** The hosts cache, parsed again only when its file changed (placement runs for every queued entry of a view). */
function hostsCacheMemo(now: number): HostsCache | undefined {
  let key = '-';
  try { const st = fs.statSync(hostsCachePath(process.env)); key = `${hostsCachePath(process.env)}:${st.mtimeMs}:${st.size}:${Math.floor(now / 60_000)}`; } catch { /* no cache */ }
  if (cacheMemo?.key !== key) cacheMemo = { key, cache: key === '-' ? undefined : readHostsCache(process.env, now) };
  return cacheMemo.cache;
}

/**
 * HOSTTOOLS0343 (WALL agentctl-932, 22.12: dyld "Library not loaded: libsimdjson.39.dylib" after `brew upgrade`): a host whose `node -v`
 * or `npm -v` fails holds every new start that runs a setup there, instead of failing those setups one by one.
 */
export function toolchainHold(name: string, sample: Pick<HostHealth, 'toolchain' | 'capabilitiesAt' | 'probedAt'> | undefined, needsSetup: boolean, now: number): string | undefined {
  const problem = sample?.toolchain?.problem;
  if (!problem || !needsSetup || now - Date.parse(sample!.capabilitiesAt ?? sample!.probedAt) > TOOLCHAIN_HOLD_MAX_AGE_MS) return undefined;
  return `[${name}] host zdegradowany: ${problem}; start z setupem czeka na sprawne node/npm`;
}

export type Placement = { host?: string; reason: string; hold?: never } | { hold: string; host?: never; reason?: never };

/** `volumes`: the free-space samples of this view or watch tick (PLACESTATFS0336); without them each call reads its devices itself. */
export function choosePlacement(config: GlobalConfig, order: PlacementOrder, live: readonly HostSlot[], now: number, volumes?: StartVolumeSamples): Placement {
  const raw = splitSpecs(order.spec)[0]!;
  const requested = specHost(raw, config, order.owner);
  const auto = requested === 'auto';
  if (legacyLocalTarget(raw, config)) return { host: 'local', reason: '[local] host SSH wskazany w zleceniu' };
  if (!auto && requested === 'local' && !config.localHost && !raw.header.reuse_worktree) {
    const available = hostAvailability(config, 'local', undefined, now);
    // High load only alerts unless the owner opts in to holding starts on it (queue.hold_on_load).
    const machine = !config.queue.holdOnLoad || config.capacity.loadThreshold === undefined ? undefined : collectMachine(config);
    if (available || machine?.overloaded) return { hold: available ?? `obciążenie (load1 ${machine!.loadAverage[0]!.toFixed(1)} > ${machine!.threshold}) [local]` };
    const local = resolveSpecForPlacement(raw, { config, owner: order.owner });
    const broken = toolchainHold('local', hostsCacheMemo(now)?.hosts.find(sample => sample.name === 'local'), needsSetup(raw, local, false), now);
    if (broken) return { hold: broken };
    const disk = diskStartHold(config, local.repos, volumes);
    return disk ? { hold: disk } : { reason: '[local] host domyślny' };
  }
  const cache = readHostsCache(process.env, now);
  const health = new Map(cache?.hosts.map(sample => [sample.name, sample]));
  const eligible: { name: string; running: number }[] = [];
  const reasons: string[] = [];
  let offlineGrace = false;
  const unknownLogin = new Map<string, string>();
  const source = resolveSpecForPlacement(raw, { config, owner: order.owner });
  const refs = [source.reuseWorktree, source.setupFromTask, ...(source.reviewOfAll ?? [order.reviewOf]), ...source.repos.map(r => /^@([^:]+)/.exec(r.base ?? '')?.[1]), ...order.after];
  if (order.reuse) refs.unshift(order.task);
  const related = auto ? refs.flatMap(id => {
    const task = id && findRecordAnywhere(config, id);
    return task ? [task.host ?? 'local'] : [];
  }) : [];
  const reuse = source.reuseWorktree ? findRecordAnywhere(config, source.reuseWorktree) : undefined;
  const hardAffinity = reuse ? reuse.host ?? 'local' : order.reuse && related[0] || undefined;
  if (source.reuseWorktree && !reuse?.closed) return { hold: `[${requested}] czeka na worktree ${source.reuseWorktree}` };
  if (hardAffinity && !auto && hardAffinity !== requested) return { hold: `[${requested}] worktree zadania znajduje się na [${hardAffinity}]` };
  const remotes = Object.keys(config.hosts).filter(name => name !== 'local').filter(name => {
    const h = config.hosts[name]!;
    return h.providers.includes(order.agent) && source.repos.every(r => Object.hasOwn(h.repos, (r.name ?? path.basename(r.path)))) && !source.review && !source.reviewMode && !source.mergeBaseCheck;
  });
  const names = hardAffinity ? [hardAffinity] : auto ? [...remotes, 'local'] : [requested];
  for (const name of names) {
    const host = name === 'local' ? undefined : name;
    const sample = health.get(name);
    const freshCapabilities = sample !== undefined && hostCapabilitiesFresh(sample, now);
    const available = hostAvailability(config, name, freshCapabilities ? sample : undefined, now);
    if (available) { reasons.push(available); continue; }
    const policy = host ? config.hosts[host] : config.localHost;
    if (host && !policy) { reasons.push(`[${host}] brak konfiguracji`); continue; }
    const broken = toolchainHold(name, sample, needsSetup(raw, source, Boolean(host)), now);
    if (broken) { reasons.push(broken); continue; }
    // HOSTPATH0343: an automatic order is never placed on a host where the absolute paths it names (another host's home) do not exist.
    const foreign = auto ? foreignHostPaths(config, raw, name, health, source.report) : [];
    if (foreign.length) { reasons.push(`[${name}] ${foreignPathText(foreign)}`); continue; }
    // ROUTE0329: an automatic order goes to a host only when that host can get every base (origin, its own fetched-back ref or mac_ssh).
    const baseProblem = host && auto && !hardAffinity ? remoteBaseProblems(config, host, source.repos) : undefined;
    if (baseProblem) { reasons.push(`[${name}] ${baseProblem.reason}`); continue; }
    const strict = auto || order.perf || policy?.loadThreshold !== undefined;
    if (!strict && host && sample && sample.state !== 'reachable') { reasons.push(`[${name}] ${sample.state}`); continue; }
    if (strict) {
      const age = sample ? now - Date.parse(sample.probedAt) : Infinity;
      let backoff = 0;
      if (host) {
        try {
          const connection = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'hosts', `${host}.json`), 'utf8'));
          if (connection.reachabilityState && connection.unreachable && connection.retryAt > now) backoff = connection.retryAt;
        } catch { /* No runtime sample yet. */ }
      }
      if (backoff || !sample || !Number.isFinite(age) || age > 60_000 || sample.state !== 'reachable') {
        const since = sample?.offlineSince ?? sample?.probedAt ?? order.queuedAt;
        if (auto && host && now - Math.max(Date.parse(since), Date.parse(order.queuedAt)) < config.placement.failoverAfterMs) offlineGrace = true;
        reasons.push(`[${name}] ${backoff ? 'SSH niedostępne' : sample?.state === 'reachable' || !sample ? 'brak świeżej próbki hosta' : sample.state}`);
        continue;
      }
      if (!freshCapabilities) { reasons.push(`[${name}] brak świeżej próbki możliwości hosta`); continue; }
      const cli = sample.clis?.find(cli => cli.id === order.agent);
      // LOGIN0329: only a confirmed logged-out CLI blocks; `unknown` (no login check known for this CLI, or the check timed out) starts.
      if (!cli?.present) { reasons.push(`[${name}] ${order.agent}: brak CLI ${cli?.command ?? order.agent} na hoście (próbka ${sample.capabilitiesAt ?? sample.probedAt})`); continue; }
      if (cli.loggedIn === 'out') { reasons.push(`[${name}] ${order.agent}: CLI ${cli.command} wylogowany (próbka ${sample.capabilitiesAt ?? sample.probedAt}); zaloguj się na hoście`); continue; }
      if (cli.loggedIn !== 'in') unknownLogin.set(name, `logowanie ${cli.command} nieznane (brak sprawdzenia dla ${order.agent}; start nie jest blokowany)`);
      if (host && (!sample.tmux?.present || source.repos.some(repo => !sample.repos?.some(r => r.present && r.name === (repo.name ?? path.basename(repo.path)))))) {
        reasons.push(`[${name}] brak tmux lub klonu repozytorium`);
        continue;
      }
      if (host && (!sample.disk || sample.disk.workDir !== config.hosts[host]?.workDir)) { reasons.push(`[${name}] brak odczytu work_dir`); continue; }
      const threshold = policy?.loadThreshold ?? config.capacity.loadThreshold ?? 3 * (sample.cpus ?? 1);
      if (sample.load === undefined || sample.load > threshold) { reasons.push(`[${name}] load1 ${sample.load ?? '?'} (limit ${threshold})`); continue; }
    }
    if (name === 'local' && config.queue.holdOnLoad && config.capacity.loadThreshold !== undefined && collectMachine(config).overloaded) {
      reasons.push('[local] obciążenie przekracza limit');
      continue;
    }
    if (!host && auto && source.repos.some(repo => !fs.existsSync(repo.path))) { reasons.push('[local] brak klonu repozytorium'); continue; }
    if (host && config.disk.minFreeStartGb > 0 && sample?.capabilitiesStale && !freshCapabilities) { reasons.push(`[${name}] brak świeżego odczytu work_dir`); continue; }
    const disk = host ? taskDiskStartHold(config, host, [], now, volumes) : diskStartHold(config, source.repos, volumes);
    const limit = checkHostLimit(config, { host, agent: order.agent, perf: order.perf }, live) ?? (auto ? chatQuotaWait(config, { ...order, host }, live) : undefined);
    if (disk || limit) { reasons.push(`[${name}] ${disk ?? limit}`); continue; }
    eligible.push({ name, running: live.filter(w => w.agent && (w.host ?? 'local') === name && !w.reportReady).length });
  }
  const preferred = [...new Set([...related, ...config.placement.prefer, ...names])];
  const selected = eligible.filter(h => h.name !== 'local' || !offlineGrace || related[0] === 'local')
    .sort((a, b) => Number(b.name === related[0]) - Number(a.name === related[0]) || a.running - b.running || preferred.indexOf(a.name) - preferred.indexOf(b.name))[0];
  if (!selected) return { hold: [...reasons, ...(offlineGrace ? ['[local] czeka na failover'] : [])].join(' · ') || `[${requested}] brak wolnego hosta` };
  const login = unknownLogin.get(selected.name);
  return { host: selected.name === 'local' ? undefined : selected.name, reason: `${auto
    ? `[${selected.name}] ${selected.name === related[0] ? 'worktree powiązanego zadania' : `wolne limity, ${selected.running} aktywnych zadań`}`
    : `[${selected.name}] host wskazany w zleceniu`}${login ? `; ${login}` : ''}` };
}

/** HOSTTOOLS0343: whether a start runs a setup on its host. A remote host may add its own project setup unless every repository sets one explicitly. */
function needsSetup(raw: { header: Record<string, unknown> }, spec: ReturnType<typeof resolveSpecForPlacement>, remote: boolean): boolean {
  if (raw.header.read_only === true || spec.reviewMode) return false;
  return Boolean(spec.setupFromTask) || spec.repos.some(r => (r.setup?.length ?? 0) > 0 || r.nodeModules === 'clone') || (remote && !spec.repos.every(r => r.setupExplicit));
}
