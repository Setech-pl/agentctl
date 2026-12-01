import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './atomic-file.ts';
import type { GlobalConfig } from './config.ts';
import type { ProviderId } from './providers/types.ts';
import type { TaskRecord } from './taskstore.ts';
import { agentHomes, UsageReader } from './usage-sources.ts';
import { readTaskSessions } from './usage.ts';
import { AgentctlError, isObject } from './util.ts';

/*
 * SPEED0277-GUARD (owner decision 2026-11-29 07:46: speed must be Standard). Codex 0.167–0.172 has three speeds: Standard (the default
 * service tier), Fast (`service_tier = "fast"`, request value `priority`; some models default to it) and Ultrafast. agentctl:
 *  1. forces Standard at every Codex launch with the CLI's own overrides (`-c service_tier="default"`, and `features.fast_mode` /
 *     `features.ultrafast_mode` off, the same as `--disable fast_mode --disable ultrafast_mode`); they come after the user's flags;
 *  2. reads the speed of every live Codex task from its footer (status line) and its session log (`service_tier` of a turn);
 *  3. a speed outside `providers_config.codex.allowed_speeds` (default [standard]) makes the task needs-attention
 *     ("speed fast, expected standard") and holds every further Codex start on that host until a Standard reading.
 */

export type Speed = string;
export const STANDARD = 'standard';

/** `providers_config.<p>.allowed_speeds` when the config does not set it; a provider without an entry is not guarded. */
export const ALLOWED_SPEEDS_DEFAULT: Readonly<Partial<Record<ProviderId, readonly Speed[]>>> = { codex: [STANDARD] };
export const KNOWN_SPEEDS = ['standard', 'fast', 'ultrafast', 'flex'] as const;

export function allowedSpeeds(config: Pick<GlobalConfig, 'providersConfig'>, agent: string): readonly Speed[] | undefined {
  return config.providersConfig?.[agent as ProviderId]?.allowedSpeeds ?? ALLOWED_SPEEDS_DEFAULT[agent as ProviderId];
}

/**
 * The Codex overrides that pin the speed: appended after the user's flags, so a flag in agents.codex.flags cannot switch Fast back on.
 * A config that allows fast or ultrafast leaves that mode alone.
 */
export function speedLaunchArgs(config: Pick<GlobalConfig, 'providersConfig'>, agent: string): string[] {
  const allowed = allowedSpeeds(config, agent);
  if (agent !== 'codex' || !allowed) return [];
  const args: string[] = [];
  if (!allowed.includes('fast') && !allowed.includes('ultrafast')) args.push('-c', 'service_tier="default"');
  if (!allowed.includes('fast')) args.push('-c', 'features.fast_mode=false');
  if (!allowed.includes('ultrafast')) args.push('-c', 'features.ultrafast_mode=false');
  return args;
}

/** A service tier as Codex writes it (config, model catalog, session log) as a speed: priority/fast → fast; null/default → standard. */
export function speedOfTier(tier: unknown): Speed | undefined {
  if (tier === null) return STANDARD;
  if (typeof tier !== 'string') return undefined;
  const t = tier.trim().toLowerCase();
  if (t === '' || t === 'default' || t === 'standard' || t === 'auto') return STANDARD;
  if (t === 'priority' || t === 'fast') return 'fast';
  if (/^[a-z][a-z0-9_-]{0,23}$/.test(t)) return t;
  return undefined;
}

const MODEL_ID = /\b(?:gpt|codex|o\d)[\w.-]*\b/i;
const SPEED_WORD = /(?:^|[\s·•|,:()[\]⚡])(ultrafast|fast|standard)(?:\s+mode)?(?=$|[\s·•|,:()[\]])/i;

/**
 * The speed the Codex footer shows. Only the bottom lines count (the status line under the input), and only a line that names a model
 * or says "… mode": "gpt-6.2-astra high · fast", "Fast mode", "Ultrafast". A footer that names no speed says nothing (undefined).
 */
export function speedFromScreen(screen: string): Speed | undefined {
  const lines = screen.split('\n').map((l) => l.trim()).filter(Boolean).slice(-4);
  for (const line of lines.reverse()) {
    if (/\bultrafast\b(?:\s+mode)?/i.test(line) && (MODEL_ID.test(line) || /\bultrafast\s+mode\b|⚡\s*ultrafast/i.test(line))) return 'ultrafast';
    if (!MODEL_ID.test(line) && !/\b(?:fast|standard)\s+mode\b|⚡\s*fast/i.test(line)) continue;
    const word = SPEED_WORD.exec(line)?.[1]?.toLowerCase();
    if (word) return word;
  }
  return undefined;
}

/** The newest speed in the text of a Codex session log: the last entry whose payload carries `service_tier`. */
export function speedFromSessionText(text: string): Speed | undefined {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!/service_?tier/i.test(line)) continue;
    try {
      const o: unknown = JSON.parse(line);
      const payload = isObject(o) && isObject(o.payload) ? o.payload : undefined;
      if (!payload) continue;
      const key = 'service_tier' in payload ? 'service_tier' : 'serviceTier' in payload ? 'serviceTier' : undefined;
      if (key) return speedOfTier(payload[key]);
    } catch { /* incomplete line */ }
  }
  return undefined;
}

const sessionSpeeds = new Map<string, { file?: string; size: number; speed?: Speed; scannedAt: number }>();
const TAIL = 65536;

/** The speed in the session log the task's own events attributed to it (never a guess from the worktree); a bounded tail read. */
export function sessionSpeed(config: GlobalConfig, record: TaskRecord, now: number): Speed | undefined {
  if (record.agent !== 'codex' || record.host) return undefined;
  const key = `${config.stateDir}:${record.window}:${record.attemptId ?? record.started}`;
  let seen = sessionSpeeds.get(key);
  if (!seen?.file && (!seen || now - seen.scannedAt >= 60_000)) {
    const ids = readTaskSessions(config, record.window).codex.map((s) => s.id);
    const home = record.env.CODEX_HOME ?? agentHomes(config).codex;
    const file = ids.length ? new UsageReader(undefined).codexSessions(home, Date.parse(record.started), now).reverse().find((f) => ids.some((id) => f.endsWith(`${id}.jsonl`))) : undefined;
    seen = { ...(file ? { file } : {}), size: -1, scannedAt: now };
    if (sessionSpeeds.size > 2000) sessionSpeeds.delete(sessionSpeeds.keys().next().value!);
    sessionSpeeds.set(key, seen);
  }
  if (!seen.file) return undefined;
  let fd: number | undefined;
  try {
    fd = fs.openSync(seen.file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === seen.size) return seen.speed;
    const from = Math.max(0, size - TAIL);
    const buf = Buffer.alloc(size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    const speed = speedFromSessionText(buf.toString()) ?? seen.speed;
    seen.size = size;
    if (speed) seen.speed = speed;
    return speed;
  } catch { return seen.speed; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** The task's speed: the footer wins (it is what the user switched last); the session log otherwise. */
export function observeSpeed(config: GlobalConfig, record: TaskRecord, screen: string, now: number): Speed | undefined {
  if (record.agent !== 'codex') return undefined;
  return speedFromScreen(screen) ?? sessionSpeed(config, record, now);
}

// ---- the per-host hold: no further Codex start on a host where a task ran outside the allowed speeds

export interface SpeedHold { speed: Speed; task: string; at: string }
export const speedHoldFile = (config: Pick<GlobalConfig, 'stateDir'>): string => path.join(config.stateDir, 'speed-hold.json');
export const hostKey = (host: string | undefined): string => host ?? 'local';

export function readSpeedHolds(config: Pick<GlobalConfig, 'stateDir'>): Record<string, SpeedHold> {
  try {
    const data: unknown = JSON.parse(fs.readFileSync(speedHoldFile(config), 'utf8'));
    if (!isObject(data)) return {};
    return Object.fromEntries(Object.entries(data).filter(([, v]) => isObject(v) && typeof v.speed === 'string' && typeof v.task === 'string' && typeof v.at === 'string')) as Record<string, SpeedHold>;
  } catch { return {}; }
}

function writeSpeedHolds(config: Pick<GlobalConfig, 'stateDir'>, holds: Record<string, SpeedHold>): void {
  fs.mkdirSync(config.stateDir, { recursive: true });
  atomicWriteFile(speedHoldFile(config), `${JSON.stringify(holds, null, 2)}\n`);
}

/** Record a reading: a disallowed speed sets the hold of the host (once per task and speed), an allowed one clears it. true: changed. */
export function recordSpeedReading(config: Pick<GlobalConfig, 'stateDir'>, host: string | undefined, task: string, speed: Speed, allowed: readonly Speed[], now: number): boolean {
  const holds = readSpeedHolds(config), key = hostKey(host), held = holds[key];
  if (allowed.includes(speed)) {
    if (!held) return false;
    delete holds[key];
  } else {
    if (held && held.speed === speed && held.task === task) return false;
    holds[key] = { speed, task, at: new Date(now).toISOString() };
  }
  writeSpeedHolds(config, holds);
  return true;
}

/** Lift a host's hold by hand (`agentctl speed --clear <host>`): the owner checked that Codex runs Standard there. */
export function clearSpeedHold(config: Pick<GlobalConfig, 'stateDir'>, host: string): boolean {
  const holds = readSpeedHolds(config);
  if (!holds[host]) return false;
  delete holds[host];
  writeSpeedHolds(config, holds);
  return true;
}

/** Why a start of `agent` on `host` waits, or undefined. Only a guarded provider (codex) is held. */
export function speedHoldText(config: Pick<GlobalConfig, 'stateDir' | 'providersConfig'>, agent: string, host: string | undefined): string | undefined {
  const allowed = allowedSpeeds(config, agent);
  if (!allowed) return undefined;
  const held = readSpeedHolds(config)[hostKey(host)];
  return held ? `wstrzymane: ${agent} speed ${held.speed} w ${held.task} na ${hostKey(host)}, oczekiwano ${allowed.join('/')}; kolejny start po odczycie Standard (albo agentctl speed --clear ${hostKey(host)})` : undefined;
}

/** The launch guard: a held host refuses every Codex start (new, resume, queue). */
export function assertSpeedClear(config: Pick<GlobalConfig, 'stateDir' | 'providersConfig'>, order: { task: string; agent: string; host?: string | undefined }): void {
  const text = speedHoldText(config, order.agent, order.host);
  if (text) throw new AgentctlError(`${order.task}: ${text}`);
}

// ---- PREAMBLE0277-CODEX: the prompt gate (owner decision 2026-11-29 07:46)

/** The first paragraph of every task prompt of the provider (`providers_config.<p>.prompt_preamble`); codex by default. */
export const PROMPT_PREAMBLE_DEFAULT: Readonly<Partial<Record<ProviderId, string>>> = {
  codex: 'Speed must be Standard. If Fast or Ultrafast is active, stop and report `Werdykt: BLOCKED – speed <mode>`.',
};

/** The preamble agentctl puts before the task prompt of `agent`; an empty `prompt_preamble: ""` switches it off. */
export function promptPreamble(config: Pick<GlobalConfig, 'providersConfig'>, agent: string): string | undefined {
  const text = config.providersConfig?.[agent as ProviderId]?.promptPreamble ?? PROMPT_PREAMBLE_DEFAULT[agent as ProviderId];
  return text?.trim() ? text.trim() : undefined;
}

/** The needs-attention hint of a task running outside the allowed speeds. */
export const speedHint = (speed: Speed, allowed: readonly Speed[]): string => `speed ${speed}, expected ${allowed.join('/')}`;
