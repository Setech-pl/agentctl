import { EFFORTS } from './config.ts';
import type { Effort } from './config.ts';
import type { ModelClass, ProviderId } from './providers/types.ts';
import { PROVIDER_IDS } from './providers/types.ts';
import { GENERATED_MODEL_MATRIX } from './model-matrix.ts';
import { AgentctlError, isObject } from './util.ts';

/*
 * The model matrix (task class -> per-provider model/effort) is data/model-matrix.yaml; the shipped constant is
 * the generated src/core/model-matrix.ts (npm run gen:matrix). Everything here derives from it, so the spec key
 * `class:` and the default equivalents table can never disagree. tests/model-matrix.test.ts guards the sync.
 */

export interface MatrixCell {
  model: string;
  effort: Effort;
}

export interface MatrixClass {
  name: string;
  /** Explicit-only classes dispatch restricted models (k3.1-pro*, gpt-6-astra): naming the class in a spec IS the explicit request. */
  explicit: boolean;
  /** A provider absent from `cells` has no model for the class (`none` in the YAML). */
  cells: Partial<Record<ProviderId, MatrixCell>>;
}

/** Validate the parsed YAML (or the generated constant): providers, "model/effort" cells, `none`, `explicit`. */
export function parseModelMatrix(data: unknown, where = 'model matrix'): MatrixClass[] {
  const problem = (text: string): never => {
    throw new AgentctlError(`${where}: ${text}`);
  };
  if (!isObject(data) || !isObject(data.classes)) problem('expected {version: 1, classes: {<name>: {claude|codex|kimi: "model/effort"|none, explicit?: true}}}');
  const rawClasses = (data as Record<string, unknown>).classes as Record<string, unknown>;
  const classes: MatrixClass[] = [];
  for (const [name, entry] of Object.entries(rawClasses)) {
    const at = `${where} class "${name}"`;
    if (!/^[a-z][a-z0-9-]*$/.test(name)) problem(`${at}: class names are lowercase letters, digits and "-"`);
    if (!isObject(entry)) problem(`${at} must be a mapping of provider -> "model/effort"`);
    const raw = entry as Record<string, unknown>;
    const explicit = raw.explicit === undefined ? false : raw.explicit === true ? true : problem(`${at}.explicit must be true when present`);
    const cells: MatrixClass['cells'] = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key === 'explicit') continue;
      if (!(PROVIDER_IDS as readonly string[]).includes(key)) problem(`${at}: unknown provider "${key}" (allowed: ${PROVIDER_IDS.join(', ')})`);
      if (value === 'none') continue;
      if (typeof value !== 'string' || !value.includes('/')) {
        problem(`${at}.${key} must look like "model/effort" (or none)`);
        continue;
      }
      const cut = value.lastIndexOf('/');
      const model = value.slice(0, cut).trim();
      const effort = value.slice(cut + 1).trim();
      if (!model) problem(`${at}.${key}: the model is empty in ${JSON.stringify(value)}`);
      if (!(EFFORTS as readonly string[]).includes(effort)) problem(`${at}.${key}: effort must be one of ${EFFORTS.join(', ')} (got ${JSON.stringify(effort)})`);
      cells[key as ProviderId] = { model, effort: effort as Effort };
    }
    if (Object.keys(cells).length === 0) problem(`${at} needs at least one provider cell`);
    classes.push({ name, explicit, cells });
  }
  if (classes.length === 0) problem('no classes');
  return classes;
}

let cached: MatrixClass[] | undefined;

/** The shipped matrix: the generated constant, validated once. */
export function modelMatrix(): MatrixClass[] {
  return (cached ??= parseModelMatrix(GENERATED_MODEL_MATRIX, 'src/core/model-matrix.ts'));
}

export const classNames = (matrix: MatrixClass[] = modelMatrix()): string[] => matrix.map((c) => c.name);

export const matrixClass = (name: string, matrix: MatrixClass[] = modelMatrix()): MatrixClass | undefined => matrix.find((c) => c.name === name);

/**
 * The descriptive tier of a class (doctor/capacity lists; not a quality guarantee): the codex cell decides —
 * gpt-6-luna is light, a high effort is strong, everything else is medium.
 */
export const tierOf = (cls: MatrixClass): ModelClass => (cls.cells.codex?.model === 'gpt-6-luna' ? 'light' : cls.cells.codex?.effort === 'high' ? 'strong' : 'medium');

/** One built-in equivalents row, as written: provider -> "model/effort", plus the descriptive tier. */
export type EquivalentRow = Partial<Record<ProviderId, string>> & { class: ModelClass };

/**
 * The default equivalents table derived from the matrix: one row per class (first occurrence of each distinct
 * combination wins), skipping explicit-only classes so translation can never land on a restricted model.
 */
export function deriveEquivalentRows(matrix: MatrixClass[] = modelMatrix()): EquivalentRow[] {
  const rows: EquivalentRow[] = [];
  const seen = new Set<string>();
  for (const cls of matrix) {
    if (cls.explicit) continue;
    const row: EquivalentRow = { class: tierOf(cls) };
    for (const id of PROVIDER_IDS) {
      const cell = cls.cells[id];
      if (cell) row[id] = `${cell.model}/${cell.effort}`;
    }
    if (PROVIDER_IDS.filter((id) => row[id] !== undefined).length < 2) continue;
    const key = PROVIDER_IDS.map((id) => row[id] ?? '').join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }
  return rows;
}

/** The provider's model/effort list per descriptive tier (doctor, capacity), derived from the same matrix. */
export function deriveTierModels(provider: ProviderId, matrix: MatrixClass[] = modelMatrix()): Record<ModelClass, string[]> {
  const tiers: Record<ModelClass, string[]> = { light: [], medium: [], strong: [] };
  for (const cls of matrix) {
    if (cls.explicit) continue;
    const cell = cls.cells[provider];
    if (!cell) continue;
    const written = `${cell.model}/${cell.effort}`;
    const tier = tiers[tierOf(cls)];
    if (!tier.includes(written)) tier.push(written);
  }
  return tiers;
}

/** The Kimi model IDs the matrix itself uses: always "known", even when the user's Kimi catalog cannot be read. */
export function matrixKimiModels(matrix: MatrixClass[] = modelMatrix()): string[] {
  return [...new Set(matrix.flatMap((cls) => (cls.cells.kimi ? [cls.cells.kimi.model] : [])))];
}

/**
 * Restricted models: they run only when the spec orders them with an explicit `model:`, or when they come from a
 * class the matrix marks explicit-only (visual, escalate) — never from configured defaults or a translation.
 */
export function explicitOnlyModel(agent: ProviderId, model: string): boolean {
  if (agent === 'kimi') return model.replace(/^kimi-code\//, '').startsWith('k3.1-pro');
  if (agent === 'codex') return model === 'gpt-6-astra';
  return false;
}

// ---- MODEL-MATRIX v1.8: the dispatch matrix (owner decisions 2026-11-28: v1.7 moved forward from 0.29 item 6; v1.8 bans gpt-6.2)

/** A `model_matrix:` override in the global config: class -> provider -> {model, effort}. */
export type MatrixOverrides = Record<string, Partial<Record<ProviderId, MatrixCell>>>;

/**
 * MODEL-MATRIX v1.8 for Codex: every class runs gpt-6.1-sol/medium, except hard and sim (gpt-6.1-sol/high) and escalate
 * (gpt-6-astra/high); merge runs gpt-6.1-sol/medium. No class uses the gpt-6.2 line (banned, see `banned_models`). The other
 * providers keep the shipped class table. This overlay drives the spec key `class:` and the enforcement; the default equivalents
 * table (`move`) keeps data/model-matrix.yaml, so a Codex gpt-6.1-sol/medium task still translates to Claude Sonnet.
 */
let v18: MatrixOverrides | undefined;
/** Computed on first use: config.ts imports this module while it is itself being loaded. */
export const matrixV18 = (): MatrixOverrides => (v18 ??= Object.fromEntries(classNames().map((name) => [name, {
  codex: name === 'hard' || name === 'sim' ? { model: 'gpt-6.1-sol', effort: 'high' }
    : name === 'escalate' ? { model: 'gpt-6-astra', effort: 'high' }
      : { model: 'gpt-6.1-sol', effort: 'medium' },
}])) as MatrixOverrides);

/** The shipped matrix with the v1.8 overlay and then the user's `model_matrix:` cells. */
export function dispatchMatrix(overrides: MatrixOverrides = {}, base: MatrixClass[] = modelMatrix()): MatrixClass[] {
  return base.map((cls) => ({ ...cls, cells: { ...cls.cells, ...(matrixV18()[cls.name] ?? {}), ...(overrides[cls.name] ?? {}) } }));
}

/** Providers whose specs are rewritten to the matrix by default (`providers_config.<p>.enforce_matrix`). */
export const ENFORCE_MATRIX_DEFAULT: Readonly<Record<ProviderId, boolean>> = { claude: false, codex: true, kimi: false, glm: false };

/**
 * The class a spec without `class:` gets from its task name (a spec with `review_of` is a review): -REVIEW → review, -FIX-n / -HOTFIX → bugfix, MERGE-TRAIN /
 * INTEGRATION / -MERGE → merge, PERF / -GATE → gate, -REPORT → report, -SMOKE → smoke, -SIM → sim, -DESIGN → design; else feature.
 */
export function inferClass(task: string): string {
  const t = task.toUpperCase();
  const word = (w: string) => new RegExp(`(?:^|[-_])${w}(?:$|[-_\\d])`).test(t);
  if (word('REVIEW') || word('REV')) return 'review';
  if (word('FIX') || word('HOTFIX') || word('BUGFIX')) return 'bugfix';
  if (/MERGE-TRAIN|INTEGRATION/.test(t) || word('MERGE')) return 'merge';
  if (/PERF/.test(t) || word('GATE')) return 'gate';
  if (word('REPORT')) return 'report';
  if (word('SMOKE')) return 'smoke';
  if (word('SIM')) return 'sim';
  if (word('DESIGN')) return 'design';
  return 'feature';
}

export interface MatrixDecision {
  /** The class the decision used, and whether it came from the task name. */
  class: string;
  inferred: boolean;
  model: string;
  effort: Effort;
  /** Set when the order was outside the matrix and was rewritten: "gpt-6.1-sol/high". */
  rewrittenFrom?: string;
  /** The order stayed outside the matrix because the spec says `model_pin: true`. */
  pinned?: boolean;
}

/**
 * Enforce the matrix on one resolved order: when the provider enforces it and the spec does not pin its model, a model/effort
 * that differs from the class cell becomes the cell. A class without a cell for the provider leaves the order as it is.
 */
export function enforceOrder(input: { agent: ProviderId; model: string; effort: Effort; class: string; inferred: boolean; enforce: boolean; pin: boolean; matrix: MatrixClass[] }): MatrixDecision {
  const cell = matrixClass(input.class, input.matrix)?.cells[input.agent];
  const base: MatrixDecision = { class: input.class, inferred: input.inferred, model: input.model, effort: input.effort };
  if (!input.enforce || !cell || (cell.model === input.model && cell.effort === input.effort)) return base;
  if (input.pin) return { ...base, pinned: true };
  return { ...base, model: cell.model, effort: cell.effort, rewrittenFrom: `${input.model}/${input.effort}` };
}

/** Preview lines: the class (and where it came from) and the rewrite to the matrix. */
export function matrixPreviewLines(spec: { agent: string; model: string; effort: string; class?: string | undefined; classInferred?: boolean | undefined; matrixRewrite?: { from: string; to: string; banned?: string } | undefined; matrixPinned?: boolean | undefined }): string[] {
  const lines: string[] = [];
  if (spec.class && spec.classInferred) lines.push(`  class:    ${spec.class} (inferred from the task name)`);
  if (spec.matrixRewrite) lines.push(`  rewritten: ${spec.agent} ${spec.matrixRewrite.from} → ${spec.matrixRewrite.to} (${spec.matrixRewrite.banned ? 'banned' : 'matrix'})`);
  if (spec.matrixPinned) lines.push(`  model_pin: ${spec.agent} ${spec.model}/${spec.effort} kept outside the matrix (class ${spec.class})`);
  return lines;
}

// ---- Banned models (owner decision 2026-11-28 20:37: the gpt-6.2 line is banned until revoked)

/** `providers_config.<p>.banned_models` when the config does not set it: globs of model IDs that never run. */
export const BANNED_MODELS_DEFAULT: Readonly<Record<ProviderId, readonly string[]>> = { claude: [], codex: ['gpt-6.2-*'], kimi: [], glm: [] };

/** A model-ID glob: `*` any run of characters, `?` one character, everything else literal; whole ID, case-insensitive. */
export const globRegExp = (glob: string): RegExp => new RegExp(`^${glob.split('').map((c) => c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\/-]/g, '\\$&')).join('')}$`, 'i');

/** The provider's banned globs: the config list (an empty list unbans everything) or the default. */
export function bannedModelsOf(config: { providersConfig?: Partial<Record<ProviderId, { bannedModels?: string[] }>> | undefined }, agent: ProviderId): readonly string[] {
  return config.providersConfig?.[agent]?.bannedModels ?? BANNED_MODELS_DEFAULT[agent];
}

/** The glob that bans `model`, if any. */
export const bannedBy = (model: string, globs: readonly string[]): string | undefined => globs.find((g) => globRegExp(g).test(model));

export type BanReplacement = { model: string; effort: Effort; glob: string } | { glob: string; error: string };

/**
 * A banned model is always replaced (enforce_matrix and model_pin do not matter) by the matrix cell of the class, or of feature when
 * the class has no cell for the provider. undefined: the model is not banned. A cell that is banned too is an error, never a launch.
 */
export function replaceBanned(input: { agent: ProviderId; model: string; class?: string | undefined; matrix: MatrixClass[]; banned: readonly string[] }): BanReplacement | undefined {
  const glob = bannedBy(input.model, input.banned);
  if (!glob) return undefined;
  const cells = [input.class, 'feature'].flatMap((name) => { const cell = name ? matrixClass(name, input.matrix)?.cells[input.agent] : undefined; return cell ? [{ name: name!, cell }] : []; });
  const usable = cells.find((c) => !bannedBy(c.cell.model, input.banned));
  if (usable) return { model: usable.cell.model, effort: usable.cell.effort, glob };
  const tried = cells.map((c) => `${c.name} ${c.cell.model}`).join(', ') || 'no matrix cell';
  return { glob, error: `${input.agent} ${input.model} is banned (providers_config.${input.agent}.banned_models: ${glob}) and the matrix has no allowed model to run instead (${tried}); set model_matrix.${input.class ?? 'feature'}.${input.agent} to an allowed model` };
}

/** `replaceBanned` against the configured dispatch matrix and ban list: resume, move and the launch guard use it. */
export function banReplacement(config: { modelMatrix?: MatrixOverrides | undefined; providersConfig?: Partial<Record<ProviderId, { bannedModels?: string[] }>> | undefined }, agent: ProviderId, model: string, cls?: string): BanReplacement | undefined {
  return replaceBanned({ agent, model, class: cls, matrix: dispatchMatrix(config.modelMatrix), banned: bannedModelsOf(config, agent) });
}
