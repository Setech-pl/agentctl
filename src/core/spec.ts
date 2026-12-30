import { parsePerfSpec } from './perf-spec.ts';
import type { PerfSpec } from './perf-spec.ts';
import { chatOwner, taskOwner } from './chat-quotas.ts';
import { mapEffort } from './equivalents.ts';
import { validateLink, missingLinkTargets, fillTaskLinkTargets, staleProjectLinkWarnings, projectDefaultLinkPolicy } from './links.ts';
import { validateLaunch, ANTHROPIC_SECRET_ENV } from './safety.ts';
import { provider, isActive, activeProviders } from './providers/registry.ts';
import { agyMatrixOverrides, agyNeonOverrides } from './providers/agy.ts';
import { PROVIDER_IDS } from './providers/types.ts';
import { pollWarning } from './poll-hint.ts';
import { classNames, matrixClass, explicitOnlyModel, dispatchMatrix, enforceOrder, inferClass, ENFORCE_MATRIX_DEFAULT, bannedModelsOf, replaceBanned, capEffort, CLASS_ALIASES, resolveClassName, classesWithCell } from './matrix.ts';
import { normalizeDependencyVerdict, VERDICTS } from './outputs.ts';
import { resolveSpecWall } from './wall-config.ts';
import type { OutputVerdict } from './outputs.ts';
import path from 'node:path';
import { parseRefYaml } from './ref-yaml.ts';
import {
  AGENT_NAMES,
  EFFORTS,
  checkKeys,
  loadProjectConfig,
  parseEnumValue,
  parseEnv,
  parseLinks,
  parseReview,
} from './config.ts';
import { parseReportPaths } from './config.ts';
import { inferredWorktreeMount, insidePath } from './worktree-volume.ts';
import type { AgentName, Effort, GlobalConfig, Layer, Link, ReviewSettings } from './config.ts';
import type { Order } from './equivalents.ts';
import { AgentctlError, Problems, TASK_ID, cohortNameProblem, errorMessage, fillPlaceholders, isObject, resolvePath, windowName } from './util.ts';

/** A spec as written in the file: untouched YAML header plus the prompt below it. */
export interface RawSpec {
  /** 1-based position in the file. */
  index: number;
  header: Record<string, unknown>;
  prompt: string;
}

export interface ResolvedRepo {
  name?: string;
  localPath?: string;
  setupExplicit?: boolean;
  path: string;
  worktree: string;
  worktreeMount?: string;
  nodeModules?: 'clone';
  remoteCloseCleanup?: boolean;
  base?: string;
  baseTask?: string;
  fetchedBase?: string;
  branch?: string;
  /** Shell commands for this repository's worktree: the spec's `repos[].setup`, else the repository's own .agentctl.yaml (the first repository also takes the spec/global `setup`). */
  setup?: string[];
}

export interface AutoReviewSource {
  author: string;
  hash: string;
  /** The author's commit per repository that the review is pinned to (its own checkout is detached there). */
  heads: Record<string, string>;
  /** The start of the reviewed delta per repository, and the delta text in the prompt (to re-pin when the author commits again). */
  bases?: Record<string, string>;
  delta?: string;
}

export interface ResolvedSpec {
  owner?: string;
  keepCache?: boolean;
  readOnly?: boolean;
  integration?: boolean;
  /** Internal queue provenance, never accepted from spec YAML. */
  autoReview?: AutoReviewSource;
  index: number;
  task: string;
  window: string;
  agent: AgentName;
  model: string;
  effort: Effort;
  repos: ResolvedRepo[];
  links: Link[];
  /** Remote project defaults can be explicitly disabled with links: []. */
  inheritProjectLinks?: boolean;
  /** Preview diagnostics for inherited project links; not persisted as task links. */
  linkWarnings?: string[];
  /** Shell commands for the first worktree: after `git worktree add`, before the links. */
  setup: string[];
  setupFromTask?: string;
  env: Record<string, string>;
  reviewOf?: string;
  /** Every reviewed task (review_of may be a list); reviewOf is the first of them. */
  reviewOfAll?: string[];
  review?: ReviewSettings;
  reviewMode?: 'readonly-on-author';
  mergeBaseCheck?: 'warn' | 'block' | 'candidate';
  reviewFreshness?: string;
  report: string;
  /** Other places the report may be (paths and globs, placeholders filled; a relative one is relative to the worktree). */
  reportAlt?: string[];
  prompt: string;
  /** `pin: true`: never switch this task to the other provider. */
  pin: boolean;
  /** `remote_control: true` (Claude only): the agent starts with `--remote-control <TASK>`, so the task can be answered from the Claude app. Absent: off. */
  remoteControl?: boolean;
  /** Queue order: `high` starts before every `normal` task (FIFO inside each class). Only the queue looks at it. */
  weight?: 'normal' | 'heavy';
  priority: 'high' | 'normal';
  /** Tasks that must have a report before this one starts (queue). `new` refuses to start a task whose `after` is not met. */
  after: string[];
  afterVerdicts?: Record<string, OutputVerdict[]>;
  /** Globs of the files the task will change: `queue` and `new` warn when an active task already changes matching files. */
  touches: string[];
  /** The cohort the task belongs to, as written. Absent: no cohort (there is no default one). */
  cohort?: string;
  /** `wall:`: the WALL channels whose open messages the start prompt carries (read-only data); resolved from names, patterns and chat:<name>. */
  wall?: string[];
  /** Run on a configured host through SSH; report is the local mirror path. */
  host?: string;
  placement?: 'auto';
  placementReason?: string;
  perf?: PerfSpec;
  reuseWorktree?: string;
  remoteReport?: string;
  remoteDir?: string;
  remoteCwd?: string;
  /** REMOTESTART0279: worktrees (and branches) this start created on the host: removed again when the start fails before TASK.md. */
  remoteCreated?: { path: string; worktree: string; branch?: string }[];
  /** The order as written in the spec; agent/model/effort above are the effective values. */
  requested: Order;
  /** Why the effective order differs from the requested one. */
  switchedBy?: 'flag' | 'limit';
  /** The task class (data/model-matrix.yaml) the model/effort came from. */
  class?: string;
  /** The class the model matrix judged the order by: `class:`, without it `review` for a spec with `review_of`, else `feature`. */
  modelClass?: string;
  /** `modelClass` did not come from `class:` (review_of or the default feature; shown in the preview of an enforcing provider). */
  classInferred?: boolean;
  /** CLASSNAME0342: the class the task name suggests, when it is not the class that runs: a preview warning only, never the model or effort. */
  nameClass?: string;
  /** The order was outside the matrix of an enforcing provider, or named a banned model, and was rewritten: "model/effort" before and after; `banned`: the glob that banned it. */
  matrixRewrite?: { from: string; to: string; banned?: string; classHint?: string };
  /** `model_pin: true` kept an order that is outside the matrix. */
  matrixPinned?: boolean;
  /** MODELPIN0279: `pin_reason:` of a `model_pin: true` spec (a banned model is replaced all the same). */
  pinReason?: string;
  /** EFFORT0277-PIN: an effort above high without `effort_pin` ran as high ("xhigh" → "high"). */
  effortCap?: { from: string; to: string };
  /** EFFORT0277-PIN: `effort_pin: true` kept an effort above high; the one-line reason. */
  effortPin?: string;
  peakOk?: boolean;
  /** Non-fatal diagnostics shown in the preview (a class overridden by an explicit model/effort, a same-provider reviewer, …). */
  warnings?: string[];
}

export const PRIORITIES = ['high', 'normal'] as const;

const FENCE = '---';
const isFence = (line: string | undefined): boolean => line !== undefined && line.trimEnd() === FENCE;

/**
 * Split a spec file into (header, prompt) pairs.
 *
 * A file is `---`, YAML, `---`, prompt text, and then optionally more `---` YAML `---` prompt
 * groups. A `---` inside a prompt (a markdown rule) stays in the prompt: a later fenced block is
 * only a header when it parses as a mapping containing `task` or `agent`.
 */
export function splitSpecs(text: string, source = 'spec'): RawSpec[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const specs: RawSpec[] = [];
  let current: { header: Record<string, unknown>; prompt: string[] } | undefined;

  const finish = (): void => {
    if (!current) return;
    specs.push({ index: specs.length + 1, header: current.header, prompt: current.prompt.join('\n').trim() });
  };

  const tryHeader = (at: number, mandatory: boolean): { header: Record<string, unknown>; next: number } | undefined => {
    let close = -1;
    for (let j = at + 1; j < lines.length; j++) {
      if (isFence(lines[j])) {
        close = j;
        break;
      }
    }
    if (close < 0) {
      if (mandatory) throw new AgentctlError(`${source}: the YAML header opened at line ${at + 1} is never closed`, 'Close it with a second "---" line.');
      return undefined;
    }
    let data: unknown;
    try {
      data = parseRefYaml(lines.slice(at + 1, close).join('\n'));
    } catch (e) {
      if (mandatory) throw new AgentctlError(`${source}: invalid YAML in the header at line ${at + 1}: ${errorMessage(e)}`, 'Fix the YAML syntax.');
      return undefined;
    }
    if (mandatory && !isObject(data)) {
      throw new AgentctlError(`${source}: the header at line ${at + 1} must be a YAML mapping (task: ..., agent: ...)`);
    }
    if (!isObject(data)) return undefined;
    if (!mandatory && !('task' in data) && !('agent' in data)) return undefined;
    return { header: data, next: close + 1 };
  };

  let i = 0;
  while (i < lines.length && (lines[i] as string).trim() === '') i++;
  if (i >= lines.length) throw new AgentctlError(`${source} is empty`, 'A spec starts with a YAML header between "---" lines, followed by the prompt. Run "agentctl spec example".');
  if (!isFence(lines[i])) {
    throw new AgentctlError(`${source} must start with a YAML header between "---" lines`, 'Run "agentctl spec example" to see the format.');
  }

  while (i < lines.length) {
    if (isFence(lines[i])) {
      const found = tryHeader(i, current === undefined);
      if (found) {
        finish();
        current = { header: found.header, prompt: [] };
        i = found.next;
        continue;
      }
    }
    current?.prompt.push(lines[i] as string);
    i++;
  }
  finish();
  return specs;
}

export interface ResolveContext {
  placedHost?: string;
  hostProvider?: AgentName;
  owner?: string;
  config: GlobalConfig;
  /** Project layer lookup; defaults to reading `<repo>/.agentctl.yaml`. */
  loadProject?: (repoPath: string) => Layer | undefined;
  now?: number;
}

/** Keys of a spec header, and of one entry of its `repos`; docs/configuration.md describes each one. */
/** Task IDs whose window name is one agentctl uses for itself (`watch`, `board`, `manager`). */
export const RESERVED_TASK_IDS = ['WATCH', 'BOARD', 'MANAGER'];

export const SPEC_KEYS = ['task', 'agent', 'class', 'model', 'effort', 'repos', 'links', 'setup', 'env', 'review_of', 'review', 'merge_base_check', 'report', 'pin', 'remote_control', 'weight', 'priority', 'after', 'after_verdict', 'touches', 'cohort', 'owner', 'wall', 'read_only', 'host', 'integration', 'keep_cache', 'peak_ok', 'base_task', 'reuse_worktree', 'artifacts', 'results', 'start_after', 'at', 'on_pass', 'perf', 'model_pin', 'pin_reason', 'effort_pin', 'effort_pin_reason'];
export const REPO_KEYS = ['path', 'worktree', 'base', 'base_task', 'branch', 'setup'];

function label(raw: RawSpec): string {
  const task = raw.header.task;
  return typeof task === 'string' && task ? `Spec #${raw.index} (${task})` : `Spec #${raw.index}`;
}

function checkTask(raw: RawSpec, p: Problems): string | undefined {
  const task = raw.header.task;
  if (task === undefined || task === null || task === '') {
    p.add('missing "task" (the task ID, e.g. task: NC-12)');
    return undefined;
  }
  if (typeof task !== 'string' || !TASK_ID.test(task)) {
    p.add(
      `invalid task ID ${JSON.stringify(task)}: use UPPERCASE letters, digits, "-" or "_", starting with a letter (e.g. NC-12)`,
    );
    return undefined;
  }
  // The windows of the watcher, the board and the manager are not tasks: a task of that name would be invisible in status.
  if (RESERVED_TASK_IDS.includes(task)) {
    p.add(`"${task}" cannot be a task ID: the window "${windowName(task)}" of the agentctl session is used by agentctl itself (${RESERVED_TASK_IDS.join(', ')})`);
    return undefined;
  }
  return task;
}

/** Lighter check used by `send`: only the task ID and a non-empty prompt matter. */
export function resolveSendSpec(raw: RawSpec): { task: string; window: string; prompt: string } {
  const p = new Problems();
  const task = checkTask(raw, p);
  if (raw.prompt === '') p.add('the prompt is empty (write it below the closing "---" of the header)');
  p.throwIfAny(`${label(raw)} is invalid:`, 'Run "agentctl spec example" to see the format.');
  return { task: task as string, window: windowName(task as string), prompt: raw.prompt };
}

export function localRepoPath(config: GlobalConfig, value: string): string {
  return resolvePath(config.localHost?.repos?.[path.basename(value)] ?? value);
}

export function specHost(raw: RawSpec, config: GlobalConfig, ownerOverride?: string): string {
  const h = raw.header;
  if (typeof h.host === 'string' && h.host.trim()) return h.host.trim();
  const cohort = typeof h.cohort === 'string' ? h.cohort.normalize('NFC').toLowerCase() : '';
  const owner = ownerOverride ?? (h.owner === undefined ? taskOwner(config, typeof h.cohort === 'string' ? h.cohort : undefined) : chatOwner(h.owner));
  return (owner && config.placement.chats[owner.toLowerCase()]) || config.placement.cohorts[cohort] || config.placement.default;
}

/** An explicit `host: local` keeps addressing a legacy SSH host named `local` (see isLegacyLocalHost); defaults still mean the dispatcher. */
export function legacyLocalTarget(raw: RawSpec, config: Pick<GlobalConfig, 'hosts'>): boolean {
  return typeof raw.header.host === 'string' && raw.header.host.trim() === 'local' && Boolean(config.hosts.local);
}

/** Validate a raw spec and merge global config < project config < spec. */
export function resolveSpec(raw: RawSpec, ctx: ResolveContext): ResolvedSpec {
  return resolveSpecIn(raw, ctx, false);
}

type PlacementSpec = Pick<ResolvedSpec, 'repos' | 'setupFromTask' | 'reuseWorktree' | 'reviewOfAll' | 'review' | 'reviewMode' | 'mergeBaseCheck'> & {
  /** HOSTPATH0343: the report path the full resolution would give (the one a remote start rewrites in the prompt); undefined when it needs a worktree placeholder. */
  report?: string;
};

/** Queue placement reads current worktree and affinity settings. Launch resolves and checks the full spec. */
export function resolveSpecForPlacement(raw: RawSpec, ctx: ResolveContext): PlacementSpec {
  return resolveSpecIn(raw, ctx, true);
}

function resolveSpecIn(raw: RawSpec, ctx: ResolveContext, placementOnly: false): ResolvedSpec;
function resolveSpecIn(raw: RawSpec, ctx: ResolveContext, placementOnly: true): PlacementSpec;
function resolveSpecIn(raw: RawSpec, ctx: ResolveContext, placementOnly: boolean): ResolvedSpec | PlacementSpec {
  const { config } = ctx;
  const requestedHost = specHost(raw, config, ctx.owner);
  const effectiveHost = requestedHost === 'auto' ? ctx.placedHost : requestedHost;
  const remoteName = effectiveHost && effectiveHost !== 'local' ? effectiveHost : legacyLocalTarget(raw, config) ? 'local' : undefined;
  const loadProject = remoteName ? () => undefined : ctx.loadProject ?? loadProjectConfig;
  const p = new Problems();
  const h = raw.header;
  const where = 'spec';

  checkKeys(h, SPEC_KEYS, where, p);
  const task = checkTask(raw, p);
  if (h.peak_ok !== undefined && typeof h.peak_ok !== 'boolean') p.add('peak_ok must be boolean');
  if (h.keep_cache !== undefined && typeof h.keep_cache !== 'boolean') p.add('keep_cache must be boolean');
  if (h.integration !== undefined && typeof h.integration !== 'boolean') p.add('integration must be boolean');
  if (h.read_only !== undefined && typeof h.read_only !== 'boolean') p.add('read_only must be boolean');
  if (h.model_pin !== undefined && typeof h.model_pin !== 'boolean') p.add('model_pin must be boolean');
  // MODELPIN0279 (agentctl-662, VS65): `pin_reason:` says why model_pin keeps an order outside the matrix; the preview shows it.
  const modelPinReason = typeof h.pin_reason === 'string' ? h.pin_reason.trim() : undefined;
  if (h.pin_reason !== undefined && (!modelPinReason || /[\r\n]/.test(modelPinReason) || modelPinReason.length > 200)) p.add('pin_reason must be one non-empty line (at most 200 characters)');
  if (h.pin_reason !== undefined && h.model_pin !== true) p.add('pin_reason needs model_pin: true (it says why the model is kept outside the matrix)');
  const specAgent = (typeof h.agent === 'string' && (AGENT_NAMES as readonly string[]).includes(h.agent) ? h.agent as AgentName : parseEnumValue(h.agent, activeProviders(config), 'agent', p));
  if (h.effort_pin !== undefined && typeof h.effort_pin !== 'boolean') p.add('effort_pin must be boolean');
  // EFFORT0277-PIN: an effort above high (xhigh, max, ultra) on a capped provider needs effort_pin: true and a one-line reason.
  const effortPinReason = typeof h.effort_pin_reason === 'string' ? h.effort_pin_reason.trim() : undefined;
  if (h.effort_pin_reason !== undefined && (!effortPinReason || /[\r\n]/.test(effortPinReason) || effortPinReason.length > 200)) p.add('effort_pin_reason must be one non-empty line (at most 200 characters)');
  if (h.effort_pin === true && h.effort_pin_reason === undefined) p.add('effort_pin: true needs effort_pin_reason: <one line why this task needs more than high>');
  const ultra = h.effort === 'ultra';
  const specEffort = ultra ? 'max' as const : parseEnumValue(h.effort, EFFORTS, 'effort', p);
  let specClass: string | undefined;
  if (h.class !== undefined && h.class !== null) {
    // MATRIXUX02710: architecture, migration and audit are aliases of escalate.
    if (typeof h.class === 'string' && (h.class === 'perf' || matrixClass(resolveClassName(h.class)))) specClass = h.class === 'perf' ? h.class : resolveClassName(h.class);
    else p.add(`unknown class ${JSON.stringify(h.class)}: class must be one of: ${[...classNames(), 'perf'].join(', ')} (aliases: ${Object.entries(CLASS_ALIASES).map(([a, c]) => `${a} → ${c}`).join(', ')})`);
  }
  let specModel: string | undefined;
  if (h.model !== undefined && h.model !== null) {
    if (typeof h.model === 'string' && h.model.trim() !== '') specModel = h.model.trim();
    else p.add('model must be a non-empty string (or omit it for the agent default)');
  }

  const perf = parsePerfSpec(h, specClass === 'perf', p);
  if (perf && !remoteName) p.add('class: perf needs an explicit remote host');
  if (h.base_task !== undefined && (typeof h.base_task !== 'string' || !TASK_ID.test(h.base_task) || h.base_task === task)) p.add('base_task must name another task');
  if (h.reuse_worktree !== undefined && (typeof h.reuse_worktree !== 'string' || !TASK_ID.test(h.reuse_worktree) || h.reuse_worktree === task)) p.add('reuse_worktree must name another task');

  // Repos
  const rawRepos: { path: string; worktree?: string; base?: string; branch?: string; setup?: string[] }[] = [];
  if (!Array.isArray(h.repos) || h.repos.length === 0 && !perf) {
    p.add('"repos" must list at least one repository: repos: [{path: ~/code/app, worktree: ~/wt/app-task}]');
  } else {
    h.repos.forEach((entry: unknown, i: number) => {
      const at = `repos[${i}]`;
      if (!isObject(entry)) return p.add(`${at} must be a mapping with a "path"`);
      checkKeys(entry, REPO_KEYS, at, p);
      if (typeof entry.path !== 'string' || entry.path.trim() === '') return p.add(`${at}.path is required`);
      const repo: (typeof rawRepos)[number] = { path: entry.path };
      for (const key of ['worktree', 'base', 'branch'] as const) {
        const value = entry[key];
        if (value === undefined || value === null) continue;
        if (typeof value === 'string' && value.trim() !== '') repo[key] = value.trim();
        else p.add(`${at}.${key} must be a non-empty string${key === 'base' || key === 'branch' ? '; quote the SHA' : ''}`);
      }
      if (entry.setup !== undefined && entry.setup !== null) {
        if (Array.isArray(entry.setup) && entry.setup.every((c: unknown) => typeof c === 'string' && c.trim() !== '')) repo.setup = entry.setup as string[];
        else p.add(`${at}.setup must be a list of non-empty shell commands`);
      }
      const baseTask = entry.base_task ?? h.base_task;
      if (entry.base_task !== undefined && (typeof entry.base_task !== 'string' || !TASK_ID.test(entry.base_task) || entry.base_task === task)) p.add(`${at}.base_task must name another task`);
      if (repo.base && entry.base_task !== undefined) p.add(`${at}: use either base or base_task`);
      if (!repo.base && typeof baseTask === 'string') repo.base = `@${baseTask}:${path.basename(repo.path)}`;
      rawRepos.push(repo);
    });
  }
  const specLinks = parseLinks(h.links, 'links', p);
  const specEnv = parseEnv(h.env, 'env', p);
  let specSetup: string[] | undefined;
  let setupFromTask: string | undefined;
  let setupCommands = h.setup;
  if (isObject(h.setup)) {
    checkKeys(h.setup, ['from_task', 'link-from', 'commands'], 'spec.setup', p);
    const source = h.setup.from_task ?? h.setup['link-from'];
    if (h.setup.from_task !== undefined && h.setup['link-from'] !== undefined) p.add('setup: use either from_task or link-from');
    if (source !== undefined) {
      if (typeof source !== 'string' || !TASK_ID.test(source) || source === task) p.add('setup.from_task must name another task by ID');
      else setupFromTask = source;
    }
    setupCommands = h.setup.commands;
  }
  if (setupCommands !== undefined && setupCommands !== null) {
    if (Array.isArray(setupCommands) && setupCommands.every((c: unknown) => typeof c === 'string' && c.trim() !== '')) specSetup = setupCommands as string[];
    else p.add('setup must be a list of non-empty shell commands');
  }
  const reviewOfList: string[] = [];
  if (h.review_of !== undefined && h.review_of !== null) {
    const list = Array.isArray(h.review_of) ? h.review_of : [h.review_of];
    if (list.length === 0) p.add('review_of: the list is empty');
    for (const dep of list) {
      if (typeof dep === 'string' && TASK_ID.test(dep)) {
        if (!reviewOfList.includes(dep)) reviewOfList.push(dep);
      } else p.add(`review_of must be a task ID or a list of task IDs (e.g. [NC-12, NC-13]), got ${JSON.stringify(dep)}`);
    }
  }
  const reviewOf = reviewOfList[0];
  let specReport: string[] = [];
  if (h.report !== undefined && h.report !== null) specReport = parseReportPaths(h.report, 'report', p);
  let pin = false;
  if (h.pin !== undefined && h.pin !== null) {
    if (typeof h.pin === 'boolean') pin = h.pin;
    else p.add('pin must be true or false');
  }
  let specRemote: boolean | undefined;
  if (h.remote_control !== undefined && h.remote_control !== null) {
    if (typeof h.remote_control === 'boolean') specRemote = h.remote_control;
    else p.add('remote_control must be true or false');
  }
  const after: string[] = [];
  const afterVerdicts: Record<string, OutputVerdict[]> = {};
  if (h.after !== undefined && h.after !== null) {
    const list = Array.isArray(h.after) ? h.after : [h.after];
    for (const dep of list) {
      if (typeof dep === 'string' && TASK_ID.test(dep)) {
        if (!after.includes(dep)) after.push(dep);
      } else if (isObject(dep) && typeof dep.task === 'string' && TASK_ID.test(dep.task)) {
        checkKeys(dep, ['task', 'verdict'], 'after', p);
        const values = Array.isArray(dep.verdict) ? dep.verdict : [dep.verdict];
        if (!values.length || !values.every(v => (VERDICTS as readonly unknown[]).includes(v))) p.add('after.verdict must be PASS, PARTIAL, FAIL, BLOCKED or a non-empty list of them');
        else if (after.includes(dep.task)) p.add(`duplicate after task ${dep.task}`);
        else { after.push(dep.task); afterVerdicts[dep.task] = values as OutputVerdict[]; }
      } else p.add(`after must be a task ID or a list of task IDs (e.g. NC-12), got ${JSON.stringify(dep)}`);
    }
  }
  if (h.after_verdict !== undefined) {
    if (!after.length) p.add('after_verdict needs "after": it overrides the accepted verdicts of the tasks listed there, and this spec has none');
    const values = Array.isArray(h.after_verdict) ? h.after_verdict : [];
    const allowed = values.map(v => typeof v === 'string' ? normalizeDependencyVerdict(v) : undefined);
    if (!allowed.length || allowed.some(v => v === undefined)) p.add('after_verdict must be a non-empty list of verdicts: PASS, PASS with findings, PARTIAL, GO, BLOCKED, FAIL, NO-GO');
    else for (const task of after) afterVerdicts[task] = allowed as OutputVerdict[];
  }
  const touches: string[] = [];
  if (h.touches !== undefined && h.touches !== null) {
    const list = Array.isArray(h.touches) ? h.touches : [h.touches];
    for (const glob of list) {
      if (typeof glob === 'string' && glob.trim() !== '') touches.push(glob.trim());
      else p.add(`touches must be a glob or a list of globs (e.g. [src/menu/**, "*.css"]), got ${JSON.stringify(glob)}`);
    }
  }
  let cohort: string | undefined;
  if (h.cohort !== undefined && h.cohort !== null) {
    const problem = cohortNameProblem(h.cohort);
    if (problem) p.add(problem);
    else cohort = (h.cohort as string).normalize('NFC');
  }
  const owner = ctx.owner ?? (h.owner === undefined ? taskOwner(config, cohort) : chatOwner(h.owner));
  if (h.owner !== undefined && !owner) p.add('owner must be chat:<name>, a chat name or default');
  const wall = resolveSpecWall(config.wall, task, h.wall, p);
  const weight = parseEnumValue(h.weight, ['normal', 'heavy'] as const, 'weight', p) ?? 'normal';
  const priority = parseEnumValue(h.priority, PRIORITIES, 'priority', p) ?? 'normal';
  if (raw.prompt === '') p.add('the prompt is empty (write it below the closing "---" of the header)');

  // Project layer comes from the first repo.
  const firstRepo = rawRepos[0];
  let project: Layer | undefined;
  if (firstRepo) {
    try {
      project = loadProject(localRepoPath(config, firstRepo.path));
    } catch (e) {
      if (e instanceof AgentctlError) p.add(e.message);
      else throw e;
    }
  }

  const inheritedReview = { ...config.review, ...project?.review };
  const reviewMode = isObject(h.review) ? parseEnumValue(h.review.mode, ['readonly-on-author'] as const, 'spec.review.mode', p) : undefined;
  const mergeBaseCheck = parseEnumValue(h.merge_base_check, ['warn', 'block', 'candidate'] as const, 'spec.merge_base_check', p);
  if (mergeBaseCheck && (!reviewOf || remoteName)) p.add('merge_base_check requires a local task with review_of');
  if (mergeBaseCheck === 'candidate' && (reviewMode || reviewOfList.length !== 1 || h.read_only === true)) p.add('merge_base_check candidate requires one reviewed task and a separate worktree');
  if (reviewMode) {
    checkKeys(h.review as Record<string, unknown>, ['mode'], 'spec.review', p);
    if (reviewOfList.length !== 1 || reviewOf === task) p.add('review.mode readonly-on-author requires review_of naming one other task');
    if (remoteName) p.add('review.mode readonly-on-author requires a local task');
    if (h.read_only === true || setupFromTask) p.add('review.mode readonly-on-author cannot be combined with read_only or setup.from_task');
  }
  const explicitReview = h.review !== undefined && !reviewMode ? parseReview(h.review, 'spec.review', p) : undefined;
  const reviewEnabled = !reviewMode && h.review !== false && (h.review !== undefined || inheritedReview.default === 'auto');
  const review = reviewEnabled ? { ...inheritedReview, ...explicitReview, default: 'auto' as const } : undefined;
  const agent = specAgent ?? project?.defaults.agent ?? config.defaults.agent;
  if (!agent && h.agent === undefined) {
    p.add(`missing "agent" (one of ${activeProviders(config).join(', ')}); or set defaults.agent in .agentctl.yaml or ${config.path}`);
  }
  // class: the model/effort come from the matrix (data/model-matrix.yaml); an explicit model/effort wins but warns.
  // AGY0284: the Gemini 4 Neon cells join only when providers_config.agy.models.neon is true and doctor saw Neon in `agy models`.
  const dispatch = dispatchMatrix(agyMatrixOverrides(config));
  const matrixEntry = specClass ? matrixClass(specClass, dispatch) : undefined;
  const classCell = agent && matrixEntry ? matrixEntry.cells[agent] : undefined;
  if (matrixEntry && agent && !classCell) {
    p.add(`class ${matrixEntry.name} has no ${agent} model (the matrix says none); use agent: ${PROVIDER_IDS.filter((id) => matrixEntry.cells[id]).join(' or ')} or another class`);
  }
  const classWarnings: string[] = [];
  if (agent === 'agy' && config.providersConfig?.agy?.models?.neon === true && !Object.keys(agyNeonOverrides(config)).length) classWarnings.push('providers_config.agy.models.neon is true, but doctor has not seen Gemini 4 Neon in `agy models`: the Hydrogen cells run (run agentctl doctor after the account gets Neon)');
  if (matrixEntry && agent && classCell) {
    if (specModel && specModel !== classCell.model) classWarnings.push(`class ${matrixEntry.name} gives ${agent} ${classCell.model}/${classCell.effort}, but the spec sets model: ${specModel} — the explicit value wins`);
    if (specEffort && specEffort !== classCell.effort) classWarnings.push(`class ${matrixEntry.name} gives ${agent} ${classCell.model}/${classCell.effort}, but the spec sets effort: ${specEffort} — the explicit value wins`);
  }
  const orderedModel = specModel ?? classCell?.model ?? project?.defaults.model ?? config.defaults.model ?? 'default';
  const orderedEffort = specEffort ?? classCell?.effort ?? project?.defaults.effort ?? config.defaults.effort ?? 'high';
  // MODEL-MATRIX v1.9: an enforcing provider (codex by default) runs the class cell; `model_pin: true` keeps an order outside it.
  // CLASSNAME0342 (prod 21–22.12: CITY-SCREENS-SMOKE-1 ran gpt-6-luna as class smoke): a class read from the task name never picks the
  // model or effort. Without `class:` the matrix judges the order as feature (review with review_of); the name's class is only a warning.
  const nameClass = specClass === undefined && !reviewOf && task ? inferClass(task) : undefined;
  const modelClass = specClass === 'perf' ? undefined : specClass ?? (reviewOf ? 'review' : task ? 'feature' : undefined);
  const enforced = agent ? config.providersConfig?.[agent]?.enforceMatrix ?? ENFORCE_MATRIX_DEFAULT[agent] : false;
  const decision = agent && modelClass ? enforceOrder({ agent, model: orderedModel, effort: orderedEffort, class: modelClass, inferred: !specClass, enforce: enforced, pin: h.model_pin === true, matrix: dispatch }) : undefined;
  // Banned models (providers_config.<p>.banned_models; codex: gpt-6-astra, gpt-6.1-astra, gpt-6.2-astra) are always replaced by the
  // matrix cell, model_pin or not. ASTRA0333: an ordered model that is banned is named as banned, also when the matrix rewrites it anyway
  // (gpt-6.2-astra in class escalate), so the preview does not suggest model_pin for a model that may not run.
  const banOf = (model: string) => agent ? replaceBanned({ agent, model, class: modelClass, matrix: dispatch, banned: bannedModelsOf(config, agent) }) : undefined;
  const ban = banOf(orderedModel) ?? banOf(decision?.model ?? orderedModel);
  if (ban && 'error' in ban) p.add(ban.error);
  const banned = ban && !('error' in ban) ? ban : undefined;
  const model = banned?.model ?? decision?.model ?? orderedModel;
  if (decision?.rewrittenFrom || banned) { const kept = classWarnings.filter((w) => !w.endsWith('the explicit value wins')); classWarnings.length = 0; classWarnings.push(...kept); }
  const enforcedEffort = banned?.effort ?? decision?.effort ?? orderedEffort;
  const effortMapping = agent ? mapEffort({agent, model, effort: enforcedEffort}) : {effort: enforcedEffort};
  const capped = agent ? capEffort({ agent, effort: effortMapping.effort, label: ultra && effortMapping.effort === specEffort ? 'ultra' : undefined, pin: h.effort_pin === true && !!effortPinReason }) : undefined;
  if (capped?.error) p.add(capped.error);
  const effort = capped?.effort ?? effortMapping.effort;
  if (effortMapping.warning) classWarnings.push(effortMapping.warning);
  // Restricted models (k3.1-pro*, gpt-6*-astra): an explicit `model:` or an explicit-only class, never a default.
  if (agent && (specModel === undefined || decision?.rewrittenFrom || banned) && explicitOnlyModel(agent, model)) {
    // CLASSNAME0342: only `class:` makes an explicit-only cell deliberate; a class the task name suggests (ARCH, AUDIT…) no longer does.
    const fromExplicitClass = (matrixEntry?.explicit === true && classCell?.model === model) || (decision !== undefined && !banned && decision.model === model && specClass !== undefined && matrixClass(decision.class, dispatch)?.explicit === true);
    if (!fromExplicitClass) p.add(`${agent} ${model} runs only with an explicit model: in the spec, or from an explicit-only class (${classNames().filter((n) => matrixClass(n)?.explicit).join(', ')}); it came from ${matrixEntry ? `class ${matrixEntry.name}` : 'the configured defaults'}`);
  }

  // Remote Control is a Claude Code feature. In the spec it is an order (a codex task that asks for it is an error); as a default it only
  // applies to Claude tasks.
  const remoteDefault = project?.defaults.remoteControl ?? config.defaults.remoteControl ?? false;
  const remote = agent ? provider(agent).capabilities.remoteControl : false;
  if (agent && !isActive(config, agent)) p.add(`provider ${agent} is not enabled; add it to providers: [claude, codex, kimi] in ${config.path}`);
  // Remote host: the name must be configured and the effective provider must be installed there.
  // `new` refuses at start with a clear message, so specs can be written already.
  const host = remoteName;
  if (h.host !== undefined && h.host !== null && (typeof h.host !== 'string' || !h.host.trim())) p.add('host must be auto, local or a configured host');
  if (host && !Object.hasOwn(config.hosts, host)) p.add(`unknown host "${host}": add it under hosts: in ${config.path} (agentctl hosts lists them)`);
  else if (host && agent && !config.hosts[host]!.providers.includes(ctx.hostProvider ?? agent)) p.add(`host "${host}" has no ${ctx.hostProvider ?? agent} CLI`);
  if (specRemote === true && agent && !remote) p.add(`remote_control: true works for Claude only (${provider(agent).displayName} has no Remote Control); drop the key or use agent: claude`);
  if (agent && remote && (specRemote === true || (specRemote === undefined && remoteDefault))) {
    const flags = config.agents[agent].flags;
    const own = flags.find((f) => f === '--remote-control' || f === '--rc' || f === 'remote-control');
    if (own) p.add(`remote_control: true, but agents.claude.flags in ${config.path} already has ${own}: use one of them (the server mode "remote-control" refuses the settings of the event hooks)`);
  }

  p.throwIfAny(`${label(raw)} is invalid:`, 'Run "agentctl spec example" to see the format.');

  const taskId = task as string;
  const vars = { task: taskId, cache: config.cache };
  let fill: (s: string, allowMissingClosed?: boolean) => string = (s) => fillPlaceholders(s, vars);
  const pathOf = (s: string): string => resolvePath(fill(s));

  const repos: ResolvedRepo[] = [];
  for (const repo of rawRepos) {
    const remoteHost = host ? config.hosts[host] : undefined;
    const repoName = path.basename(repo.path);
    const localPath = localRepoPath(config, repo.path);
    const repoPath = remoteHost ? remoteHost.repos[repoName] ?? repo.path : localPath;
    if (remoteHost && !remoteHost.repos[repoName]) p.add(`host ${host}: no configured clone for repository ${repoName}`);
    let projectOfRepo: Layer | undefined = project;
    if (repo !== firstRepo) {
      try {
        projectOfRepo = loadProject(repoPath);
      } catch (e) {
        if (e instanceof AgentctlError) p.add(e.message);
        else throw e;
      }
    }
    const root = projectOfRepo?.worktreeRoot ?? config.worktreeRoot ?? (requestedHost === 'auto' ? path.join(config.cache, 'worktrees') : undefined);
    let worktree: string | undefined;
    if (remoteHost) worktree = (requestedHost === 'auto' ? undefined : repo.worktree) ?? path.posix.join(remoteHost.workDir, `${repoName}-${windowName(taskId)}`);
    else if (repo.worktree) worktree = pathOf(repo.worktree);
    else if (root) worktree = path.join(pathOf(root), `${path.basename(repoPath)}-${windowName(taskId)}`);
    else if (reviewMode || h.reuse_worktree) worktree = repoPath; // Resolved from the author's record at start.
    else {
      p.add(
        `repos: no worktree for ${repo.path}: set "worktree" in the spec or "worktree_root" in ${repoPath}/.agentctl.yaml or ${config.path}`,
      );
      continue;
    }
    const resolved: ResolvedRepo = { path: repoPath, worktree, ...(path.basename(repoPath) !== repoName ? { name: repoName } : {}), ...(remoteHost ? { name: repoName, localPath, setupExplicit: repo.setup !== undefined || repo === firstRepo && specSetup !== undefined } : {}) };
    const settings = projectOfRepo?.worktreeRoot ? projectOfRepo : config;
    const mount = settings.worktreeMount && (remoteHost ? fill(settings.worktreeMount) : pathOf(settings.worktreeMount));
    if (mount && !repo.worktree && !remoteHost && !insidePath(mount, worktree)) p.add(`worktrees.mount ${mount} must contain worktree root ${path.dirname(worktree)}`);
    const worktreeMount = mount && (!repo.worktree || insidePath(mount, worktree)) ? mount : inferredWorktreeMount(worktree);
    if (worktreeMount && !remoteHost) resolved.worktreeMount = worktreeMount;
    if ((projectOfRepo?.nodeModules ?? config.nodeModules) === 'clone') resolved.nodeModules = 'clone';
    if (repo.base) resolved.base = repo.base;
    if (repo.branch) resolved.branch = repo.branch;
    // Own setup of this repository: its spec entry, then (first repository) the spec's top-level setup, then the repository's own project config.
    const own = repo.setup ?? (repo === firstRepo ? specSetup : undefined) ?? projectOfRepo?.setup ?? (repo === firstRepo ? config.setup : undefined);
    if (own && (own.length > 0 || remoteHost || resolved.nodeModules || setupFromTask)) resolved.setup = own.map(c => c);
    repos.push(resolved);
  }
  for (let i = 0; i < repos.length; i++) {
    const r = repos[i] as ResolvedRepo;
    if (!reviewMode && !h.reuse_worktree && r.worktree === r.path) p.add(`repos[${i}]: the worktree must differ from the repository itself (${r.path})`);
  }
  p.throwIfAny(`${label(raw)} is invalid:`, 'Run "agentctl spec example" to see the format.');

  if (placementOnly) {
    const template = specReport[0] ?? project?.report ?? config.report ?? '{cache}/{task}/{TASK}.md';
    return {
    repos: reviewMode ? repos.map(({ path, worktree }) => ({ path, worktree })) : repos,
    ...(/\{worktree/.test(template) ? {} : { report: pathOf(template) }),
    ...(setupFromTask && h.read_only !== true ? { setupFromTask } : {}),
    ...(typeof h.reuse_worktree === 'string' ? { reuseWorktree: h.reuse_worktree } : {}),
    ...(reviewOfList.length ? { reviewOfAll: reviewOfList } : {}),
    ...(review ? { review } : {}),
    ...(reviewMode ? { reviewMode } : {}),
    ...(mergeBaseCheck ? { mergeBaseCheck } : {}),
  };
  }

  const basicFill = fill;
  fill = (text: string, allowMissingClosed = false): string => basicFill(text.replace(/\{worktree:([^{}|]+)(?:\|((?:[^{}]|\{task:[^{}]+\})+))?\}/g, (_match, name: string, fallback: string | undefined) => {
    const matches = repos.filter(r => path.basename(r.path) === name);
    if (matches.length > 1) throw new AgentctlError(`${taskId}: ambiguous worktree repository "${name}"`);
    if (matches[0]) return matches[0].worktree;
    if (fallback) return resolvePath(basicFill(fillTaskLinkTargets(fallback, config, {allowMissingClosed})));
    throw new AgentctlError(`${taskId}: no repository "${name}" for {worktree:${name}}; add it to repos or provide {worktree:${name}|~/fallback}`);
  }));
  for (const r of repos) if (r.setup && !host) r.setup = r.setup.map(s => fill(s));
  // Links: later layers win for the same `from`.
  const linkByFrom = new Map<string, Link>();
  const projectLinkByFrom = new Map<string, Link>();
  const intentionalWorktrees = new Set<string>();
  for (const link of repos.length ? [...(Array.isArray(h.links) && h.links.length === 0 ? [] : [...(host ? [] : config.links), ...(project?.links ?? [])]), ...specLinks] : []) {
    const inherited = project?.links?.includes(link) === true;
    const target = host ? fill(link.to) : pathOf(fillTaskLinkTargets(fill(link.to, inherited), config, {allowMissingClosed: inherited}));
    const expanded = fill(link.from);
    const from = path.isAbsolute(expanded) ? path.relative(repos[0]!.worktree, expanded) : expanded;
    if (!from || from === '.' || from.startsWith('../')) throw new AgentctlError(`${taskId}: link from must stay inside the primary worktree: ${expanded}`, missingLinkTargets([{ from: expanded, to: target }]).join('; ') || undefined);
    const resolvedLink = { from, to: target };
    linkByFrom.set(from, resolvedLink);
    if (project?.links?.includes(link)) {
      projectLinkByFrom.set(from, resolvedLink);
      if (/\{worktree:/.test(link.to)) intentionalWorktrees.add(from);
    }
    else projectLinkByFrom.delete(from);
  }

  const projectDefaults = projectDefaultLinkPolicy([...projectLinkByFrom.values()], config, repos, repos[0]?.path ?? config.cache, ctx.now, intentionalWorktrees);
  for (const [from, link] of projectLinkByFrom) if (!projectDefaults.links.includes(link)) linkByFrom.delete(from);
  for (const {from, to} of linkByFrom.values()) validateLink(from, to, repos[0]!.worktree);
  const linkWarnings = [...projectDefaults.notices, ...staleProjectLinkWarnings(projectDefaults.links, config)];

  // Env: spec > project > global.
  const env: Record<string, string> = {};
  for (const layerEnv of [config.env, project?.env ?? {}, specEnv]) {
    for (const [key, value] of Object.entries(layerEnv)) {
      const filled = fill(value);
      env[key] = !host && (filled === '~' || filled.startsWith('~/')) ? resolvePath(filled) : filled;
    }
  }
  // Isolation: a glm task gets ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN only from the claude-glm wrapper; agentctl never
  // writes them into TASK.md, the launch script or logs, so they are dropped from the spec env (with a warning).
  if (agent === 'glm') {
    const stripped = ANTHROPIC_SECRET_ENV.filter((name) => env[name] !== undefined);
    for (const name of stripped) delete env[name];
    if (stripped.length > 0) classWarnings.push(`env ${stripped.join(', ')} removed: a glm task gets the Z.ai endpoint and token only from the claude-glm wrapper (agentctl never writes them into a task)`);
  }

  const reportLayer = specReport.length > 0 ? { first: specReport[0], alt: specReport.slice(1) } : project?.report ? { first: project.report, alt: project.reportAlt ?? [] } : config.report ? { first: config.report, alt: config.reportAlt ?? [] } : undefined;
  const reportTemplate = reportLayer?.first ?? '{cache}/{task}/{TASK}.md';
  const reportAlt = (reportLayer?.alt ?? []).map((a) => {
    const filled = fill(a);
    return filled === '~' || filled.startsWith('~/') ? resolvePath(filled) : filled;
  });
  const spec: ResolvedSpec = {
    index: raw.index,
    task: taskId,
    window: windowName(taskId),
    agent: agent as AgentName,
    model,
    effort,
    repos,
    links: [...linkByFrom.values()],
    ...(host ? {inheritProjectLinks: !(Array.isArray(h.links) && h.links.length === 0)} : {}),
    ...(linkWarnings.length ? { linkWarnings } : {}),
    setup: repos[0]?.setup ?? [],
    ...(setupFromTask && h.read_only !== true ? { setupFromTask } : {}),
    env,
    report: pathOf(reportTemplate),
    prompt: raw.prompt,
    pin,
    priority,
    weight,
    after: [...new Set([...after, ...(perf?.artifacts.flatMap(a => a.fromTask ? [a.fromTask] : []) ?? [])])],
    ...(Object.keys(afterVerdicts).length ? { afterVerdicts } : {}),
    touches,
    ...(h.peak_ok === true ? {peakOk: true} : {}),
    ...(h.keep_cache === true ? {keepCache: true} : {}),
    ...(h.integration === true ? {integration: true} : {}),
    requested: { agent: agent as AgentName, model: orderedModel, effort: orderedEffort },
  };
  if (specClass) spec.class = specClass;
  if (modelClass) spec.modelClass = modelClass;
  // The inferred class decides something (and is shown) only where the provider enforces the matrix; it is recorded either way.
  if (modelClass && !specClass && enforced) spec.classInferred = true;
  if (nameClass && modelClass && nameClass !== modelClass) spec.nameClass = nameClass;
  if (banned) spec.matrixRewrite = { from: `${orderedModel}/${orderedEffort}`, to: `${banned.model}/${banned.effort}`, banned: banned.glob };
  else if (decision?.rewrittenFrom) {
    // MATRIXUX02710: an ordered model that is the cell of another class (gpt-6.3-astra: escalate) names that class in the preview.
    const hint = agent ? classesWithCell(agent, orderedModel, orderedEffort, decision.class, dispatch) : [];
    spec.matrixRewrite = { from: decision.rewrittenFrom, to: `${decision.model}/${decision.effort}`, ...(hint.length ? { classHint: hint.join(', ') } : {}) };
  }
  if (decision?.pinned && !banned) spec.matrixPinned = true;
  if (h.model_pin === true && modelPinReason && !banned) spec.pinReason = modelPinReason;
  if (capped?.from) spec.effortCap = { from: capped.from, to: effort };
  if (capped?.pinned && effortPinReason) spec.effortPin = effortPinReason;
  if (requestedHost === 'auto' && !ctx.placedHost) spec.placement = 'auto';
  if (perf) spec.perf = perf;
  if (typeof h.reuse_worktree === 'string') spec.reuseWorktree = h.reuse_worktree;
  const polls = pollWarning(raw.prompt);
  if (polls) classWarnings.push(polls);
  if (classWarnings.length > 0) spec.warnings = classWarnings;
  if (spec.integration) spec.warnings = [...(spec.warnings ?? []), 'integration: true – overlap warnings suppressed / ostrzeżenia o nakładaniu wyciszone'];
  if (reviewOf) spec.reviewOf = reviewOf;
  if (reviewOfList.length > 0) spec.reviewOfAll = reviewOfList;
  if (review) spec.review = review;
  if (mergeBaseCheck) spec.mergeBaseCheck = mergeBaseCheck;
  if (reviewMode) {
    spec.reviewMode = reviewMode;
    spec.setup = [];
    spec.links = [];
    spec.repos = spec.repos.map(({ path, worktree }) => ({ path, worktree }));
  }
  if (agent && remote && (specRemote ?? remoteDefault)) spec.remoteControl = true;
  if (cohort) spec.cohort = cohort;
  if (owner) spec.owner = owner;
  if (host) spec.host = host;
  if (wall?.length) spec.wall = wall;
  if (h.read_only === true) {
    spec.readOnly = true;
    spec.setup = [];
    spec.links = [];
    spec.repos = spec.repos.map(({ nodeModules: _nodeModules, ...r }) => ({ ...r, setup: [] }));
    if (spec.repos.some(r => r.branch)) p.add('read_only requires detached worktrees (no branch)');
    p.throwIfAny('Invalid read-only task:');
  }
  if (reportAlt.length > 0) spec.reportAlt = reportAlt;
  validateLaunch(config, spec, spec.env);
  return spec;
}
