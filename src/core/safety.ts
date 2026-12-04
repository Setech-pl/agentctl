import { provider, isActive, providerCommand } from './providers/registry.ts';
import type { ProviderId, LaunchOrder } from './providers/types.ts';
import type { GlobalConfig } from './config.ts';
import { splitFlag } from './providers/safety.ts';
import { agyModelProblem } from './providers/agy.ts';
import { AgentctlError } from './util.ts';
import { bannedBy, bannedModelsOf } from './matrix.ts';
import { assertSpeedClear } from './speed.ts';

/** The variables of the Z.ai/Anthropic authentication that agentctl never writes into a task environment, TASK.md or a launch script. */
export const ANTHROPIC_SECRET_ENV = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'] as const;

/**
 * The task environment glm tasks get unless `providers_config.glm.env` says otherwise. Claude Code's auto mode asks the Anthropic
 * server whether a session may use it; behind the Z.ai endpoint that check cannot succeed, so the glm default switches it off.
 * Claude tasks never get it, and it is never written to ~/.claude/settings.json.
 */
export const GLM_DEFAULT_ENV: Readonly<Record<string, string>> = { CLAUDE_CODE_AUTO_MODE_SERVER: '0' };

/**
 * REMOTEENV0279 (agentctl-692): the provider homes of the Mac. A host task never gets them from the Mac (process env, `env:`,
 * `agents.<p>.env`, `usage.*_dir`); the host uses `hosts.<h>.env` (or its project `.agentctl.yaml`) or the CLI default.
 */
export const PROVIDER_HOME_ENV = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_CODE_HOME', 'GLM_CONFIG_DIR'] as const;
export function withoutProviderHomes(env: Record<string, string> | undefined): Record<string, string> {
  const copy = { ...env };
  for (const key of PROVIDER_HOME_ENV) delete copy[key];
  return copy;
}
/** A value that names a directory of the Mac (its home or /Users/...): never meaningful on a Linux host. */
export function isMacPath(value: string, home: string): boolean {
  return value.startsWith('/Users/') || value === home || value.startsWith(`${home}/`);
}

/** `glm` tasks get the Z.ai endpoint and token only from the claude-glm wrapper; every other provider's environment stays exactly as configured. */
export function launchEnvFor(config: GlobalConfig, order: LaunchOrder & { agent: ProviderId }, env: Record<string, string>): Record<string, string> {
  if (order.agent !== 'glm') return env;
  // Lowest to highest: the glm defaults, providers_config.glm.env, then what the settings and the spec set (already merged into `env`).
  const merged = { ...GLM_DEFAULT_ENV, ...config.providersConfig?.glm?.env, ...env };
  for (const name of ANTHROPIC_SECRET_ENV) delete merged[name];
  return merged;
}

/** Default preserves the public 0.17.4 checker; explicit calls use only the target adapter. */
export function findAutoAcceptFlag(args: string[], id: ProviderId = 'claude'): string | undefined {
  const safety = provider(id).safety;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!, [flag] = splitFlag(arg);
    if (safety.forbiddenFlags.includes(flag)) return arg;
    const hit = safety.check(args.slice(i, i + 2));
    if (hit) return hit;
  }
  return undefined;
}

export function assertSafeArgs(id: ProviderId, args: string[]): void {
  const bad = findAutoAcceptFlag(args, id);
  if (bad) throw new AgentctlError(`${id}: "${bad}" enables auto-accept or non-interactive approval bypass, which agentctl never allows`);
}

/** Runs after every provider translation, and again before window creation/resume. */
export function validateLaunch(config: GlobalConfig, order: LaunchOrder & { agent: ProviderId }, env: Record<string, string>): void {
  if (!isActive(config, order.agent)) throw new AgentctlError(`provider ${order.agent} is not enabled; add it to providers: [claude, codex, kimi]`);
  // The last guard of the model ban: spec, resume and move replace a banned model before they get here.
  const banned = bannedBy(order.model, bannedModelsOf(config, order.agent));
  if (banned) throw new AgentctlError(`${order.task}: ${order.agent} ${order.model} is banned (providers_config.${order.agent}.banned_models: ${banned})`);
  const adapter = provider(order.agent), settings = config.agents[order.agent];
  assertSafeArgs(order.agent, adapter.argv({ ...order, command: providerCommand(config, order.agent) }, settings, []));
  if (order.agent === 'agy') {
    // AGY0284: agy runs on this Mac only (its login lives in the local agy profile), and a model the CLI does not list is refused, never replaced.
    if ((order as LaunchOrder & { host?: string }).host) throw new AgentctlError(`${order.task}: agy runs only on the local host (no remote hosts)`);
    const problem = agyModelProblem(config, order.model, order.effort);
    if (problem) throw new AgentctlError(`${order.task}: agy: ${problem}`);
  }
  // Host permissions/catalog are checked from the host's config by prepareRemoteTask.
  if ((order as LaunchOrder & { host?: string }).host && order.agent === 'kimi') {
    const remoteEnv = { ...settings.env, ...env };
    if (remoteEnv.KIMI_CODE_TRUST_WORKSPACE !== undefined || /^(false|0|off|no)$/i.test(remoteEnv.KIMI_CODE_DANGEROUS_COMMAND_GUARD ?? '')) throw new AgentctlError(`${order.task}: Kimi trust/guard bypass is forbidden`);
    return;
  }
  const effective: Record<string, string> = Object.fromEntries(Object.entries({ ...process.env, ...settings.env, ...env }).filter((entry): entry is [string, string] => entry[1] !== undefined));
  if (adapter.safety.validate && adapter.usage.homeEnv) effective[adapter.usage.homeEnv] = adapter.usage.home(config, effective);
  const problem = adapter.safety.validate?.(order, settings, effective);
  if (problem) throw new AgentctlError(`${order.task}: ${order.agent}: ${problem}`);
}

export function launchEnvironment(config: GlobalConfig, order: LaunchOrder & { agent: ProviderId }, env: Record<string, string>): Record<string, string> {
  validateLaunch(config, order, env);
  // SPEED0277-GUARD: a host where a Codex task ran outside allowed_speeds starts no Codex task until a Standard reading.
  assertSpeedClear(config, { task: order.task, agent: order.agent, host: (order as LaunchOrder & { host?: string }).host });
  const adapter = provider(order.agent), settings = config.agents[order.agent];
  const host = (order as LaunchOrder & { host?: string }).host;
  // REMOTEENV0279: `env` of a host task already holds the host's own homes (prepareRemoteTask); the Mac's settings never add one.
  if (host && order.agent === 'kimi') return { ...withoutProviderHomes(settings.env), ...env, KIMI_CODE_NO_AUTO_UPDATE: '1', KIMI_DISABLE_TELEMETRY: '1', AGENTCTL_TASK: order.task };
  if (host) {
    const remote = { ...withoutProviderHomes(launchEnvFor(config, order, withoutProviderHomes(settings.env))), ...env };
    return { ...remote, AGENTCTL_TASK: order.task, ...adapter.launchEnv(order, settings, remote) };
  }
  const merged = launchEnvFor(config, order, { ...settings.env, ...env });
  if (adapter.safety.validate && adapter.usage.homeEnv) merged[adapter.usage.homeEnv] = adapter.usage.home(config, { ...process.env, ...merged });
  const required = adapter.launchEnv(order, settings, merged);
  // AGENTCTL_TASK names the task in every agent's shell: the CLI never acts as the owner there (WALL: wall.ts taskShell).
  return { ...merged, AGENTCTL_TASK: order.task, ...required };
}
