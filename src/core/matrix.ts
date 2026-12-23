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
  /** Explicit-only classes dispatch restricted models (k3.1-pro*, gpt-6*-astra): naming the class in a spec IS the explicit request. */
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

/** MATRIXUX02710 (WALL agentctl-713/-714): spec `class:` names that mean another class. */
export const CLASS_ALIASES: Readonly<Record<string, string>> = { architecture: 'escalate', migration: 'escalate', audit: 'escalate' };

/** The class a `class:` value names: itself, or the class its alias stands for. */
export const resolveClassName = (name: string): string => CLASS_ALIASES[name] ?? name;

/**
 * The other classes whose cell for `agent` is the ordered model: exact model/effort first, then the model alone
 * (gpt-6.3-astra is the cell of escalate, gpt-6.2-sol/high of hard). Used to name the class in a rewrite preview.
 */
export function classesWithCell(agent: ProviderId, model: string, effort: Effort, except: string, matrix: MatrixClass[]): string[] {
  const others = matrix.filter((c) => c.name !== except && c.cells[agent]?.model === model);
  const exact = others.filter((c) => c.cells[agent]?.effort === effort);
  return (exact.length ? exact : others).map((c) => c.name);
}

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
  if (agent === 'codex') return /^gpt-6(?:\.\d+)?-astra$/.test(model);
  return false;
}

// ---- MODEL-MATRIX v1.9: the dispatch matrix (owner decision 2026-11-29 07:46: OpenAI recommendations adopted, gpt-6.2 ban revoked)

/** A `model_matrix:` override in the global config: class -> provider -> {model, effort}. */
export type MatrixOverrides = Record<string, Partial<Record<ProviderId, MatrixCell>>>;

/**
 * MODEL-MATRIX v1.9 for Codex (OpenAI recommendations): report gpt-6-luna/low, simple and smoke gpt-6-luna/medium, gate
 * gpt-6.2-sol/low, visual-compare gpt-6.1-terra/medium, feature/bugfix/merge/creative/review gpt-6.2-sol/medium, hard/sim/visual/design
 * gpt-6.2-sol/high, escalate gpt-6.3-astra/high (ASTRA0333; before gpt-6.2-astra). The other providers keep the shipped class table. This overlay drives the spec key
 * `class:` and the enforcement; the default equivalents table (`move`) keeps data/model-matrix.yaml.
 */
export const MATRIX_V19_CODEX: Readonly<Record<string, MatrixCell>> = {
  report: { model: 'gpt-6-luna', effort: 'low' },
  simple: { model: 'gpt-6-luna', effort: 'medium' },
  gate: { model: 'gpt-6.2-sol', effort: 'low' },
  smoke: { model: 'gpt-6-luna', effort: 'medium' },
  'visual-compare': { model: 'gpt-6.1-terra', effort: 'medium' },
  feature: { model: 'gpt-6.2-sol', effort: 'medium' },
  bugfix: { model: 'gpt-6.2-sol', effort: 'medium' },
  merge: { model: 'gpt-6.2-sol', effort: 'medium' },
  creative: { model: 'gpt-6.2-sol', effort: 'medium' },
  review: { model: 'gpt-6.2-sol', effort: 'medium' },
  hard: { model: 'gpt-6.2-sol', effort: 'high' },
  sim: { model: 'gpt-6.2-sol', effort: 'high' },
  visual: { model: 'gpt-6.2-sol', effort: 'high' },
  design: { model: 'gpt-6.2-sol', effort: 'high' },
  escalate: { model: 'gpt-6.3-astra', effort: 'high' },
};
let v19: MatrixOverrides | undefined;
/** Computed on first use: config.ts imports this module while it is itself being loaded. A class v1.9 does not name runs feature. */
export const matrixV19 = (): MatrixOverrides => (v19 ??= Object.fromEntries(classNames().map((name) => [name, { codex: MATRIX_V19_CODEX[name] ?? MATRIX_V19_CODEX.feature! }])) as MatrixOverrides);

/** The shipped matrix with the v1.9 overlay and then the user's `model_matrix:` cells. */
export function dispatchMatrix(overrides: MatrixOverrides = {}, base: MatrixClass[] = modelMatrix()): MatrixClass[] {
  return base.map((cls) => ({ ...cls, cells: { ...cls.cells, ...(matrixV19()[cls.name] ?? {}), ...(overrides[cls.name] ?? {}) } }));
}

/**
 * AGY0284: the Gemini 4 Neon cells of agy, off by default. They replace the Hydrogen cells of these classes only when the owner sets
 * `providers_config.agy.models.neon: true` and doctor saw Neon in `agy models` (agyNeonOverrides in providers/agy.ts).
 */
export const AGY_NEON_CELLS: Readonly<Record<string, { model: string; effort: 'medium' | 'high' }>> = {
  feature: { model: 'gemini-4-neon', effort: 'medium' },
  review: { model: 'gemini-4-neon', effort: 'medium' },
  hard: { model: 'gemini-4-neon', effort: 'high' },
  escalate: { model: 'gemini-4-neon', effort: 'high' },
};

/** Providers whose specs are rewritten to the matrix by default (`providers_config.<p>.enforce_matrix`). */
export const ENFORCE_MATRIX_DEFAULT: Readonly<Record<ProviderId, boolean>> = { claude: false, codex: true, kimi: false, glm: false, agy: true };

/**
 * The class a spec without `class:` gets from its task name (a spec with `review_of` is a review): -REVIEW → review, -FIX-n / -HOTFIX → bugfix, MERGE-TRAIN /
 * INTEGRATION / -MERGE → merge, PERF / -GATE → gate, -REPORT → report, -SMOKE → smoke, -SIM → sim, -DESIGN → design, ARCH / ARCHITECTURE /
 * AUDIT / MIGRATION / MIGRATE / ESCALATE → escalate; else feature.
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
  // MATRIXUX02710: architecture, audits and migrations are escalate work (the class whose codex cell is gpt-6.3-astra).
  if (['ARCH', 'ARCHITECTURE', 'AUDIT', 'MIGRATION', 'MIGRATE', 'ESCALATE'].some(word)) return 'escalate';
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

// ---- EFFORT0277-PIN (owner decision 2026-11-29 07:46): no effort above high on Codex without an explicit pin and its reason

/** Providers whose efforts above high (xhigh, max, ultra) run as high unless the spec says `effort_pin: true` with `effort_pin_reason`. */
export const EFFORT_PIN_PROVIDERS: readonly ProviderId[] = ['codex', 'agy'];
const ABOVE_HIGH: readonly string[] = ['xhigh', 'max'];

/**
 * Cap one resolved effort: on a capped provider an effort above high becomes high (`from` says what was asked), unless pinned.
 * `label` is the effort as written when it is not an Effort itself (`ultra`, parsed as max); a pinned ultra is an error.
 */
export function capEffort(input: { agent: ProviderId; effort: Effort; label?: string | undefined; pin: boolean }): { effort: Effort; from?: string; pinned?: boolean; error?: string } {
  const asked = input.label ?? input.effort;
  if (!EFFORT_PIN_PROVIDERS.includes(input.agent) || (!ABOVE_HIGH.includes(input.effort) && asked !== 'ultra')) return { effort: input.effort };
  if (!input.pin) return { effort: 'high', from: asked };
  if (asked === 'ultra') return { effort: input.effort, error: `effort ultra cannot be pinned for ${input.agent}: pin xhigh (the highest effort ${input.agent} accepts) or drop effort_pin` };
  return { effort: input.effort, pinned: true };
}

/** Preview lines: the class (and where it came from) and the rewrite to the matrix. */
export function matrixPreviewLines(spec: { agent: string; model: string; effort: string; class?: string | undefined; classInferred?: boolean | undefined; nameClass?: string | undefined; matrixRewrite?: { from: string; to: string; banned?: string; classHint?: string } | undefined; matrixPinned?: boolean | undefined; pinReason?: string | undefined; effortCap?: { from: string; to: string } | undefined; effortPin?: string | undefined }): string[] {
  const lines: string[] = [];
  if (spec.class && spec.classInferred) lines.push(`  class:    ${spec.class} (${spec.class === 'review' ? 'review_of' : 'no class: in the spec'})`);
  // CLASSNAME0342: the task name only suggests a class; it never changes the model or effort.
  if (spec.nameClass) lines.push(`  warning:  the task name suggests class ${spec.nameClass}; not applied (the order is judged as class ${spec.class ?? 'feature'}). Set class: ${spec.nameClass} to run its matrix cell`);
  if (spec.matrixRewrite) lines.push(`  rewritten: ${spec.agent} ${spec.matrixRewrite.from} → ${spec.matrixRewrite.to} (${spec.matrixRewrite.banned ? 'banned' : 'matrix'})${spec.matrixRewrite.classHint ? `; ${spec.matrixRewrite.from} is the cell of class ${spec.matrixRewrite.classHint}: use class: ${spec.matrixRewrite.classHint.split(', ')[0]} or model_pin: true` : ''}`);
  if (spec.matrixPinned) lines.push(`  model_pin: ${spec.agent} ${spec.model}/${spec.effort} kept outside the matrix (class ${spec.class})${spec.pinReason ? `: ${spec.pinReason}` : ''}`);
  else if (spec.pinReason) lines.push(`  model_pin: ${spec.agent} ${spec.model}/${spec.effort} pinned: ${spec.pinReason}`);
  if (spec.effortCap) lines.push(`  rewritten: ${spec.agent} effort ${spec.effortCap.from} → ${spec.effortCap.to} (no effort_pin)`);
  if (spec.effortPin) lines.push(`  effort_pin: ${spec.agent} effort ${spec.effort} kept: ${spec.effortPin}`);
  return lines;
}

/**
 * EFFORTSHOW0329: the order as asked next to the order as it runs, on the head line of a preview and in the confirm answer, with why it
 * changed (matrix class cell, banned model, effort cap, Kimi effort mapping). Empty when nothing changed.
 */
export function requestedAppliedNote(spec: { agent: string; model: string; effort: string; requested: { agent: string; model: string; effort: string }; switchedBy?: unknown; modelClass?: string | undefined; matrixRewrite?: { banned?: string } | undefined; effortCap?: unknown }): string {
  const r = spec.requested;
  if (spec.switchedBy) return ` (ordered ${r.agent} ${r.model}/${r.effort})`;
  if (r.model === spec.model && r.effort === spec.effort) return '';
  const why = spec.matrixRewrite?.banned ? 'banned model' : spec.matrixRewrite ? `matrix class ${spec.modelClass ?? '?'}` : spec.effortCap ? 'effort above high needs effort_pin' : spec.agent === 'kimi' ? 'Kimi has no medium effort' : 'provider rules';
  const effort = r.effort !== spec.effort ? `effort ${r.effort} → ${spec.effort}` : '';
  const model = r.model !== spec.model ? `model ${r.model} → ${spec.model}` : '';
  return `  REQUESTED→APPLIED: ${[model, effort].filter(Boolean).join(', ')} (${why})`;
}

/** EFFICIENCY0278: a task prompt above this many bytes gets a preview warning; standing rules belong in the repository's AGENTS.md. */
export const PROMPT_WARN_BYTES = 3072;
/** Preview line for a long task prompt (`new`/`queue`), or nothing. */
export function promptSizeLines(spec: { prompt: string }): string[] {
  const bytes = Buffer.byteLength(spec.prompt, 'utf8');
  return bytes > PROMPT_WARN_BYTES ? [`  warning:  prompt ${(bytes / 1024).toFixed(1)} KB > 3 KB; move standing rules to the repository's AGENTS.md (docs/en/agents-md-efficiency.md)`] : [];
}

// ---- Banned models (owner decision 2026-11-28 20:37 banned the gpt-6.2 line; revoked 2026-11-29 07:46: no default ban)

/** `providers_config.<p>.banned_models` when the config does not set it: globs of model IDs that never run (none since 0.27.7). */
// ASTRA0333 (owner decision 2026-12-14): of the Codex Astra models only gpt-6.3-astra may run; the older ones are banned unless
// providers_config.codex.banned_models (a user value replaces this list) says otherwise.
export const BANNED_MODELS_DEFAULT: Readonly<Record<ProviderId, readonly string[]>> = { claude: [], codex: ['gpt-6-astra', 'gpt-6.1-astra', 'gpt-6.2-astra'], kimi: [], glm: [], agy: [] };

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
