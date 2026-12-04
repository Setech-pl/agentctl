import fs from 'node:fs';
import path from 'node:path';
import type { ProviderAdapter, DoctorLine, EventSupport } from './types.ts';
import type { GlobalConfig } from '../config.ts';
import { agySettings } from './agy-settings.ts';
import { AGY_EFFORTS, agyHome, agyLogConversations, agyModelsFile, agyUsage, parseAgyUsage, agyPlanFile, splitAgyModel } from './agy-usage.ts';
import { deriveTierModels, dispatchMatrix, AGY_NEON_CELLS } from '../matrix.ts';
import type { MatrixOverrides } from '../matrix.ts';
import { modelLabel } from './model-label.ts';
import { interactiveTokens } from './process.ts';
import { splitFlag } from './safety.ts';
import { isObject } from '../util.ts';
import { readTaskSessions, sessionsFile } from '../usage.ts';

/*
 * agy (Google Antigravity CLI, tested 1.5.24): a TUI in a tmux window like kimi. Owner decisions 2026-12-04: windows start with
 * `--mode=accept-edits` (file edits are approved, every shell command asks), never --dangerously-skip-permissions or --mode=auto; the model is
 * Gemini 4 Hydrogen, and the effort is part of the model ID (`--model gemini-4-hydrogen-high`; agy 1.5.24 lists only those IDs in `agy models`).
 * Gemini 4 Neon ships disabled (`providers_config.agy.models.neon: false`). Events are read from the screen; the conversation of a task is bound
 * from agy's own process logs (workspaceDirs + "Created conversation <id>").
 */

export const AGY_TESTED_VERSION = '1.5.24';
/** The model families agentctl knows; the CLI decides which ones the account may use (`agy models`, cached by doctor). */
export const AGY_FAMILIES = ['gemini-4-hydrogen', 'gemini-4-neon'] as const;
export const AGY_MODE = 'accept-edits';

/**
 * The report folder joins agy's workspace (`--add-dir`, verified on 1.5.24): without it accept-edits stops at "Reason: outside workspace / Allow
 * creation of this file?" before every report write. The added folder needs no trust of its own.
 */
export function agyLaunchArgs(agent: string, report: string | undefined): string[] {
  return agent === 'agy' && report ? ['--add-dir', path.dirname(report)] : [];
}

/** The agy model ID for an agentctl model and effort: gemini-4-hydrogen + high -> gemini-4-hydrogen-high. */
export function agyModelId(model: string, effort: string): string { return `${model}-${effort}`; }

export interface AgyModelList { at: number; version: string | null; models: { id: string; name: string }[] }

/** `agy models` (1.5.24): "Fetching available models..." then "<id>\t<display name>" per model. */
export function parseAgyModels(stdout: string): { id: string; name: string }[] {
  return stdout.split('\n').flatMap(line => { const m = /^([a-z0-9][\w.-]*)\t(.+)$/.exec(line.trim()); return m ? [{ id: m[1]!, name: m[2]!.trim() }] : []; });
}

/** The model list doctor read last (`<agentctl home>/usage/agy-models.json`); undefined: doctor has not seen the CLI yet. */
export function readAgyModels(config: Pick<GlobalConfig, 'path'>): AgyModelList | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(agyModelsFile(config), 'utf8'));
    if (!isObject(value) || typeof value.at !== 'number' || !Array.isArray(value.models)) return undefined;
    const models = value.models.filter((m): m is { id: string; name: string } => isObject(m) && typeof m.id === 'string' && typeof m.name === 'string');
    return { at: value.at, version: typeof value.version === 'string' ? value.version : null, models };
  } catch { return undefined; }
}

const listed = (list: AgyModelList, model: string): boolean => list.models.some(m => splitAgyModel(m.id).model === model || m.id === model);

/**
 * Gemini 4 Neon cells take over the matrix only when the owner switched them on (`providers_config.agy.models.neon: true`) and the CLI lists a Neon
 * model (doctor's cached `agy models`). Otherwise the Hydrogen cells stay. Returned as `model_matrix` overrides (the user's own cells still win).
 */
export function agyNeonOverrides(config: Pick<GlobalConfig, 'path' | 'providersConfig'>): Record<string, { agy: { model: string; effort: 'medium' | 'high' } }> {
  if (config.providersConfig?.agy?.models?.neon !== true) return {};
  const list = readAgyModels(config);
  if (!list || !listed(list, 'gemini-4-neon')) return {};
  return Object.fromEntries(Object.entries(AGY_NEON_CELLS).map(([cls, cell]) => [cls, { agy: cell }]));
}

/** `model_matrix` overrides with the Neon cells merged under the user's own cells (spec resolution and doctor use the result). */
export function agyMatrixOverrides(config: Pick<GlobalConfig, 'path' | 'providersConfig' | 'modelMatrix'>): MatrixOverrides {
  const neon = agyNeonOverrides(config);
  const out: MatrixOverrides = { ...config.modelMatrix };
  for (const [cls, cells] of Object.entries(neon)) out[cls] = { ...cells, ...config.modelMatrix?.[cls] };
  return out;
}

/** Why a model cannot run on agy, or undefined. Never a silent fallback: agy's interactive mode would switch to its default model with a warning. */
export function agyModelProblem(config: Pick<GlobalConfig, 'path'> | undefined, model: string, effort: string): string | undefined {
  if (model === 'default') return 'agy needs a model: the effort is part of the agy model ID (gemini-4-hydrogen-<effort>); set model: gemini-4-hydrogen or a class';
  const split = splitAgyModel(model);
  if (split.effort) return `agy model "${model}": write the model without the effort suffix (model: ${split.model}, effort: ${split.effort})`;
  if (!(AGY_EFFORTS as readonly string[]).includes(effort)) return `agy has no effort "${effort}" (use ${AGY_EFFORTS.join(', ')})`;
  const list = config ? readAgyModels(config) : undefined;
  const id = agyModelId(model, effort);
  if (list?.models.length) {
    if (!list.models.some(m => m.id === id)) return `agy model ${id} is not available in this agy CLI (agy models, read by doctor ${new Date(list.at).toISOString().slice(0, 16)}: ${list.models.map(m => m.id).join(', ')}); no fallback to another model or provider. Run agentctl doctor after the account gets it`;
    return undefined;
  }
  if (model === 'gemini-4-hydrogen') return undefined;
  if (!(AGY_FAMILIES as readonly string[]).includes(model)) return `unknown agy model "${model}" (known: ${AGY_FAMILIES.join(', ')})`;
  return `agy model ${id} is not confirmed: run agentctl doctor so it reads agy models (gemini-4-neon is not available in agy 1.5.24 on a Google AI Pro login)`;
}

/** The conversations of a task window go to sessions.json (resume reads the newest); bound from agy's process logs, never guessed. */
export const agyEvents: EventSupport = {
  emits: { turnEnd: false, needsInput: false, limit: false, overload: false, promptSubmit: false },
  kinds: [], payloadFrom: 'wire',
  plan: () => ({ args: [], files: [], note: 'events: agy screen only; conversations bound from agy process logs (~/.gemini/antigravity-cli/log)' }),
  parse: () => undefined,
  session: () => undefined,
  async poll(ctx, record) {
    if (ctx.runner.dryRun || record.agent !== 'agy') return;
    const started = Date.parse(record.attemptStarted ?? record.started);
    const found = agyLogConversations(agyHome(ctx.config, { ...process.env, ...record.env }), record.repos.map(r => r.worktree), Number.isFinite(started) ? started - 60_000 : 0);
    if (!found.length) return;
    const sessions = readTaskSessions(ctx.config, record.window);
    const known = sessions.agy ?? [];
    const fresh = found.filter(f => !known.some(k => k.id === f.id));
    if (!fresh.length) return;
    sessions.agy = [...known, ...fresh.map(f => ({ id: f.id }))];
    await ctx.runner.writeFile(sessionsFile(ctx.config, record.window), JSON.stringify(sessions));
  },
};

export const agy: ProviderAdapter = {
  id: 'agy', displayName: 'Antigravity', boardLabel: 'ag', letter: 'A', command: 'agy',
  processCommands: { args: /(?:^|[\s/])agy(?:\s|$)/, pane: /^(?:\S*\/)?agy(?:\s|$)/ },
  installHint: 'Install the Google Antigravity CLI (agy) from antigravity.google, then run agy once in a terminal to sign in and accept the folder trust.',
  capabilities: { remoteControl: false, statusLineTap: false, mcpInstall: false, busyPrompt: true },
  defaultSettings: agySettings,
  async detect(runner, config) {
    const version = await runner.exec('agy', ['--version'], { readOnly: true });
    const found = version.code === 0;
    const semver = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0] ?? null;
    const features: Record<string, boolean> = {};
    if (found) {
      // Neither command starts a model turn: the model list and the account quota (it also tells whether agy is signed in).
      const models = await runner.exec('agy', ['models'], { readOnly: true });
      const list = parseAgyModels(models.stdout);
      features.modelsListed = models.code === 0 && list.length > 0;
      for (const family of AGY_FAMILIES) features[family] = list.some(m => splitAgyModel(m.id).model === family);
      const usage = await runner.exec('agy', ['usage', '--json'], { readOnly: true });
      features.loggedIn = usage.code === 0 && /"status"\s*:\s*"SUCCESS"/.test(usage.stdout);
      features.usage = Boolean(parseAgyUsage(usage.stdout, Date.now()));
      if (config && !runner.dryRun) {
        try {
          fs.mkdirSync(path.dirname(agyModelsFile(config)), { recursive: true });
          if (features.modelsListed) fs.writeFileSync(agyModelsFile(config), JSON.stringify({ at: Date.now(), version: semver, models: list } satisfies AgyModelList));
          const snapshot = parseAgyUsage(usage.stdout, Date.now());
          if (snapshot) fs.writeFileSync(agyPlanFile(config), JSON.stringify(snapshot));
        } catch { /* doctor still reports what it read */ }
      }
    }
    return { found, version: semver, raw: version.stdout.trim().split('\n')[0] ?? '', features };
  },
  doctor(d, _env, config) {
    const lines: DoctorLine[] = [];
    if (!d.found) return [{ name: 'agy', level: 'warn', text: `not found (only needed for agent: agy). ${this.installHint}` }];
    lines.push({ name: 'agy', level: 'ok', text: `agy ${d.raw}` });
    if (d.version && d.version.localeCompare(AGY_TESTED_VERSION, undefined, { numeric: true }) > 0) lines.push({ name: 'agy version', level: 'warn', text: `${d.version} is newer than the tested ${AGY_TESTED_VERSION}; screen patterns may differ` });
    lines.push(d.features.loggedIn
      ? { name: 'agy login', level: 'ok', text: 'signed in (agy usage --json answered)' }
      : { name: 'agy login', level: 'warn', text: 'not signed in or the quota service did not answer: run agy once in a terminal and sign in (agentctl never reads OAuth tokens)' });
    const list = config ? readAgyModels(config) : undefined;
    const ids = list?.models.map(m => m.id) ?? [];
    if (!d.features.modelsListed) lines.push({ name: 'agy models', level: 'warn', text: 'agy models listed nothing; agy tasks are refused until doctor reads the list' });
    else lines.push({ name: 'agy models', level: 'ok', text: `the CLI lists ${ids.join(', ')}` });
    if (config) {
      const cells = [...new Set(dispatchMatrix(agyMatrixOverrides(config)).flatMap(cls => cls.cells.agy ? [agyModelId(cls.cells.agy.model, cls.cells.agy.effort)] : []))];
      const missing = cells.filter(id => ids.length && !ids.includes(id));
      lines.push(missing.length
        ? { name: 'agy matrix', level: 'warn', text: `matrix cells the CLI does not list: ${missing.join(', ')} (those classes are refused on agy, never moved)` }
        : { name: 'agy matrix', level: 'ok', text: `matrix cells ${cells.join(', ')} are listed by the CLI` });
      const neon = config.providersConfig?.agy?.models?.neon === true;
      lines.push(neon
        ? d.features['gemini-4-neon']
          ? { name: 'agy neon', level: 'ok', text: 'providers_config.agy.models.neon: true and the CLI lists Gemini 4 Neon: feature/review use gemini-4-neon/medium, hard/escalate gemini-4-neon/high' }
          : { name: 'agy neon', level: 'warn', text: 'providers_config.agy.models.neon: true, but the CLI does not list Gemini 4 Neon: the Hydrogen cells stay' }
        : { name: 'agy neon', level: 'ok', text: `Gemini 4 Neon cells are off (providers_config.agy.models.neon: false)${d.features['gemini-4-neon'] ? '; the CLI lists Neon, set it true to use it' : ''}` });
      const tiers = deriveTierModels('agy', dispatchMatrix(agyMatrixOverrides(config)));
      lines.push({ name: 'agy equivalents', level: 'ok', text: `light: ${tiers.light.join(', ')}; medium: ${tiers.medium.join(', ')}; strong: ${tiers.strong.join(', ')}` });
    }
    lines.push({ name: 'agy usage', level: 'ok', text: d.features.usage ? 'plan from agy usage --json (weekly window; no web scraping, no tokens)' : 'plan n/d: agy usage --json gave no quota buckets' });
    lines.push({ name: 'agy update', level: 'ok', text: 'task windows run with AGY_CLI_DISABLE_AUTO_UPDATE=1 and agentctl refuses `agy update`; update agy yourself in a terminal' });
    lines.push({ name: 'agy telemetry', level: 'ok', text: '"Enable Telemetry" is an account setting in agy /config; agentctl does not change it' });
    return lines;
  },
  argv(order, settings, extra) {
    return [order.command ?? 'agy', `--mode=${AGY_MODE}`, ...(order.model === 'default' ? [] : ['--model', agyModelId(order.model, order.effort)]), ...settings.flags, ...extra];
  },
  launchEnv(order) { return { AGY_CLI_DISABLE_AUTO_UPDATE: '1', AGENTCTL_TASK: order.task }; },
  // `--conversation=<id>` is what agy prints on exit ("Resume with -c (or command below)"); -c alone continues the newest conversation.
  resumeArgv(order, settings, extra, sessionId) {
    return [order.command ?? 'agy', ...(sessionId ? [`--conversation=${sessionId}`] : ['--continue']), `--mode=${AGY_MODE}`, ...(order.model === 'default' ? [] : ['--model', agyModelId(order.model, order.effort)]), ...settings.flags, ...extra];
  },
  resumeLabel: id => id ? `--conversation=${id}` : '--continue (agy)',
  effort: { accepted: [...AGY_EFFORTS], mode: 'model', args: () => [] },
  screen: { echoMarker: '>' },
  events: agyEvents,
  usage: agyUsage,
  models: { get equivalents() { return deriveTierModels('agy'); }, label: modelLabel },
  safety: {
    forbiddenFlags: ['--dangerously-skip-permissions', '-p', '--print', '--prompt', '--remote-agent', 'update'],
    check(args) {
      const [arg, next] = args;
      if (!arg) return undefined;
      const [flag, inline] = splitFlag(arg), value = inline ?? next;
      if (flag === '--mode' && value !== undefined && value !== AGY_MODE && value !== 'plan') return `${flag} ${value}`;
      if (flag === '--settings') return `${flag} (agentctl never overrides agy settings)`;
      return undefined;
    },
    // The model check needs the doctor's cached `agy models`, so validateLaunch (safety.ts) runs agyModelProblem with the config.
  },
  isExternalSession(tokens) {
    return path.basename(tokens[0] ?? '') === 'agy' && interactiveTokens(tokens) && !tokens.slice(1).some(t => /^(-p|--print|--prompt|--version|--help|models|usage|changelog|conversations|acp|mcp|plugins?|remote-control|agents?)(=|$)/.test(t));
  },
};
