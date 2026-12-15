import { parseAge } from './archive.ts';
import { parseChatQuotas } from './chat-quotas.ts';
import type { ChatQuotas } from './chat-quotas.ts';
import { effectiveLimitConfig, parseLimitSettings } from './limit-profiles.ts';
import type { LimitRuntime, LimitSettings } from './limit-profiles.ts';
import { peakDays } from './peak.ts';
import type { ProviderSettings, PeakWindow } from './peak.ts';
import { get as providerValue } from './providers/registry.ts';
import type { ProviderValues } from './providers/registry.ts';
import { activeProviders, perProvider } from './providers/registry.ts';
import { defaultSettings } from './providers/settings.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { defaultEquivalents, parseEquivalents } from './equivalents.ts';
import type { Equivalent } from './equivalents.ts';
import { DEFAULT_WINDOW_ICONS, TASK_STATES } from './icons.ts';
import { ANTHROPIC_SECRET_ENV, findAutoAcceptFlag } from './safety.ts';
import type { TaskState } from './state.ts';
import { AgentctlError, Problems, errorMessage, expandHome, isObject, resolvePath } from './util.ts';
import { parseWall } from './wall-config.ts';
import type { WallSettings } from './wall-config.ts';
import { parseHosts, parseLocalHost, parsePlacement, parsePerf } from './hosts.ts';
import type { HostConfig, LocalHostConfig, PlacementConfig, PerfConfig } from './hosts.ts';

import { PROVIDER_IDS, DEFAULT_PROVIDERS } from './providers/types.ts';
import { bannedBy, bannedModelsOf, classNames } from './matrix.ts';
import { KNOWN_SPEEDS } from './speed.ts';
import type { MatrixOverrides } from './matrix.ts';
import type { ProviderId } from './providers/types.ts';
export const AGENT_NAMES = PROVIDER_IDS;
export type AgentName = ProviderId;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export const AUTO_GC_CATEGORIES = ['closed_clean_worktrees', 'stale_node_modules', 'own_trash', 'closed_task_cache'] as const;
export type AutoGcCategory = (typeof AUTO_GC_CATEGORIES)[number];
export interface AutoGcSettings {
  enabled: boolean;
  dryRun: boolean;
  triggerFreeGb: number;
  targetFreeGb: number;
  olderThan: string;
  categories: AutoGcCategory[];
  maxPerRunGb: number;
  cohortsExclude: string[];
  /** 0.26.4: wall-clock limit of one automatic run (seconds). */
  maxRunS: number;
  reportEvery: string;
  /** 0.26.4: ignored-by-git paths a worktree may hold and still be removed (a bare name matches at any depth, a path with "/" from the worktree root). */
  ignoredOk: string[];
}

export const AUTO_GC_IGNORED_OK = ['node_modules', '.cache/vite', 'dist', 'coverage', '.turbo'];

export interface Link {
  from: string;
  to: string;
}

export interface Defaults {
  agent?: AgentName;
  model?: string;
  effort?: Effort;
  /** `defaults.remote_control: true`: Claude tasks start with `--remote-control <TASK>` unless the spec says otherwise. */
  remoteControl?: boolean;
}

/** The part of the configuration that exists in every layer (global, project, spec). Values are unexpanded. */
export interface ReviewSettings {
  default?: 'auto' | false;
  prefer?: AgentName[];
  agent?: AgentName;
  model?: string;
  effort?: Effort;
  promptTemplate?: string;
  rerun?: boolean;
}

export interface Layer {
  review?: ReviewSettings;
  /** Project guide overlay, relative to the repository or starting with ~. */
  guide?: string;
  worktreeRoot?: string;
  worktreeMount?: string;
  nodeModules?: 'clone' | 'off';
  closeCleanup?: string[];
  links: Link[];
  env: Record<string, string>;
  report?: string;
  /** More places the report may be (paths and globs, absolute or relative to the worktree): `report: [canonical, other, ...]`. */
  reportAlt?: string[];
  /** Shell commands run in the first worktree after `git worktree add`, before the links. Unset: inherit from the layer below. */
  setup?: string[];
  defaults: Defaults;
}

export interface AgentSettings {
  env?: Record<string, string>;
  /** Extra flags appended to the agent command line. */
  flags: string[];
  acceptsBusyPrompt?: boolean;
  /** Flags that carry the effort level; `{effort}` is replaced. */
  effortArgs: string[];
  /** Regex matched against the tmux screen to decide the agent is ready for input. */
  readyPattern: string;
  /** Seconds to wait for readyPattern. */
  readyTimeout: number;
  /** Seconds `new` waits for a human to answer the folder-trust dialog. */
  trustTimeout: number;
  /** Regex: the agent shows its "trust this folder?" dialog. agentctl never answers it. */
  trustPattern: string;
  /** Regex: the agent shows another startup dialog a human must answer (Codex "Update available"). agentctl never answers it. */
  dialogPattern?: string;
  /** Regex: the agent is busy with a turn. */
  workingPattern: string;
  /** Regex: adapter output acknowledges a submitted prompt (not the composer). */
  deliveryPattern: string;
  /** tmux key name that interrupts the current turn. */
  interruptKey: string;
  /** Regexes for TUI chrome (shortcut hints, mode and warning lines, empty input prompts). `status` skips these lines when it shows the last line. */
  footerPatterns: string[];
  /** Regex: the agent asks the user a question and waits for the answer (state needs-input). */
  questionPattern: string;
  /**
   * Regex: an asynchronous question the agent is NOT waiting on while its turn runs (Codex's collapsed "? N question ·
   * … to answer" footer of request_user_input_async). Counts as needs-input only when the agent is not working.
   */
  asyncQuestionPattern?: string;
  approvalPattern?: string;
  idleRequiresInput?: boolean;
  /** Regexes (any one matches a line of the screen): the agent says its usage limit is used up or it is rate limited (state limited). */
  limitPatterns: string[];
  /**
   * Regexes (any one matches a line of the screen): the agent waits for its own background work ("1 shell, 6 monitors still running").
   * It ends its turn every few minutes meanwhile; that is state `background`, not `waiting`, and the end of turn is not announced.
   */
  backgroundPatterns: string[];
  overloadPatterns: string[];
}

export interface GlobalConfig extends Layer {
  providers: ProviderId[];
  /** Per-provider launch overrides: `glm.command` (default `claude-glm`) and `glm.env` (task environment of glm tasks; default CLAUDE_CODE_AUTO_MODE_SERVER=0). */
  providersConfig?: Partial<Record<AgentName, ProviderSettings>>;
  /** What a start that did not reach the agent's input leaves behind (`start_failure.keep_window`, default true: the window stays for diagnosis). */
  startFailure?: { keepWindow: boolean };
  launch: { graceS: number };
  /** `model_matrix:`: the user's cells over MODEL-MATRIX v1.9 (class -> provider -> {model, effort}); absent: no overrides. */
  modelMatrix?: MatrixOverrides;
  warnings?: string[];
  /** Absolute path of the directory that holds per-task cache folders: only the reports the agents write. */
  cache: string;
  /** Where agentctl keeps its own state per task (`<stateDir>/<window>/TASK.md`, setup.log, markers), out of reach of the agents. */
  stateDir: string;
  session: string;
  ui?: { instanceName?: string };
  tmux?: { socket?: string };
  /** Seconds watch allows for asynchronous prompt acknowledgement. */
  deliveryConfirmS: number;
  /** Max simultaneous windows per provider (agent). Missing or 0 = unlimited; `off` = the provider is disabled. */
  limits: Partial<Record<AgentName, number | 'off'>> & { heavy?: number };
  limitSettings: LimitSettings;
  limitRuntime: LimitRuntime;
  /** `limits.count_external`: claude/codex terminal sessions outside agentctl's windows count against the limit (detected with ps). */
  quotas?: ChatQuotas;
  countExternal: boolean;
  countReportReady: boolean;
  /** `limits.report_ready_grace_m` (RRSLOT0331): minutes after which an alive window with a complete, unpulled report stops counting
   * whatever its screen shows; a pulled report releases at once. null (`off`): only an idle report-ready window is released (0.27.17). */
  reportReadyGraceM: number | null;
  preview: { ttlS: number };
  agents: Record<AgentName, AgentSettings>;
  /** Claude<->Codex pairs: your `equivalents` first, then the built-in table. */
  equivalents: Equivalent[];
  /** When set, reports and status.json are copied here by status/pull. */
  mirrorDir?: string;
  /**
   * `agentctl watch`: poll interval, how long an idle task may wait before it is worth a notification, and the state icons
   * in front of the tmux window names (`null`: the windows keep their plain names).
   */
  watch: { idleConfirmTicks: number; interval: number; waitingAfter: number; windowIcons: Record<TaskState, string> | null; statusLine: boolean; /** `watch.native_state` (default true): settle working/idle windows from the agents' session files and skip their screen capture. */ nativeState?: boolean; /** `watch.stale_alarm_s` (default 300): a watch snapshot older than this raises the dead-watch alarm (WATCHDEAD0279). */ staleAlarmS?: number; /** `watch.archive_after_h` (default 24, 0 = off): watch moves the state of tasks closed longer ago to the archive folder (RETAIN0291). */ archiveAfterH?: number; /** `watch.degraded_alarm_min` (default 10): a watch that is overloaded or publishes only degraded snapshots this long tells the owner once (WATCHOVERLOAD0328). */ degradedAlarmMin?: number };
  /** Notifications: events from the agents themselves, what a click on a notification does, the verdict line of a report. */
  notify: NotifySettings;
  /** Away mode: when the phone gets notifications. */
  away: AwaySettings;
  /** The dispatcher session (`agentctl manager`): a Claude Code session with Remote Control and the agentctl MCP, for the phone. */
  manager: ManagerSettings;
  /** The board: what finishes up in the "Finished" section and what hides by itself. */
  board: BoardSettings;
  /** The local MCP server (`agentctl mcp`): which write tools the chat may call. Read tools are always there. */
  mcp: McpSettings;
  /** The task queue: tasks that wait for a free window of their provider and start by themselves (`agentctl queue`). */
  queue: QueueSettings;
  reportSettleS: number;
  cleanWorktreeCache: boolean;
  cohort: { doneGraceS: number };
  /** CTX0278-PREAMBLE: `cohorts.<name>.preamble` / `.report_template`: text every task prompt of that cohort carries. */
  cohorts?: Record<string, { preamble?: string; reportTemplate?: string }>;
  limited: { autoResume: boolean; resumeAbovePercent: number; message: string };
  overload: { autoRetry: boolean; retryAfter: number; maxRetries: number; giveUpAfter: number; resetAfterS: number; message: string };
  /** Collision warnings: two active tasks of one repository changing the same files. */
  collisions: CollisionSettings;
  /** `agentctl cancel`: how it stops a task that is in the middle of a turn. */
  cancel: CancelSettings;
  /** Token usage and plan limits: warning thresholds, the hold of the queue, the tmux status line, where the agents keep their logs. */
  usage: UsageSettings;
  guideLang: 'en' | 'pl';
  disk: { minFreeStartGb: number; minFreeStateGb: number; worktreeSharePercent: number; warnGb: number; criticalGb: number; workers: number; measurementTimeoutS: number; autoGc: AutoGcSettings };
  git: { timeoutS: number };
  startLockStaleS: number;
  setupTimeoutS: number;
  /** `tool_check_timeout_s` (default 20): budget of one `tmux -V` / `git --version` / `<agent> --version` check before a start; a timeout is retried once (CODEXVERSION0328). */
  toolCheckTimeoutS?: number;
  gc: { afterIntegration: 'off' | 'propose'; deleteMode: 'delete' | 'trash'; /** `gc.protect` (GCINSTANCE0279): folders gc and auto-gc never remove (another instance's worktree, e.g. the dev `devtest`). */ protect?: string[] };
  capacity: { loadThreshold?: number; snapshot: boolean; staleMinutes: number; sampleLimit: number; thresholds: number[]; codexRefresh: boolean; claudeUsageProbe: boolean; claudeUsageProbeIntervalMinutes: number; kimiUsageProbe?: boolean; kimiUsageProbeModel?: string };
  /** Set by a long-running process (watch, MCP) when the file on disk does not load and the previous settings stay in force. */
  reloadWarning?: string;
  /** WALL: channels, chats, subscriptions and ref roots (wall-config.ts). */
  wall: WallSettings;
  /** Remote task hosts over SSH (0.23): transport, health and execution. No secrets are stored here. */
  hosts: Record<string, HostConfig>;
  localHost?: LocalHostConfig;
  placement: PlacementConfig;
  perf: PerfConfig;
  /** Where the config was (or would be) read from. */
  path: string;
  loaded: boolean;
}

/** Channels of a desktop notification: `auto` tries terminal-notifier (clickable) and falls back to osascript when it fails. */
export const NOTIFY_BACKENDS = ['auto', 'terminal-notifier', 'osascript'] as const;
export type NotifyBackend = (typeof NOTIFY_BACKENDS)[number];

/** Write tools of the MCP server; each one must be listed in `mcp.allow` to work. */
export const MCP_WRITE_TOOLS = ['send', 'answer', 'new', 'interrupt', 'close', 'move', 'queue', 'queue_rm', 'cancel', 'mark', 'set_limits', 'reserve', 'resume', 'away', 'queue_retry', 'queue_up', 'queue_pause', 'queue_resume', 'hosts_pause', 'hosts_resume', 'unblock', 'cohort_add', 'cohort_remove', 'cohort_note', 'cohort_archive', 'hide', 'unhide', 'archive', 'adopt', 'report_from', 'limits_release', 'manager_start', 'manager_stop', 'notify_test', 'gc', 'wall_post', 'wall_reply', 'wall_set_status', 'consult', 'pin', 'unpin'] as const;
export type McpWriteTool = (typeof MCP_WRITE_TOOLS)[number];
/** Permissions of `mcp.allow` that are not a tool of their own: `send_enter` lets `send` with `enter_only` press Enter for the text that a send left in an input field (it does not allow pasting). */
export const MCP_EXTRA_PERMISSIONS = ['send_enter'] as const;
export type McpPermission = McpWriteTool | (typeof MCP_EXTRA_PERMISSIONS)[number];

/** Explicit group names avoid broadening existing single-tool permissions. */
export const MCP_ALLOW_GROUPS: Record<string, readonly McpWriteTool[]> = {
  'queue:*': ['queue', 'queue_rm', 'queue_retry', 'queue_up', 'queue_pause', 'queue_resume'],
  cohort: ['cohort_add', 'cohort_remove', 'cohort_note', 'cohort_archive'],
  'manager:*': ['manager_start', 'manager_stop'],
  /** WALL writes: post, reply, status (WALL-1). */
  wall: ['wall_post', 'wall_reply', 'wall_set_status'],
};

export interface BoardSettings {
  modelVersions: Record<string, string>;
  /** The board names its terminal window "<instance> <version> · board" (OSC 2) and the agentctl tmux session titles the outer terminal (this session only). */
  windowTitle: boolean;
  /** How many of the most recently active cohorts the board's `k` choice lists; older quiet ones fold into "starsze…". */
  cohortsRecent: number;
  listWidth?: number | string;
  /** Pulled tasks without a window hide automatically except report-ready tasks, which remain visible for closure. */
  autoHidePulledDead: boolean;
  pulledCollapseAfter: number;
  pulledAutoCloseAfter: number | null;
  /** `mouse on` in the agentctl tmux session (this session only): click a window name in the status bar. Selecting text then takes the fn key in Terminal.app. */
  mouse: boolean;
  /** tmux key (no prefix) that goes back to the board from any window of the agentctl session; null: no key is bound. Default F12. */
  returnKey: string | null;
  selection: BoardSelection;
}

export interface BoardSelection {
  bg?: string | number;
  fg?: string | number;
  bold?: boolean;
  style?: 'bar' | 'reverse';
}

export interface QueueSettings {
  /** `false`: `watch` never starts a queued task (entries can still be added and listed). */
  enabled: boolean;
  /** Hold automatic admission above capacity.load_threshold. */
  holdOnLoad: boolean;
  /** Most queued tasks that `watch` has in the middle of starting (worktree, setup, waiting for the agent) at the same time. */
  parallelStarts: number;
  maxParallelSetups: number;
}

export interface CancelSettings {
  /** Seconds between the interrupt key and the closing of the window of a task that is cancelled while it works (0: close at once). */
  grace: number;
}

export interface UsageSettings {
  /** Percent of a plan window (per provider) from which `watch` warns, once per window. */
  warn: ProviderValues<number>;
  /** Percent from which it warns again, louder. */
  critical: ProviderValues<number>;
  /** Percent above which the queue does not start a task of that provider by itself. A provider missing here is never held. */
  queueHold: Partial<Record<AgentName, number>>;
  /** The plan percentages in the tmux status line ("C 62% · X 18%"). */
  statusLine: boolean;
  /** `new` wires a statusLine command into Claude windows that records the plan's rate_limits (and runs the user's own statusLine after it). */
  claudeTap: boolean;
  /** Claude's config directory (holds `projects/`); null: `$CLAUDE_CONFIG_DIR`, else ~/.claude. */
  claudeDir: string | null;
  /** Codex's home (holds `sessions/`); null: `$CODEX_HOME`, else ~/.codex. */
  codexDir: string | null;
  kimiDir?: string | null;
  /** GLM's Claude config directory (holds `projects/`); null: `$CLAUDE_CONFIG_DIR`, else ~/.claude. */
  glmDir?: string | null;
  /** agy's data directory (holds `log/` and `brain/`); null: ~/.gemini/antigravity-cli. */
  agyDir?: string | null;
}

export interface CollisionSettings {
  /** `false`: no collision column, no marker on the board, no notification (`agentctl overlap` still works). */
  enabled: boolean;
  /** Seconds between two collision checks by `watch` (git is asked for the changed files of every active task). */
  interval: number;
  /** One notification per new pair of colliding tasks. */
  notify: boolean;
  /** Globs of paths that never count (lock files, generated files). */
  ignore: string[];
}

export interface McpSettings {
  gcScope: 'owner' | 'own-cohort' | 'all';
  maxResponseKb: number;
  responseBudgetS?: number;
  client?: string;
  /** Write tools the chat may call; empty (the default): the server only reads. */
  allow: McpPermission[];
  /** `close` and `cancel` may also remove the git worktree (never with --force, never the main checkout). */
  allowRmWorktree: boolean;
  /**
   * What is wrong with the `mcp` section and was ignored (an unknown tool name in `allow` from a newer or older version, an unknown key, a
   * wrong type). The server still runs; `status` and `doctor` show these. Only a config that cannot be read at all stops it.
   */
  warnings: string[];
}

export interface NotifySettings {
  attentionAfterMin: number;
  /** Which channel sends notifications; default `auto`. */
  backend: NotifyBackend;
  mcpWrites?: 'all' | 'summary' | 'off';
  mcpWritesIntervalS?: number;
  /** Hooks (Claude) and `-c notify=…` (Codex) report the agents' own events to `agentctl event`. `false`: screen reading only. */
  events: boolean;
  /** A notification when a turn ends and the agent waits (not only for questions, reports and limits). */
  turnEnd: boolean;
  /** Bundle ID of the terminal app that a click on a notification brings to the front; unset: detected from the environment. */
  terminalApp?: string;
  /** Regex for the report line that goes into the "report ready" notification; unset: a "Werdykt/Verdict/Status" line, else the first line of the text. */
  verdictPattern?: string;
  /** Notifications to a phone through ntfy; unset: none. */
  ntfy?: NtfySettings;
}

/** Events that can go to the phone (`notify.ntfy.events`). */
export const PHONE_EVENTS = ['host-unreachable', 'disk-warn', 'disk-critical', 'disk-ok', 'needs-input', 'needs-trust', 'overloaded', 'limited', 'blocked', 'report-ready', 'cohort-done', 'queue-failed', 'orphan', 'dead', 'usage-critical', 'watch-dead'] as const;
export type PhoneEvent = (typeof PHONE_EVENTS)[number];

/** ntfy priorities by name (1..5). */
export const NTFY_PRIORITIES = ['min', 'low', 'default', 'high', 'urgent'] as const;
export type NtfyPriority = (typeof NTFY_PRIORITIES)[number];

export const DEFAULT_NTFY_SERVER = 'https://ntfy.sh';

export const DEFAULT_NTFY_PRIORITY: Record<PhoneEvent, NtfyPriority> = {
  'disk-warn': 'default',
  'disk-critical': 'high',
  'disk-ok': 'default',
  'needs-input': 'high',
  'needs-trust': 'default',
  overloaded: 'high',
  limited: 'high',
  blocked: 'default',
  'report-ready': 'default',
  'cohort-done': 'default',
  'queue-failed': 'default',
  orphan: 'default',
  'host-unreachable': 'default',
  dead: 'default',
  'usage-critical': 'high',
  'watch-dead': 'high',
};

export interface NtfySettings {
  /** Base URL of the ntfy server. */
  server: string;
  /** The topic; the phone subscribes to it. Unset: nothing is sent (`agentctl ntfy-setup` makes one). */
  topic?: string;
  /** Bearer token for a private server or an account. */
  token?: string;
  /** Which events are sent. */
  events: PhoneEvent[];
  priority: Record<PhoneEvent, NtfyPriority>;
  /** The first line of the verdict goes into "report ready" (never more of the report). */
  includeVerdict: boolean;
  /** Send question text to the phone; false keeps work content local. */
  includeQuestion: boolean;
  /** Link opened by a tap on the notification. */
  clickUrl?: string;
  /** Send always, not only while `agentctl away` is on. */
  always: boolean;
}

/** `away`: the phone gets the notifications only while away. */
export interface AwaySettings {
  /** Minutes without keyboard or mouse after which the Mac counts as away (macOS, HIDIdleTime); null: only `agentctl away on|off`. */
  autoIdle: number | null;
}

/** `manager`: the Claude Code session you talk to from the Claude app on the phone. */
export interface ManagerSettings {
  /** The directory the session runs in (absolute); null: the directory `agentctl manager` is run in. */
  project: string | null;
  /** The name of the session in the Claude app (`claude --remote-control <name>`) and of its Remote Control entry. */
  name: string;
  model: string;
  effort: Effort;
  /** A file with the rules for writing specs (a local copy of claude/AGENTCTL-SPEC-GUIDE), appended to the role of the manager; null: none. */
  guide: string | null;
  /** `agentctl up` starts the manager as well. */
  autostart: boolean;
}

export const DEFAULT_MANAGER_NAME = 'agentctl manager';

export const DEFAULT_AGENT_SETTINGS = Object.fromEntries(DEFAULT_PROVIDERS.map(id => [id, defaultSettings(id)])) as Record<ProviderId, AgentSettings>;

/** The keys accepted in every layer: the global config, `.agentctl.yaml` and (with a few of its own) a spec. docs/configuration.md describes each one. */
export const LAYER_KEYS = ['worktree_root', 'worktrees', 'links', 'env', 'report', 'setup', 'close', 'defaults', 'guide', 'review'];
export const GLOBAL_KEYS = [...LAYER_KEYS, 'overload', 'limited', 'cache', 'state_dir', 'session', 'ui', 'tmux', 'limits', 'agents', 'equivalents', 'mirror_dir', 'watch', 'notify', 'board', 'mcp', 'queue', 'collisions', 'cancel', 'usage', 'away', 'manager', 'capacity', 'disk', 'git', 'gc', 'cohort', 'delivery_confirm_s', 'preview', 'providers', 'providers_config', 'start_failure', 'start_lock_stale_s', 'tool_check_timeout_s', 'launch', 'wall', 'hosts', 'placement', 'perf', 'quotas', 'model_matrix', 'cohorts'];
export const LIMITS_KEYS = [...AGENT_NAMES, 'count_external', 'count_report_ready', 'report_ready_grace_m', 'heavy', 'change_policy', 'profiles', 'schedule', 'active_profile', 'timed_overrides'];
export const DEFAULTS_KEYS = ['agent', 'model', 'effort', 'remote_control'];
export const LINK_KEYS = ['from', 'to'];
export const AGENT_KEYS = ['env', 'accepts_busy_prompt', 'flags', 'effort_args', 'ready_pattern', 'ready_timeout', 'trust_timeout', 'trust_pattern', 'dialog_pattern', 'working_pattern', 'delivery_pattern', 'interrupt_key', 'footer_patterns', 'question_pattern', 'async_question_pattern', 'approval_pattern', 'limit_patterns', 'background_patterns', 'overload_patterns'];
export const WATCH_KEYS = ['interval', 'waiting_after', 'window_icons', 'status_line', 'idle_confirm_ticks', 'native_state', 'stale_alarm_s', 'archive_after_h', 'degraded_alarm_min'];
export const NOTIFY_KEYS = ['attention_after_min', 'backend', 'events', 'turn_end', 'terminal_app', 'verdict_pattern', 'ntfy', 'mcp_writes', 'mcp_writes_interval_s'];
export const NTFY_KEYS = ['server', 'topic', 'token', 'events', 'priority', 'include_verdict', 'include_question', 'click_url', 'always'];
export const AWAY_KEYS = ['auto_idle'];
export const MANAGER_KEYS = ['project', 'name', 'model', 'effort', 'guide', 'autostart'];
export const BOARD_KEYS = ['pulled_collapse_after', 'pulled_auto_close_after', 'auto_hide_pulled_dead', 'mouse', 'return_key', 'selected_color', 'selection', 'model_versions', 'list_width', 'window_title', 'cohorts_recent'];
export const MCP_KEYS = ['gc_scope', 'allow', 'allow_rm_worktree', 'client', 'max_response_kb', 'response_budget_s'];
export const QUEUE_KEYS = ['enabled', 'hold_on_load', 'parallel_starts', 'max_parallel_setups'];
export const CANCEL_KEYS = ['grace'];
export const USAGE_KEYS = ['warn', 'critical', 'queue_hold', 'status_line', 'claude_tap', ...PROVIDER_IDS.map(id => `${id}_dir`)];
export const COLLISION_KEYS = ['enabled', 'interval', 'notify', 'ignore'];

/** Screen patterns are case-insensitive and match per line. */
export const PATTERN_FLAGS = 'im';

export function checkKeys(obj: Record<string, unknown>, allowed: string[], where: string, p: Problems): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) p.add(`${where}: unknown key "${key}" (allowed: ${allowed.join(', ')})`);
  }
}

function parseString(v: unknown, where: string, p: Problems): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.trim() === '') {
    p.add(`${where} must be a non-empty string`);
    return undefined;
  }
  return v;
}

/** `report`: one path, or a list whose first entry is the canonical path and the others are places to look (paths and globs). */
export function parseReportPaths(v: unknown, where: string, p: Problems): string[] {
  if (v === undefined || v === null) return [];
  if (isObject(v)) {
    checkKeys(v, ['path', 'paths', 'settle_s', 'clean_worktree_cache'], where, p);
    return parseReportPaths(v.paths ?? v.path, where, p);
  }
  const list = Array.isArray(v) ? v : [v];
  if (list.length === 0 || list.some((x) => typeof x !== 'string' || x.trim() === '')) {
    p.add(`${where} must be a path, or a list of paths and globs`);
    return [];
  }
  return list as string[];
}

export function parseStringList(v: unknown, where: string, p: Problems): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    p.add(`${where} must be a list of strings`);
    return [];
  }
  return v as string[];
}

export function parseLinks(v: unknown, where: string, p: Problems): Link[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) {
    p.add(`${where} must be a list of {from, to} entries`);
    return [];
  }
  const links: Link[] = [];
  v.forEach((entry, i) => {
    const at = `${where}[${i}]`;
    if (!isObject(entry)) return p.add(`${at} must be a {from, to} mapping`);
    checkKeys(entry, LINK_KEYS, at, p);
    const from = parseString(entry.from, `${at}.from`, p);
    const to = parseString(entry.to, `${at}.to`, p);
    if (!from) p.add(`${at}: "from" is required`);
    if (!to) p.add(`${at}: "to" is required`);
    if (from && to) links.push({ from, to });
  });
  return links;
}

export function parseEnv(v: unknown, where: string, p: Problems): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (!isObject(v)) {
    p.add(`${where} must be a mapping of NAME: value`);
    return {};
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(v)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) p.add(`${where}: "${key}" is not a valid variable name`);
    else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') env[key] = String(value);
    else p.add(`${where}.${key} must be a string, number or boolean`);
  }
  return env;
}

export function parseEnumValue<T extends string>(v: unknown, allowed: readonly T[], where: string, p: Problems): T | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string' && (allowed as readonly string[]).includes(v)) return v as T;
  p.add(`${where} must be one of ${allowed.join(', ')} (got ${JSON.stringify(v)})`);
  return undefined;
}

function parseDefaults(v: unknown, where: string, p: Problems): Defaults {
  if (v === undefined || v === null) return {};
  if (!isObject(v)) {
    p.add(`${where} must be a mapping`);
    return {};
  }
  checkKeys(v, DEFAULTS_KEYS, where, p);
  const defaults: Defaults = {};
  const agent = parseEnumValue(v.agent, AGENT_NAMES, `${where}.agent`, p);
  const model = parseString(v.model, `${where}.model`, p);
  const effort = parseEnumValue(v.effort, EFFORTS, `${where}.effort`, p);
  if (agent) defaults.agent = agent;
  if (model) defaults.model = model;
  if (effort) defaults.effort = effort;
  if (v.remote_control !== undefined && v.remote_control !== null) {
    if (typeof v.remote_control === 'boolean') defaults.remoteControl = v.remote_control;
    else p.add(`${where}.remote_control must be true or false`);
  }
  return defaults;
}

function parseSetup(v: unknown, where: string, p: Problems): string[] {
  const commands = parseStringList(v, where, p);
  commands.forEach((c, i) => {
    if (c.trim() === '') p.add(`${where}[${i}] is an empty command`);
  });
  return commands;
}

/** Shared review parser for global/project settings and explicit spec orders. */
export function parseReview(value: unknown, where: string, p: Problems): ReviewSettings | undefined {
  if (value === 'auto' || value === true) return { default: 'auto' };
  if (value === false) return { default: false };
  if (!isObject(value)) { p.add(`${where} must be auto, false or a mapping`); return undefined; }
  checkKeys(value, ['default', 'agent', 'model', 'effort', 'prompt_template', 'template', 'rerun', 'prefer'], where, p);
  const review: ReviewSettings = {};
  if (value.prefer !== undefined) {
    if (!Array.isArray(value.prefer) || value.prefer.some(id => !(AGENT_NAMES as readonly unknown[]).includes(id)) || new Set(value.prefer).size !== value.prefer.length) p.add(`${where}.prefer must be a list of distinct registered provider IDs`);
    else review.prefer = [...value.prefer] as AgentName[];
  }
  if (value.default !== undefined) {
    if (value.default === 'auto' || value.default === false) review.default = value.default;
    else p.add(`${where}.default must be auto or false`);
  }
  review.agent = parseEnumValue(value.agent, AGENT_NAMES, `${where}.agent`, p);
  review.effort = parseEnumValue(value.effort, EFFORTS, `${where}.effort`, p);
  if (value.model !== undefined) review.model = parseString(value.model, `${where}.model`, p);
  const template = value.prompt_template ?? value.template;
  if (template !== undefined) review.promptTemplate = parseString(template, `${where}.prompt_template`, p);
  if (value.rerun !== undefined) {
    if (typeof value.rerun === 'boolean') review.rerun = value.rerun;
    else p.add(`${where}.rerun must be boolean`);
  }
  return review;
}

function parseLayer(obj: Record<string, unknown>, where: string, p: Problems): Layer {
  const layer: Layer = {
    links: parseLinks(obj.links, `${where}.links`, p),
    env: parseEnv(obj.env, `${where}.env`, p),
    defaults: parseDefaults(obj.defaults, `${where}.defaults`, p),
  };
  if (typeof obj.guide === 'string') layer.guide = obj.guide;
  else if (obj.guide !== undefined && where !== 'config') p.add(`${where}.guide must be a path`);
  let worktreeRoot = parseString(obj.worktree_root, `${where}.worktree_root`, p);
  if (obj.worktrees !== undefined) {
    if (!isObject(obj.worktrees)) p.add(`${where}.worktrees must be a mapping`);
    else {
      checkKeys(obj.worktrees, ['root', 'mount'], `${where}.worktrees`, p);
      const root = parseString(obj.worktrees.root, `${where}.worktrees.root`, p);
      if (root && worktreeRoot) p.add(`${where}: use either worktree_root or worktrees.root`);
      worktreeRoot = root ?? worktreeRoot;
      const mount = parseString(obj.worktrees.mount, `${where}.worktrees.mount`, p);
      if (mount && !worktreeRoot) p.add(`${where}.worktrees.mount requires a worktree root in the same config`);
      if (mount) layer.worktreeMount = mount;
    }
  }
  const reports = parseReportPaths(obj.report, `${where}.report`, p);
  const report = reports[0];
  if (worktreeRoot) layer.worktreeRoot = worktreeRoot;
  if (report) layer.report = report;
  if (reports.length > 1) layer.reportAlt = reports.slice(1);
  if (isObject(obj.setup)) {
    checkKeys(obj.setup, where === 'config' ? ['commands', 'node_modules', 'timeout_s'] : ['commands', 'node_modules'], `${where}.setup`, p);
    if (obj.setup.commands !== undefined) layer.setup = parseSetup(obj.setup.commands, `${where}.setup.commands`, p);
    layer.nodeModules = parseEnumValue(obj.setup.node_modules, ['clone', 'off'] as const, `${where}.setup.node_modules`, p);
  } else if (obj.setup !== undefined && obj.setup !== null) layer.setup = parseSetup(obj.setup, `${where}.setup`, p);
  if (obj.close !== undefined) {
    if (!isObject(obj.close)) p.add(`${where}.close must be a mapping`);
    else {
      checkKeys(obj.close, ['cleanup'], `${where}.close`, p);
      if (obj.close.cleanup !== undefined) {
        const patterns = parseStringList(obj.close.cleanup, `${where}.close.cleanup`, p);
        for (const pattern of patterns) if (!pattern.trim() || /[\\\x00]/.test(pattern) || pattern.split('/').some(part => !part || part === '.' || part === '..' || part === '**' || part.toLowerCase() === '.git')) {
          p.add(`${where}.close.cleanup requires relative paths or single-component globs inside the worktree: ${JSON.stringify(pattern)}`);
        }
        layer.closeCleanup = patterns;
      }
    }
  }
  if (obj.review !== undefined) layer.review = parseReview(obj.review, `${where}.review`, p);
  return layer;
}

/** `model_matrix: {<class>: {<provider>: {model, effort}}}`: cells over MODEL-MATRIX v1.9 for known classes and providers. */
export function parseMatrixOverrides(value: unknown, p: Problems, where = 'config.model_matrix'): MatrixOverrides | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) { p.add(`${where} must be a mapping {<class>: {<provider>: {model, effort}}}`); return undefined; }
  const out: MatrixOverrides = {};
  for (const [cls, cells] of Object.entries(value)) {
    if (!classNames().includes(cls)) { p.add(`${where}.${cls}: unknown class (one of ${classNames().join(', ')})`); continue; }
    if (!isObject(cells)) { p.add(`${where}.${cls} must be a mapping of provider -> {model, effort}`); continue; }
    for (const [provider, cell] of Object.entries(cells)) {
      const at = `${where}.${cls}.${provider}`;
      if (!(PROVIDER_IDS as readonly string[]).includes(provider)) { p.add(`${at}: unknown provider (one of ${PROVIDER_IDS.join(', ')})`); continue; }
      if (!isObject(cell)) { p.add(`${at} must be {model: <id>, effort: <${EFFORTS.join('|')}>}`); continue; }
      checkKeys(cell, ['model', 'effort'], at, p);
      if (typeof cell.model !== 'string' || cell.model.trim() === '') { p.add(`${at}.model must be a non-empty string`); continue; }
      if (!(EFFORTS as readonly unknown[]).includes(cell.effort)) { p.add(`${at}.effort must be one of ${EFFORTS.join(', ')}`); continue; }
      (out[cls] ??= {})[provider as ProviderId] = { model: cell.model.trim(), effort: cell.effort as Effort };
    }
  }
  return out;
}

function parseAgentSettings(name: AgentName, v: unknown, where: string, p: Problems): AgentSettings {
  const settings: AgentSettings = defaultSettings(name);
  if (v === undefined || v === null) return settings;
  if (!isObject(v)) {
    p.add(`${where} must be a mapping`);
    return settings;
  }
  checkKeys(v, AGENT_KEYS, where, p);
  if (v.env !== undefined) settings.env = parseEnv(v.env, `${where}.env`, p);
  if (v.accepts_busy_prompt !== undefined) {
    if (typeof v.accepts_busy_prompt === 'boolean') settings.acceptsBusyPrompt = v.accepts_busy_prompt;
    else p.add(`${where}.accepts_busy_prompt must be boolean`);
  }
  if (v.flags !== undefined) settings.flags = parseStringList(v.flags, `${where}.flags`, p);
  if (v.effort_args !== undefined) settings.effortArgs = parseStringList(v.effort_args, `${where}.effort_args`, p);
  for (const [key, list] of [['flags', settings.flags], ['effort_args', settings.effortArgs]] as const) {
    const bad = findAutoAcceptFlag(list, name);
    if (bad) p.add(`${where}.${key}: "${bad}" enables auto-accept, which agentctl never allows`);
  }
  for (const [key, field] of [['ready_pattern', 'readyPattern'], ['trust_pattern', 'trustPattern'], ['dialog_pattern', 'dialogPattern'], ['working_pattern', 'workingPattern'], ['delivery_pattern', 'deliveryPattern'], ['question_pattern', 'questionPattern'], ['async_question_pattern', 'asyncQuestionPattern'], ['approval_pattern', 'approvalPattern']] as const) {
    const pattern = parseString(v[key], `${where}.${key}`, p);
    if (!pattern) continue;
    try {
      new RegExp(pattern, PATTERN_FLAGS);
      settings[field] = pattern;
    } catch (e) {
      p.add(`${where}.${key} is not a valid regular expression: ${errorMessage(e)}`);
    }
  }
  if (v.footer_patterns !== undefined) {
    const list = parseStringList(v.footer_patterns, `${where}.footer_patterns`, p);
    for (const [i, pattern] of list.entries()) {
      try {
        new RegExp(pattern, PATTERN_FLAGS);
      } catch (e) {
        p.add(`${where}.footer_patterns[${i}] is not a valid regular expression: ${errorMessage(e)}`);
      }
    }
    settings.footerPatterns = list;
  }
  if (v.limit_patterns !== undefined) {
    const list = parseStringList(v.limit_patterns, `${where}.limit_patterns`, p);
    for (const [i, pattern] of list.entries()) {
      try {
        new RegExp(pattern, PATTERN_FLAGS);
      } catch (e) {
        p.add(`${where}.limit_patterns[${i}] is not a valid regular expression: ${errorMessage(e)}`);
      }
    }
    settings.limitPatterns = list;
  }
  if (v.overload_patterns !== undefined) {
    settings.overloadPatterns = parseStringList(v.overload_patterns, `${where}.overload_patterns`, p);
    for (const pattern of settings.overloadPatterns) try { new RegExp(pattern, PATTERN_FLAGS); } catch { p.add(`${where}.overload_patterns: invalid regex`); }
  }
  if (v.background_patterns !== undefined) {
    const list = parseStringList(v.background_patterns, `${where}.background_patterns`, p);
    for (const [i, pattern] of list.entries()) {
      try {
        new RegExp(pattern, PATTERN_FLAGS);
      } catch (e) {
        p.add(`${where}.background_patterns[${i}] is not a valid regular expression: ${errorMessage(e)}`);
      }
    }
    settings.backgroundPatterns = list;
  }
  const key = parseString(v.interrupt_key, `${where}.interrupt_key`, p);
  if (key) settings.interruptKey = key;
  if (v.ready_timeout !== undefined) {
    if (typeof v.ready_timeout === 'number' && v.ready_timeout > 0) settings.readyTimeout = v.ready_timeout;
    else p.add(`${where}.ready_timeout must be a positive number of seconds`);
  }
  if (v.trust_timeout !== undefined) {
    if (typeof v.trust_timeout === 'number' && v.trust_timeout > 0) settings.trustTimeout = v.trust_timeout;
    else p.add(`${where}.trust_timeout must be a positive number of seconds`);
  }
  return settings;
}

export const DEFAULT_WATCH = { interval: 15, waitingAfter: 120, idleConfirmTicks: 2 };

/** `true` or absent: the default icons; `false`: none; a mapping: the default icons with those states replaced. */
function parseWindowIcons(v: unknown, p: Problems): GlobalConfig['watch']['windowIcons'] {
  const icons = { ...DEFAULT_WINDOW_ICONS };
  if (v === undefined || v === null || v === true) return icons;
  if (v === false) return null;
  const where = 'config.watch.window_icons';
  if (!isObject(v)) {
    p.add(`${where} must be true, false or a mapping like {working: "⚙", report-ready: "✓"}`);
    return icons;
  }
  checkKeys(v, [...TASK_STATES, 'report-candidate'], where, p); // Accept the obsolete icon key from older configs; candidates are now a flag.
  for (const state of TASK_STATES) {
    const icon = v[state];
    if (icon === undefined) continue;
    if (typeof icon === 'string' && icon.trim() !== '' && !/[\p{Cc}]/u.test(icon)) icons[state] = icon.trim();
    else p.add(`${where}.${state} must be a short text without control characters`);
  }
  return icons;
}

function parseWatch(v: unknown, p: Problems): GlobalConfig['watch'] {
  const watch: GlobalConfig['watch'] = { ...DEFAULT_WATCH, windowIcons: { ...DEFAULT_WINDOW_ICONS }, statusLine: true };
  if (v === undefined || v === null) return watch;
  if (!isObject(v)) {
    p.add('config.watch must be a mapping like {interval: 15, waiting_after: 120}');
    return watch;
  }
  checkKeys(v, WATCH_KEYS, 'config.watch', p);
  if (v.idle_confirm_ticks !== undefined) {
    if (Number.isInteger(v.idle_confirm_ticks) && Number(v.idle_confirm_ticks) >= 1) watch.idleConfirmTicks = Number(v.idle_confirm_ticks);
    else p.add('config.watch.idle_confirm_ticks must be a positive integer');
  }
  watch.windowIcons = parseWindowIcons(v.window_icons, p);
  if (v.status_line !== undefined) {
    if (typeof v.status_line === 'boolean') watch.statusLine = v.status_line;
    else p.add('config.watch.status_line must be true or false');
  }
  if (v.native_state !== undefined) {
    if (typeof v.native_state === 'boolean') watch.nativeState = v.native_state;
    else p.add('config.watch.native_state must be true or false');
  }
  if (v.archive_after_h !== undefined) {
    if (typeof v.archive_after_h === 'number' && Number.isFinite(v.archive_after_h) && v.archive_after_h >= 0) watch.archiveAfterH = v.archive_after_h;
    else p.add('config.watch.archive_after_h must be hours >= 0 (0 turns automatic archiving off)');
  }
  for (const [key, field] of [['interval', 'interval'], ['waiting_after', 'waitingAfter'], ['stale_alarm_s', 'staleAlarmS'], ['degraded_alarm_min', 'degradedAlarmMin']] as const) {
    if (v[key] === undefined) continue;
    if (typeof v[key] === 'number' && v[key] > 0) watch[field] = v[key];
    else p.add(`config.watch.${key} must be a positive number of ${key.endsWith('_min') ? 'minutes' : 'seconds'}`);
  }
  return watch;
}

function parseNotify(v: unknown, p: Problems): NotifySettings {
  const notify: NotifySettings = { attentionAfterMin: 15, backend: 'auto', events: true, turnEnd: true, mcpWrites: 'summary', mcpWritesIntervalS: 60 };
  if (v === undefined || v === null) return notify;
  if (!isObject(v)) {
    p.add('config.notify must be a mapping like {terminal_app: com.apple.Terminal, verdict_pattern: "^Verdict:"}');
    return notify;
  }
  checkKeys(v, NOTIFY_KEYS, 'config.notify', p);
  if (v.attention_after_min !== undefined) {
    if (typeof v.attention_after_min === 'number' && Number.isFinite(v.attention_after_min) && v.attention_after_min > 0) notify.attentionAfterMin = v.attention_after_min;
    else p.add('config.notify.attention_after_min must be positive minutes');
  }
  notify.mcpWrites = parseEnumValue(v.mcp_writes, ['all', 'summary', 'off'] as const, 'config.notify.mcp_writes', p) ?? 'summary';
  if (v.mcp_writes_interval_s !== undefined) {
    if (typeof v.mcp_writes_interval_s === 'number' && Number.isFinite(v.mcp_writes_interval_s) && v.mcp_writes_interval_s > 0) notify.mcpWritesIntervalS = v.mcp_writes_interval_s;
    else p.add('config.notify.mcp_writes_interval_s must be positive seconds');
  }
  notify.backend = parseEnumValue(v.backend, NOTIFY_BACKENDS, 'config.notify.backend', p) ?? 'auto';
  for (const [key, field] of [['events', 'events'], ['turn_end', 'turnEnd']] as const) {
    if (v[key] === undefined) continue;
    if (typeof v[key] === 'boolean') notify[field] = v[key];
    else p.add(`config.notify.${key} must be true or false`);
  }
  const app = parseString(v.terminal_app, 'config.notify.terminal_app', p);
  if (app) notify.terminalApp = app;
  const pattern = parseString(v.verdict_pattern, 'config.notify.verdict_pattern', p);
  if (pattern) {
    try {
      new RegExp(pattern, PATTERN_FLAGS);
      notify.verdictPattern = pattern;
    } catch (e) {
      p.add(`config.notify.verdict_pattern is not a valid regular expression: ${errorMessage(e)}`);
    }
  }
  if (v.ntfy !== undefined && v.ntfy !== null) notify.ntfy = parseNtfy(v.ntfy, p);
  return notify;
}

function parseHttpUrl(v: unknown, where: string, p: Problems): string | undefined {
  const s = parseString(v, where, p);
  if (s === undefined) return undefined;
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return s;
  } catch {
    // reported below
  }
  p.add(`${where} must be an http:// or https:// URL`);
  return undefined;
}

function parseNtfy(v: unknown, p: Problems): NtfySettings {
  const where = 'config.notify.ntfy';
  const ntfy: NtfySettings = { server: DEFAULT_NTFY_SERVER, events: [...PHONE_EVENTS], priority: { ...DEFAULT_NTFY_PRIORITY }, includeVerdict: true, includeQuestion: false, always: false };
  if (!isObject(v)) {
    p.add(`${where} must be a mapping like {topic: agentctl-3f9c…, server: https://ntfy.sh}`);
    return ntfy;
  }
  checkKeys(v, NTFY_KEYS, where, p);
  const server = parseHttpUrl(v.server, `${where}.server`, p);
  if (server) ntfy.server = server.replace(/\/+$/, '');
  const topic = parseString(v.topic, `${where}.topic`, p);
  if (topic) {
    if (/^[A-Za-z0-9_-]{1,64}$/.test(topic)) ntfy.topic = topic;
    else p.add(`${where}.topic may have letters, digits, "_" and "-" only (at most 64)`);
  }
  const token = parseString(v.token, `${where}.token`, p);
  if (token) ntfy.token = token;
  if (v.events !== undefined && v.events !== null) {
    const list = parseStringList(v.events, `${where}.events`, p);
    const bad = list.filter((e) => !(PHONE_EVENTS as readonly string[]).includes(e));
    if (bad.length > 0) p.add(`${where}.events: unknown ${bad.join(', ')} (allowed: ${PHONE_EVENTS.join(', ')})`);
    else ntfy.events = list as PhoneEvent[];
  }
  if (v.priority !== undefined && v.priority !== null) {
    if (!isObject(v.priority)) p.add(`${where}.priority must be a mapping like {report-ready: low}`);
    else {
      checkKeys(v.priority, [...PHONE_EVENTS], `${where}.priority`, p);
      for (const event of PHONE_EVENTS) {
        const level = parseEnumValue(v.priority[event], NTFY_PRIORITIES, `${where}.priority.${event}`, p);
        if (level) ntfy.priority[event] = level;
      }
    }
  }
  for (const [key, field] of [['include_verdict', 'includeVerdict'], ['include_question', 'includeQuestion'], ['always', 'always']] as const) {
    if (v[key] === undefined) continue;
    if (typeof v[key] === 'boolean') ntfy[field] = v[key];
    else p.add(`${where}.${key} must be true or false`);
  }
  const click = parseHttpUrl(v.click_url, `${where}.click_url`, p);
  if (click) ntfy.clickUrl = click;
  return ntfy;
}

function parseAway(v: unknown, p: Problems): AwaySettings {
  const away: AwaySettings = { autoIdle: null };
  if (v === undefined || v === null) return away;
  if (!isObject(v)) {
    p.add('config.away must be a mapping like {auto_idle: 15}');
    return away;
  }
  checkKeys(v, AWAY_KEYS, 'config.away', p);
  if (v.auto_idle !== undefined && v.auto_idle !== null) {
    if (typeof v.auto_idle === 'number' && v.auto_idle > 0) away.autoIdle = v.auto_idle;
    else p.add('config.away.auto_idle must be a positive number of minutes');
  }
  return away;
}

function parseManager(v: unknown, p: Problems): ManagerSettings {
  const manager: ManagerSettings = { project: null, name: DEFAULT_MANAGER_NAME, model: 'sonnet', effort: 'medium', guide: null, autostart: false };
  if (v === undefined || v === null) return manager;
  if (!isObject(v)) {
    p.add('config.manager must be a mapping like {project: ~/src/sample-app, model: sonnet}');
    return manager;
  }
  checkKeys(v, MANAGER_KEYS, 'config.manager', p);
  const project = parseString(v.project, 'config.manager.project', p);
  if (project) manager.project = resolvePath(project);
  const name = parseString(v.name, 'config.manager.name', p);
  if (name) {
    if (/[\r\n]/.test(name) || name.length > 80) p.add('config.manager.name must be one line of at most 80 characters');
    else manager.name = name.trim();
  }
  const model = parseString(v.model, 'config.manager.model', p);
  if (model) manager.model = model;
  const effort = parseEnumValue(v.effort, EFFORTS, 'config.manager.effort', p);
  if (effort) manager.effort = effort;
  const guide = parseString(v.guide, 'config.manager.guide', p);
  if (guide) manager.guide = resolvePath(guide);
  if (v.autostart !== undefined && v.autostart !== null) {
    if (typeof v.autostart === 'boolean') manager.autostart = v.autostart;
    else p.add('config.manager.autostart must be true or false');
  }
  return manager;
}

function parseBoard(v: unknown, p: Problems): BoardSettings {
  const board: BoardSettings = { pulledCollapseAfter: 0, pulledAutoCloseAfter: null, autoHidePulledDead: true, mouse: true, returnKey: 'F12', selection: {}, modelVersions: {}, windowTitle: true, cohortsRecent: 10 };
  if (v === undefined || v === null) return board;
  if (!isObject(v)) {
    p.add('config.board must be a mapping like {auto_hide_pulled_dead: true, mouse: true, return_key: F12}');
    return board;
  }
  checkKeys(v, BOARD_KEYS, 'config.board', p);
  if (v.model_versions !== undefined) {
    if (isObject(v.model_versions) && Object.entries(v.model_versions).every(([k, n]) => /^[a-z0-9._-]+$/i.test(k) && typeof n === 'string' && /^\d+(?:\.\d+)*$/.test(n))) board.modelVersions = Object.fromEntries(Object.entries(v.model_versions).map(([k, n]) => [k.toLowerCase(), n as string]));
    else p.add('config.board.model_versions must map model aliases to quoted numeric versions, e.g. {sonnet: "5.5"}');
  }
  if (v.list_width !== undefined) {
    if ((typeof v.list_width === 'number' && Number.isInteger(v.list_width) && v.list_width >= 64) || (typeof v.list_width === 'string' && /^(?:[1-9]\d?|100)%$/.test(v.list_width))) board.listWidth = v.list_width;
    else p.add('config.board.list_width must be an integer >= 64 columns or a percentage such as "45%"');
  }
  if (v.window_title !== undefined) {
    if (typeof v.window_title === 'boolean') board.windowTitle = v.window_title;
    else p.add('config.board.window_title must be true or false');
  }
  if (v.cohorts_recent !== undefined) {
    if (typeof v.cohorts_recent === 'number' && Number.isInteger(v.cohorts_recent) && v.cohorts_recent >= 1) board.cohortsRecent = v.cohorts_recent;
    else p.add('config.board.cohorts_recent must be a positive integer');
  }
  if (v.mouse !== undefined) {
    if (typeof v.mouse === 'boolean') board.mouse = v.mouse;
    else p.add('config.board.mouse must be true or false');
  }
  if (v.return_key !== undefined) {
    if (v.return_key === false || v.return_key === null) board.returnKey = null;
    else if (typeof v.return_key === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,19}$/.test(v.return_key)) board.returnKey = v.return_key;
    else p.add('config.board.return_key must be a tmux key name without a prefix like F12, M-b or C-Space, or false for none');
  }
  for (const [key, field] of [['pulled_collapse_after', 'pulledCollapseAfter'], ['pulled_auto_close_after', 'pulledAutoCloseAfter']] as const) {
    const value = v[key];
    if (value === undefined) continue;
    if (key === 'pulled_auto_close_after' && (value === false || value === null)) board.pulledAutoCloseAfter = null;
    else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) board[field] = value;
    else p.add(`config.board.${key} must be a non-negative number${key === 'pulled_auto_close_after' ? ' or false' : ''}`);
  }
  if (v.auto_hide_pulled_dead !== undefined) {
    if (typeof v.auto_hide_pulled_dead === 'boolean') board.autoHidePulledDead = v.auto_hide_pulled_dead;
    else p.add('config.board.auto_hide_pulled_dead must be true or false');
  }
  if (v.selected_color !== undefined) {
    const colors = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'gray', 'grey', 'blackBright', 'redBright', 'greenBright', 'yellowBright', 'blueBright', 'magentaBright', 'cyanBright', 'whiteBright'];
    if (typeof v.selected_color !== 'string' || !colors.includes(v.selected_color)) p.add(`config.board.selected_color must be an Ink color name (${colors.join(', ')})`);
  }
  if (v.selection !== undefined) {
    const selection = v.selection;
    if (!isObject(selection)) p.add('config.board.selection must be a mapping');
    else {
      checkKeys(selection, ['bg', 'fg', 'bold', 'style'], 'config.board.selection', p);
      for (const key of ['bg', 'fg'] as const) {
        const value = selection[key];
        if (value === undefined) continue;
        if ((typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255) ||
            (typeof value === 'string' && /^#[\da-f]{6}$/i.test(value))) board.selection[key] = value;
        else p.add(`config.board.selection.${key} must be a quoted #RRGGBB color or an integer from 0 to 255`);
      }
      if (selection.bold !== undefined) {
        if (typeof selection.bold === 'boolean') board.selection.bold = selection.bold;
        else p.add('config.board.selection.bold must be true or false');
      }
      if (selection.style !== undefined) {
        if (selection.style === 'bar' || selection.style === 'reverse') board.selection.style = selection.style;
        else p.add('config.board.selection.style must be bar or reverse');
      }
    }
  }
  return board;
}

/**
 * The `mcp` section is read leniently: a problem in it must not take the whole server down (a config written for another version
 * of agentctl names tools this one does not know). The offending entry is ignored and said so in `warnings`.
 */
function parseMcp(v: unknown): McpSettings {
  const mcp: McpSettings = { gcScope: 'all', maxResponseKb: 8, allow: [], allowRmWorktree: false, warnings: [] };
  if (v === undefined || v === null) return mcp;
  if (!isObject(v)) {
    mcp.warnings.push(`config.mcp must be a mapping like {allow: [${MCP_WRITE_TOOLS.join(', ')}]}: ignored, writing is off`);
    return mcp;
  }
  const q = new Problems();
  checkKeys(v, MCP_KEYS, 'config.mcp', q);
  if (v.gc_scope !== undefined) mcp.gcScope = parseEnumValue(v.gc_scope, ['owner', 'own-cohort', 'all'] as const, 'config.mcp.gc_scope', q) ?? 'owner';
  if (v.client !== undefined) { if (typeof v.client === 'string' && v.client.trim()) mcp.client = v.client.trim(); else q.add('config.mcp.client must be nonempty text'); }
  if (v.max_response_kb !== undefined) {
    if (typeof v.max_response_kb === 'number' && Number.isFinite(v.max_response_kb) && v.max_response_kb >= 1 && v.max_response_kb <= 1024) mcp.maxResponseKb = v.max_response_kb;
    else q.add('config.mcp.max_response_kb must be between 1 and 1024');
  }
  if (v.response_budget_s !== undefined) {
    if (typeof v.response_budget_s === 'number' && Number.isFinite(v.response_budget_s) && v.response_budget_s > 0 && v.response_budget_s <= 50) mcp.responseBudgetS = v.response_budget_s;
    else q.add('config.mcp.response_budget_s must be greater than 0 and at most 50');
  }
  const allow = parseStringList(v.allow, 'config.mcp.allow', q);
  for (const name of allow) {
    if (MCP_ALLOW_GROUPS[name]) {
      for (const tool of MCP_ALLOW_GROUPS[name]) if (!mcp.allow.includes(tool)) mcp.allow.push(tool);
    } else if (!([...MCP_WRITE_TOOLS, ...MCP_EXTRA_PERMISSIONS] as readonly string[]).includes(name)) mcp.warnings.push(`config.mcp.allow: "${name}" is not a write tool of this version, ignored (allowed: ${MCP_WRITE_TOOLS.join(', ')}; groups: ${Object.keys(MCP_ALLOW_GROUPS).join(', ')})`);
    else if (!mcp.allow.includes(name as McpPermission)) mcp.allow.push(name as McpPermission);
  }
  if (v.allow_rm_worktree !== undefined) {
    if (typeof v.allow_rm_worktree === 'boolean') mcp.allowRmWorktree = v.allow_rm_worktree;
    else q.add('config.mcp.allow_rm_worktree must be true or false');
  }
  mcp.warnings.push(...q.items.map((item) => `${item}: ignored`));
  return mcp;
}

function parseQueue(v: unknown, p: Problems): QueueSettings {
  const queue: QueueSettings = { enabled: true, holdOnLoad: false, parallelStarts: 2, maxParallelSetups: 2 };
  if (v === undefined || v === null) return queue;
  if (!isObject(v)) {
    p.add('config.queue must be a mapping like {enabled: true, parallel_starts: 2}');
    return queue;
  }
  checkKeys(v, QUEUE_KEYS, 'config.queue', p);
  if (v.enabled !== undefined) {
    if (typeof v.enabled === 'boolean') queue.enabled = v.enabled;
    else p.add('config.queue.enabled must be true or false');
  }
  if (v.hold_on_load !== undefined) {
    if (typeof v.hold_on_load === 'boolean') queue.holdOnLoad = v.hold_on_load;
    else p.add('config.queue.hold_on_load must be true or false');
  }
  if (v.parallel_starts !== undefined) {
    if (typeof v.parallel_starts === 'number' && Number.isInteger(v.parallel_starts) && v.parallel_starts > 0) queue.parallelStarts = v.parallel_starts;
    else p.add('config.queue.parallel_starts must be a positive integer');
  }
  if (v.max_parallel_setups !== undefined) {
    if (typeof v.max_parallel_setups === 'number' && Number.isInteger(v.max_parallel_setups) && v.max_parallel_setups > 0) queue.maxParallelSetups = v.max_parallel_setups;
    else p.add('config.queue.max_parallel_setups must be a positive integer');
  }
  return queue;
}

function parseCancel(v: unknown, p: Problems): CancelSettings {
  const cancel: CancelSettings = { grace: 5 };
  if (v === undefined || v === null) return cancel;
  if (!isObject(v)) {
    p.add('config.cancel must be a mapping like {grace: 5}');
    return cancel;
  }
  checkKeys(v, CANCEL_KEYS, 'config.cancel', p);
  if (v.grace !== undefined) {
    if (typeof v.grace === 'number' && v.grace >= 0 && Number.isFinite(v.grace)) cancel.grace = v.grace;
    else p.add('config.cancel.grace must be a number of seconds, 0 or more');
  }
  return cancel;
}

/** A percentage for both providers (`80`) or per provider (`{claude: 80, codex: 70}`); undefined when it is not one (the problem is added). */
function parsePercent(v: unknown, where: string, p: Problems, fallback: Partial<Record<AgentName, number>>, ids: readonly ProviderId[]): Partial<Record<AgentName, number>> {
  const ok = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0 && x <= 100;
  if (ok(v)) return perProvider(ids, () => v);
  if (isObject(v)) {
    checkKeys(v, [...AGENT_NAMES], where, p);
    const out = { ...fallback };
    for (const name of ids) {
      if (v[name] === undefined) continue;
      if (ok(v[name])) out[name] = v[name];
      else p.add(`${where}.${name} must be a percentage above 0 and up to 100`);
    }
    return out;
  }
  p.add(`${where} must be a percentage like 80, or per provider like {claude: 80, codex: 70}`);
  return fallback;
}

function parseUsage(v: unknown, p: Problems, ids: readonly ProviderId[]): UsageSettings {
  const usage: UsageSettings = { warn: perProvider(ids, () => 80), critical: perProvider(ids, () => 95), queueHold: {}, statusLine: true, claudeTap: true, claudeDir: null, codexDir: null };
  if (v === undefined || v === null) return usage;
  if (!isObject(v)) {
    p.add('config.usage must be a mapping like {warn: 80, critical: 95}');
    return usage;
  }
  checkKeys(v, USAGE_KEYS, 'config.usage', p);
  if (v.warn !== undefined) Object.assign(usage.warn, parsePercent(v.warn, 'config.usage.warn', p, usage.warn, ids));
  if (v.critical !== undefined) Object.assign(usage.critical, parsePercent(v.critical, 'config.usage.critical', p, usage.critical, ids));
  for (const name of ids) if (providerValue(usage.critical, name) < providerValue(usage.warn, name)) p.add(`config.usage: critical (${providerValue(usage.critical, name)}) for ${name} is below warn (${providerValue(usage.warn, name)})`);
  if (v.queue_hold !== undefined && v.queue_hold !== false) usage.queueHold = parsePercent(v.queue_hold, 'config.usage.queue_hold', p, {}, ids);
  for (const [key, field] of [['status_line', 'statusLine'], ['claude_tap', 'claudeTap']] as const) {
    if (v[key] === undefined) continue;
    if (typeof v[key] === 'boolean') usage[field] = v[key];
    else p.add(`config.usage.${key} must be true or false`);
  }
  for (const id of PROVIDER_IDS) {
    const key = `${id}_dir`;
    const field = `${id}Dir` as 'claudeDir' | 'codexDir' | 'kimiDir' | 'glmDir' | 'agyDir';
    const dir = parseString(v[key], `config.usage.${key}`, p);
    if (dir) usage[field] = resolvePath(dir);
  }
  return usage;
}

function parseCollisions(v: unknown, p: Problems): CollisionSettings {
  const collisions: CollisionSettings = { enabled: true, interval: 300, notify: true, ignore: [] };
  if (v === undefined || v === null) return collisions;
  if (!isObject(v)) {
    p.add('config.collisions must be a mapping like {interval: 300, ignore: ["**/package-lock.json"]}');
    return collisions;
  }
  checkKeys(v, COLLISION_KEYS, 'config.collisions', p);
  for (const key of ['enabled', 'notify'] as const) {
    if (v[key] === undefined) continue;
    if (typeof v[key] === 'boolean') collisions[key] = v[key];
    else p.add(`config.collisions.${key} must be true or false`);
  }
  if (v.interval !== undefined) {
    if (typeof v.interval === 'number' && v.interval > 0) collisions.interval = v.interval;
    else p.add('config.collisions.interval must be a positive number of seconds');
  }
  if (v.ignore !== undefined) collisions.ignore = parseStringList(v.ignore, 'config.collisions.ignore', p);
  return collisions;
}

function readYamlFile(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new AgentctlError(`Cannot read ${file}: ${errorMessage(e)}`);
  }
  try {
    return YAML.parse(text) ?? {};
  } catch (e) {
    throw new AgentctlError(`Cannot parse ${file}: ${errorMessage(e)}`, 'Fix the YAML syntax and try again.');
  }
}

/** Directory of the global config; AGENTCTL_HOME overrides ~/.agentctl. */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENTCTL_HOME ? resolvePath(env.AGENTCTL_HOME) : path.join(os.homedir(), '.agentctl');
}

function parseAutoGc(raw: unknown, disk: { warnGb: number; minFreeStartGb: number }, p: Problems): AutoGcSettings {
  const where = 'config.disk.auto_gc';
  const value = isObject(raw) ? raw : {};
  if (raw !== undefined && !isObject(raw)) p.add(`${where} must be a mapping`);
  checkKeys(value, ['enabled', 'dry_run', 'trigger_free_gb', 'target_free_gb', 'older_than', 'categories', 'max_per_run_gb', 'cohorts_exclude', 'max_run_s', 'report_every', 'ignored_ok'], where, p);
  const bool = (key: string) => {
    const v = value[key];
    if (v !== undefined && typeof v !== 'boolean') p.add(`${where}.${key} must be a boolean`);
    return v === true;
  };
  const number = (key: string, fallback: number) => {
    const v = value[key];
    if (v === undefined) return fallback;
    if (typeof v === 'number' && Number.isFinite(v * 1024 ** 3) && v > 0) return v;
    p.add(`${where}.${key} must be positive`);
    return fallback;
  };
  const triggerFreeGb = number('trigger_free_gb', disk.warnGb);
  const targetFreeGb = number('target_free_gb', Math.max(triggerFreeGb, disk.warnGb, disk.minFreeStartGb));
  if (targetFreeGb < triggerFreeGb) p.add(`${where}.target_free_gb must be at least trigger_free_gb`);
  const olderThan = value.older_than === undefined ? '2d' : typeof value.older_than === 'string' ? value.older_than : '';
  try { if (!Number.isFinite(parseAge(olderThan))) throw new Error(); }
  catch { p.add(`${where}.older_than must be a positive duration, for example 2d`); }
  const reportEvery = value.report_every === undefined ? '12h' : typeof value.report_every === 'string' ? value.report_every : '';
  try { if (!Number.isFinite(parseAge(reportEvery))) throw new Error(); }
  catch { p.add(`${where}.report_every must be a positive duration, for example 12h`); }
  const categories = value.categories === undefined ? [...AUTO_GC_CATEGORIES] :
    parseStringList(value.categories, `${where}.categories`, p);
  if (categories.some(category => !(AUTO_GC_CATEGORIES as readonly string[]).includes(category))) p.add(`${where}.categories must contain only ${AUTO_GC_CATEGORIES.join(', ')}`);
  if (new Set(categories).size !== categories.length) p.add(`${where}.categories must be distinct`);
  const ignoredOk = value.ignored_ok === undefined ? [...AUTO_GC_IGNORED_OK] : parseStringList(value.ignored_ok, `${where}.ignored_ok`, p);
  for (const entry of ignoredOk) {
    const clean = entry.replace(/\/+$/, '');
    if (!clean || path.isAbsolute(clean) || clean.split('/').some(part => part === '..' || part === '.' || part === '') || /[*?[\]]/.test(clean)) p.add(`${where}.ignored_ok entries must be relative paths without wildcards or "..", got ${JSON.stringify(entry)}`);
  }
  return { enabled: bool('enabled'), dryRun: bool('dry_run'), triggerFreeGb, targetFreeGb, olderThan,
    categories: categories as AutoGcCategory[], maxPerRunGb: number('max_per_run_gb', 50),
    cohortsExclude: parseStringList(value.cohorts_exclude, `${where}.cohorts_exclude`, p), maxRunS: number('max_run_s', 300), reportEvery, ignoredOk: ignoredOk.map(entry => entry.replace(/\/+$/, '')) };
}

export function loadGlobalConfig(dir: string = configDir(), now = Date.now(), text?: string): GlobalConfig {
  const file = path.join(dir, 'config.yaml');
  const exists = text !== undefined || fs.existsSync(file);
  const raw = text !== undefined ? YAML.parse(text) ?? {} : exists ? readYamlFile(file) : {};
  const p = new Problems();
  if (!isObject(raw)) throw new AgentctlError(`${file}: the top level must be a mapping`);
  checkKeys(raw, GLOBAL_KEYS, 'config', p);
  const layer = parseLayer(raw, 'config', p);
  const providers = parseProviders(raw.providers, p);

  let providersConfig: GlobalConfig['providersConfig'];
  if (raw.providers_config !== undefined && raw.providers_config !== null) {
    if (!isObject(raw.providers_config)) p.add('config.providers_config must be a mapping');
    else {
      checkKeys(raw.providers_config, [...PROVIDER_IDS], 'config.providers_config', p);
      providersConfig = {};
      for (const agent of PROVIDER_IDS) {
        const value = raw.providers_config[agent], where = `config.providers_config.${agent}`;
        if (value === undefined) continue;
        if (!isObject(value)) {p.add(`${where} must be a mapping`); continue;}
        checkKeys(value, agent === 'agy' ? ['peak', 'peak_policy', 'ready_timeout_s', 'enforce_matrix', 'banned_models', 'prompt_preamble', 'models'] : agent === 'glm' ? ['command', 'env', 'peak', 'peak_policy', 'ready_timeout_s', 'enforce_matrix', 'banned_models', 'allowed_speeds', 'prompt_preamble'] : agent === 'codex' ? ['peak', 'peak_policy', 'ready_timeout_s', 'enforce_matrix', 'banned_models', 'allowed_speeds', 'prompt_preamble', 'hooks'] : ['peak', 'peak_policy', 'ready_timeout_s', 'enforce_matrix', 'banned_models', 'allowed_speeds', 'prompt_preamble'], where, p);
        const settings: ProviderSettings = {};
        if (agent === 'codex' && value.hooks !== undefined) {
          if (typeof value.hooks === 'boolean') settings.hooks = value.hooks;
          else p.add(`${where}.hooks must be true or false`);
        }
        if (value.enforce_matrix !== undefined) {
          if (typeof value.enforce_matrix === 'boolean') settings.enforceMatrix = value.enforce_matrix;
          else p.add(`${where}.enforce_matrix must be true or false`);
        }
        if (value.banned_models !== undefined) {
          if (Array.isArray(value.banned_models) && value.banned_models.every((g) => typeof g === 'string' && /^[A-Za-z0-9._:/*?-]+$/.test(g))) settings.bannedModels = value.banned_models as string[];
          else p.add(`${where}.banned_models must be a list of model-ID globs (letters, digits, . _ : / - and the wildcards * ?), e.g. ["gpt-6.2-*"]`);
        }
        if (value.allowed_speeds !== undefined) {
          if (Array.isArray(value.allowed_speeds) && value.allowed_speeds.length > 0 && value.allowed_speeds.every((s) => typeof s === 'string' && (KNOWN_SPEEDS as readonly string[]).includes(s))) settings.allowedSpeeds = value.allowed_speeds as string[];
          else p.add(`${where}.allowed_speeds must be a non-empty list of ${KNOWN_SPEEDS.join(', ')}, e.g. [standard]`);
        }
        if (value.prompt_preamble !== undefined) {
          if (typeof value.prompt_preamble === 'string' && value.prompt_preamble.length <= 2000) settings.promptPreamble = value.prompt_preamble;
          else p.add(`${where}.prompt_preamble must be text of at most 2000 characters ("" switches the preamble off)`);
        }
        if (value.ready_timeout_s !== undefined) {
          if (typeof value.ready_timeout_s === 'number' && Number.isFinite(value.ready_timeout_s) && value.ready_timeout_s > 0) settings.readyTimeoutS = value.ready_timeout_s;
          else p.add(`${where}.ready_timeout_s must be a positive number of seconds`);
        }
        if (agent === 'agy' && value.models !== undefined) {
          if (!isObject(value.models)) p.add(`${where}.models must be a mapping like {neon: false}`);
          else {
            checkKeys(value.models, ['neon'], `${where}.models`, p);
            if (value.models.neon !== undefined && typeof value.models.neon !== 'boolean') p.add(`${where}.models.neon must be true or false`);
            else settings.models = { neon: value.models.neon === true };
          }
        }
        if (agent === 'glm') {
          const command = parseString(value.command, `${where}.command`, p);
          if (command) {
            if (/\s/.test(command.trim())) p.add(`${where}.command must be one executable name or path, without arguments`);
            else settings.command = command;
          }
          if (value.env !== undefined) {
            settings.env = parseEnv(value.env, `${where}.env`, p);
            for (const name of ANTHROPIC_SECRET_ENV) if (name in settings.env) p.add(`${where}.env.${name}: the Z.ai endpoint and token come only from the claude-glm wrapper; agentctl never sets ${name}`);
          }
        }
        settings.peakPolicy = parseEnumValue(value.peak_policy, ['hold', 'short_only'] as const, `${where}.peak_policy`, p) ?? 'hold';
        if (value.peak !== undefined) {
          if (!Array.isArray(value.peak)) p.add(`${where}.peak must be an array`);
          else {
            settings.peak = [];
            for (const entry of value.peak) {
              if (!isObject(entry)) {p.add(`${where}.peak entries must be mappings`); continue;}
              checkKeys(entry, ['days', 'from', 'to', 'tz'], `${where}.peak`, p);
              if (!peakDays(entry.days)) p.add(`${where}.peak.days must use mon-sun names or ranges (mon-fri)`);
              if (![entry.from, entry.to].every(v => typeof v === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v)) || entry.from === entry.to) p.add(`${where}.peak from/to must be distinct HH:MM times`);
              try {if (typeof entry.tz !== 'string') throw new Error(); new Intl.DateTimeFormat('en', {timeZone: entry.tz});} catch {p.add(`${where}.peak.tz must be an IANA time zone`);}
              settings.peak.push(entry as unknown as PeakWindow);
            }
          }
        }
        providersConfig[agent] = settings;
      }
    }
  }
  const modelMatrix = parseMatrixOverrides(raw.model_matrix, p);
  // A model_matrix cell that names a banned model contradicts the ban: refused here, never silently replaced.
  for (const [cls, cells] of Object.entries(modelMatrix ?? {})) for (const [agent, cell] of Object.entries(cells) as [ProviderId, { model: string }][]) {
    const glob = bannedBy(cell.model, bannedModelsOf({ providersConfig }, agent));
    if (glob) p.add(`config.model_matrix.${cls}.${agent}: ${cell.model} is banned (providers_config.${agent}.banned_models: ${glob})`);
  }
  let startFailure: GlobalConfig['startFailure'];
  if (raw.start_failure !== undefined && raw.start_failure !== null) {
    if (!isObject(raw.start_failure)) p.add('config.start_failure must be a mapping like {keep_window: true}');
    else {
      checkKeys(raw.start_failure, ['keep_window'], 'config.start_failure', p);
      if (raw.start_failure.keep_window !== undefined) {
        if (typeof raw.start_failure.keep_window === 'boolean') startFailure = { keepWindow: raw.start_failure.keep_window };
        else p.add('config.start_failure.keep_window must be a boolean');
      }
    }
  }

  const launch = { graceS: 120 };
  if (raw.launch !== undefined) {
    if (!isObject(raw.launch)) p.add('config.launch must be a mapping');
    else {
      checkKeys(raw.launch, ['grace_s'], 'config.launch', p);
      if (raw.launch.grace_s !== undefined) {
        if (typeof raw.launch.grace_s === 'number' && Number.isFinite(raw.launch.grace_s) && raw.launch.grace_s >= 0) launch.graceS = raw.launch.grace_s;
        else p.add('config.launch.grace_s must be a nonnegative number');
      }
    }
  }
  const cache = parseString(raw.cache, 'config.cache', p) ?? '~/Projects/cache';
  const stateDir = parseString(raw.state_dir, 'config.state_dir', p) ?? path.join(dir, 'tasks');
  const session = parseString(raw.session, 'config.session', p) ?? 'agentctl';
  if (!/^[A-Za-z0-9_-]+$/.test(session)) p.add('config.session may only contain letters, digits, "_" and "-"');

  let ui: GlobalConfig['ui'];
  if (raw.ui !== undefined) {
    if (!isObject(raw.ui)) p.add('config.ui must be a mapping');
    else {
      checkKeys(raw.ui, ['instance_name'], 'config.ui', p);
      const instanceName = parseString(raw.ui.instance_name, 'config.ui.instance_name', p);
      if (instanceName !== undefined && !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(instanceName)) p.add('config.ui.instance_name must be 1–64 letters, digits, spaces, dots, underscores or hyphens');
      ui = instanceName === undefined ? {} : { instanceName };
    }
  }

  let tmux: GlobalConfig['tmux'];
  if (raw.tmux !== undefined) {
    if (!isObject(raw.tmux)) p.add('config.tmux must be a mapping');
    else {
      checkKeys(raw.tmux, ['socket'], 'config.tmux', p);
      const socket = parseString(raw.tmux.socket, 'config.tmux.socket', p);
      if (socket !== undefined && !/^[A-Za-z0-9_-]+$/.test(socket)) p.add('config.tmux.socket may only contain letters, digits, "_" and "-"');
      tmux = socket === undefined ? {} : { socket };
    }
  }

  const limits: GlobalConfig['limits'] = {};
  let countExternal = false;
  let countReportReady = false;
  let reportReadyGraceM: number | null = 30;
  const preview = { ttlS: 600 };
  if (raw.preview !== undefined) {
    if (!isObject(raw.preview)) p.add("config.preview must be a mapping");
    else {
      checkKeys(raw.preview, ["ttl_s"], "config.preview", p);
      if (raw.preview.ttl_s !== undefined) {
        if (typeof raw.preview.ttl_s === "number" && Number.isFinite(raw.preview.ttl_s) && raw.preview.ttl_s > 0) preview.ttlS = raw.preview.ttl_s;
        else p.add("config.preview.ttl_s must be a positive number");
      }
    }
  }
  if (raw.limits !== undefined && raw.limits !== null) {
    if (!isObject(raw.limits)) p.add('config.limits must be a mapping like {claude: 3, codex: 3}');
    else {
      checkKeys(raw.limits, [...LIMITS_KEYS], 'config.limits', p);
      if (raw.limits.count_external !== undefined) {
        if (typeof raw.limits.count_external === 'boolean') countExternal = raw.limits.count_external;
        else p.add('config.limits.count_external must be true or false');
      }
      if (raw.limits.count_report_ready !== undefined) {
        if (typeof raw.limits.count_report_ready === "boolean") countReportReady = raw.limits.count_report_ready;
        else p.add("config.limits.count_report_ready must be true or false");
      }
      if (raw.limits.report_ready_grace_m !== undefined) {
        const grace = raw.limits.report_ready_grace_m;
        if (grace === 'off') reportReadyGraceM = null;
        else if (typeof grace === 'number' && Number.isFinite(grace) && grace >= 0) reportReadyGraceM = grace;
        else p.add('config.limits.report_ready_grace_m must be a number of minutes ≥ 0 or off');
      }
      for (const name of [...activeProviders({ providers }), 'heavy'] as const) {
        const value = raw.limits[name];
        if (value === undefined) continue;
        if (name !== 'heavy' && value === 'off') { limits[name] = 'off'; continue; }
        // 0 is the historic spelling of "no limit": accepted, and nothing is stored.
        if (typeof value === 'number' && Number.isInteger(value) && value >= 0) { if (value > 0) limits[name] = value; }
        else p.add(`config.limits.${name} must be a positive integer, 0 (no limit)${name === 'heavy' ? '' : ' or off (the provider is disabled)'}`);
      }
    }
  }
  // GLM has its own Z.ai plan, never the Claude account limit: 2 simultaneous windows by default when active (0 removes it, as for the others).
  if (providers.includes('glm') && limits.glm === undefined && !(isObject(raw.limits) && raw.limits.glm !== undefined)) limits.glm = 2;
  // AGY0284: agy (Google Antigravity, one personal login) also defaults to 2 simultaneous windows when active.
  if (providers.includes('agy') && limits.agy === undefined && !(isObject(raw.limits) && raw.limits.agy !== undefined)) limits.agy = 2;

  const agents = {} as Record<AgentName, AgentSettings>;
  const rawAgents = raw.agents;
  if (rawAgents !== undefined && rawAgents !== null && !isObject(rawAgents)) p.add('config.agents must be a mapping');
  const agentMap = isObject(rawAgents) ? rawAgents : {};
  checkKeys(agentMap, [...AGENT_NAMES], 'config.agents', p);
  for (const name of activeProviders({ providers })) agents[name] = parseAgentSettings(name, agentMap[name], `config.agents.${name}`, p);

  const equivalents = [...parseEquivalents(raw.equivalents, 'config.equivalents', p, providers), ...defaultEquivalents(providers)];
  const mirror = parseString(raw.mirror_dir, 'config.mirror_dir', p);
  const watch = parseWatch(raw.watch, p);
  const notify = parseNotify(raw.notify, p);
  const away = parseAway(raw.away, p);
  const manager = parseManager(raw.manager, p);
  const board = parseBoard(raw.board, p);
  const mcp = parseMcp(raw.mcp);
  const queue = parseQueue(raw.queue, p);
  const collisions = parseCollisions(raw.collisions, p);
  const cancel = parseCancel(raw.cancel, p);
  const usage = parseUsage(raw.usage, p, activeProviders({ providers }));
  const wall = parseWall(raw.wall, p);
  let guideLang: 'en' | 'pl' = 'en';
  if (isObject(raw.guide)) {
    checkKeys(raw.guide, ['lang'], 'config.guide', p);
    if (raw.guide.lang === 'en' || raw.guide.lang === 'pl') guideLang = raw.guide.lang;
    else if (raw.guide.lang !== undefined) p.add('config.guide.lang must be en or pl');
  } else if (raw.guide !== undefined) p.add('config.guide must be a mapping like {lang: en}');
  const capacity = { snapshot: true, staleMinutes: 30, sampleLimit: 2048, thresholds: [80, 95], codexRefresh: true, claudeUsageProbe: false, claudeUsageProbeIntervalMinutes: 15 };
  if (raw.capacity !== undefined) {
    if (!isObject(raw.capacity)) p.add('config.capacity must be a mapping');
    else {
      if (raw.capacity.kimi_usage_probe !== undefined) {
        if (typeof raw.capacity.kimi_usage_probe === 'boolean') Object.assign(capacity, { kimiUsageProbe: raw.capacity.kimi_usage_probe });
        else p.add('config.capacity.kimi_usage_probe must be boolean');
      }
      if (raw.capacity.kimi_usage_probe_model !== undefined) {
        if (typeof raw.capacity.kimi_usage_probe_model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(raw.capacity.kimi_usage_probe_model)) Object.assign(capacity, { kimiUsageProbeModel: raw.capacity.kimi_usage_probe_model });
        else p.add('config.capacity.kimi_usage_probe_model must be a model alias or default');
      }
      checkKeys(raw.capacity, ['load_threshold', 'snapshot', 'stale_minutes', 'sample_limit', 'thresholds', 'codex_refresh', 'kimi_usage_probe', 'kimi_usage_probe_model', 'claude_usage_probe', 'claude_usage_probe_interval_minutes'], 'config.capacity', p);
      for (const [key, field] of [['snapshot', 'snapshot'], ['codex_refresh', 'codexRefresh'], ['claude_usage_probe', 'claudeUsageProbe']] as const) {
        if (typeof raw.capacity[key] === 'boolean') capacity[field] = raw.capacity[key];
        else if (raw.capacity[key] !== undefined) p.add(`config.capacity.${key} must be boolean`);
      }
      for (const [key, field, min, max] of [['stale_minutes', 'staleMinutes', 1, 10080], ['sample_limit', 'sampleLimit', 2, 10000], ['claude_usage_probe_interval_minutes', 'claudeUsageProbeIntervalMinutes', 15, 10080]] as const) {
        const value = raw.capacity[key];
        if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) capacity[field] = value;
        else if (value !== undefined) p.add(`config.capacity.${key} must be an integer from ${min} to ${max}`);
      }
      if (raw.capacity.load_threshold !== undefined) {
        if (typeof raw.capacity.load_threshold === 'number' && Number.isFinite(raw.capacity.load_threshold) && raw.capacity.load_threshold > 0) Object.assign(capacity, { loadThreshold: raw.capacity.load_threshold });
        else p.add('config.capacity.load_threshold must be positive');
      }
      if (raw.capacity.thresholds !== undefined) {
        if (Array.isArray(raw.capacity.thresholds) && raw.capacity.thresholds.length <= 20 && raw.capacity.thresholds.every((x) => typeof x === 'number' && x > 0 && x <= 100)) capacity.thresholds = [...new Set(raw.capacity.thresholds as number[])].sort((a, b) => a - b);
        else p.add('config.capacity.thresholds must be up to 20 percentages in (0, 100]');
      }
    }
  }

  const limited = { autoResume: true, resumeAbovePercent: 5, message: 'kontynuuj' };
  if (raw.limited !== undefined) {
    if (!isObject(raw.limited)) p.add('config.limited must be a mapping');
    else {
      checkKeys(raw.limited, ['auto_resume', 'resume_above_percent', 'message'], 'config.limited', p);
      if (typeof raw.limited.auto_resume === 'boolean') limited.autoResume = raw.limited.auto_resume;
      else if (raw.limited.auto_resume !== undefined) p.add('config.limited.auto_resume must be boolean');
      if (typeof raw.limited.resume_above_percent === 'number' && Number.isFinite(raw.limited.resume_above_percent) && raw.limited.resume_above_percent >= 0 && raw.limited.resume_above_percent < 100) limited.resumeAbovePercent = raw.limited.resume_above_percent;
      else if (raw.limited.resume_above_percent !== undefined) p.add('config.limited.resume_above_percent must be >= 0 and < 100');
      if (typeof raw.limited.message === 'string' && raw.limited.message.trim()) limited.message = raw.limited.message;
      else if (raw.limited.message !== undefined) p.add('config.limited.message must be nonempty text');
    }
  }
  const overload = { autoRetry: true, retryAfter: 300, maxRetries: 3, giveUpAfter: 1800, resetAfterS: 600, message: 'kontynuuj' };
  if (raw.overload !== undefined) {
    if (!isObject(raw.overload)) p.add('config.overload must be a mapping');
    else {
      checkKeys(raw.overload, ['auto_retry', 'retry_after', 'max_retries', 'give_up_after', 'reset_after_s', 'message'], 'config.overload', p);
      if (raw.overload.auto_retry !== undefined) {
        if (typeof raw.overload.auto_retry === 'boolean') overload.autoRetry = raw.overload.auto_retry;
        else p.add('config.overload.auto_retry must be boolean');
      }
      for (const [key, field, min] of [['retry_after', 'retryAfter', 1], ['max_retries', 'maxRetries', 0], ['give_up_after', 'giveUpAfter', 1], ['reset_after_s', 'resetAfterS', 1]] as const) {
        const value = raw.overload[key];
        if (typeof value === 'number' && Number.isInteger(value) && value >= min) overload[field] = value;
        else if (value !== undefined) p.add(`config.overload.${key} must be an integer >= ${min}`);
      }
      if (typeof raw.overload.message === 'string' && raw.overload.message.trim()) overload.message = raw.overload.message;
      else if (raw.overload.message !== undefined) p.add('config.overload.message must be nonempty text');
    }
  }
  let cleanWorktreeCache = true;
  if (isObject(raw.report) && raw.report.clean_worktree_cache !== undefined) {
    if (typeof raw.report.clean_worktree_cache === 'boolean') cleanWorktreeCache = raw.report.clean_worktree_cache;
    else p.add('config.report.clean_worktree_cache must be a boolean');
  }
  let reportSettleS = 30;
  if (isObject(raw.report) && raw.report.settle_s !== undefined) {
    if (typeof raw.report.settle_s === 'number' && Number.isFinite(raw.report.settle_s) && raw.report.settle_s >= 0) reportSettleS = raw.report.settle_s;
    else p.add('config.report.settle_s must be a nonnegative number');
  }
  const diskCounters = { minFreeStartGb: 30, minFreeStateGb: 5, worktreeSharePercent: 20, warnGb: 50, criticalGb: 20, workers: 2, measurementTimeoutS: 600 };
  const git = { timeoutS: 600 };
  for (const [section, target, fields] of [
    ['disk', diskCounters, { min_free_start_gb: 'minFreeStartGb', min_free_state_gb: 'minFreeStateGb', worktree_share_percent: 'worktreeSharePercent', warn_gb: 'warnGb', critical_gb: 'criticalGb', workers: 'workers', measurement_timeout_s: 'measurementTimeoutS' }],
    ['git', git, { timeout_s: 'timeoutS' }],
  ] as const) {
    const value = raw[section];
    if (value === undefined) continue;
    if (!isObject(value)) { p.add(`config.${section} must be a mapping`); continue; }
    checkKeys(value, [...Object.keys(fields), ...(section === 'disk' ? ['auto_gc'] : [])], `config.${section}`, p);
    for (const [key, field] of Object.entries(fields)) {
      if (value[key] === undefined) continue;
      if (typeof value[key] !== 'number' || !Number.isFinite(value[key]) || value[key] <= 0) p.add(`config.${section}.${key} must be positive`);
      else (target as unknown as Record<string, number>)[field] = value[key];
    }
  }
  const disk = { ...diskCounters, autoGc: parseAutoGc(isObject(raw.disk) ? raw.disk.auto_gc : undefined, diskCounters, p) };
  if (disk.worktreeSharePercent > 100) p.add('config.disk.worktree_share_percent must not exceed 100');
  if (!Number.isInteger(disk.workers) || disk.workers < 1 || disk.workers > 8) p.add('config.disk.workers must be an integer from 1 to 8');
  if (disk.criticalGb > disk.warnGb) p.add('config.disk.critical_gb must not exceed warn_gb');
  const cohort = { doneGraceS: 300 };
  if (raw.cohort !== undefined) {
    if (!isObject(raw.cohort)) p.add('config.cohort must be a mapping');
    else {
      checkKeys(raw.cohort, ['done_grace_s'], 'config.cohort', p);
      if (raw.cohort.done_grace_s !== undefined) {
        if (typeof raw.cohort.done_grace_s === 'number' && Number.isFinite(raw.cohort.done_grace_s) && raw.cohort.done_grace_s >= 0) cohort.doneGraceS = raw.cohort.done_grace_s;
        else p.add('config.cohort.done_grace_s must be a nonnegative number');
      }
    }
  }
  let cohorts: Record<string, { preamble?: string; reportTemplate?: string }> | undefined;
  if (raw.cohorts !== undefined && raw.cohorts !== null) {
    if (!isObject(raw.cohorts)) p.add('config.cohorts must map cohort names to {preamble, report_template}');
    else {
      cohorts = {};
      for (const [name, value] of Object.entries(raw.cohorts)) {
        const where = `config.cohorts.${name}`;
        if (!isObject(value)) { p.add(`${where} must be a mapping like {preamble: "…", report_template: "…"}`); continue; }
        checkKeys(value, ['preamble', 'report_template'], where, p);
        const entry: { preamble?: string; reportTemplate?: string } = {};
        for (const [key, field] of [['preamble', 'preamble'], ['report_template', 'reportTemplate']] as const) {
          if (value[key] === undefined) continue;
          if (typeof value[key] === 'string' && value[key].length <= 4000) entry[field] = value[key];
          else p.add(`${where}.${key} must be text of at most 4000 characters`);
        }
        cohorts[name] = entry;
      }
    }
  }
  const deliveryConfirmS = raw.delivery_confirm_s ?? 60;
  if (typeof deliveryConfirmS !== 'number' || !Number.isFinite(deliveryConfirmS) || deliveryConfirmS <= 0) p.add('config.delivery_confirm_s must be a positive number');
  const hosts = parseHosts(raw.hosts, p);
  const localHost = parseLocalHost(raw.hosts, p);
  const placement = parsePlacement(raw.placement, p);
  const perf = parsePerf(raw.perf, p);
  const quotas = parseChatQuotas(raw.quotas, p);
  const limitSettings = parseLimitSettings(raw.limits, providers, limits, quotas, p);
  const positiveSeconds = (value: unknown, key: string, fallback: number): number => {
    if (value === undefined) return fallback;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    p.add(`config.${key} must be positive`);
    return fallback;
  };
  const startLockStaleS = positiveSeconds(raw.start_lock_stale_s, 'start_lock_stale_s', 180);
  const setupTimeoutS = positiveSeconds(isObject(raw.setup) ? raw.setup.timeout_s : undefined, 'setup.timeout_s', 900);
  const toolCheckTimeoutS = positiveSeconds(raw.tool_check_timeout_s, 'tool_check_timeout_s', 20);
  const gc: GlobalConfig['gc'] = { afterIntegration: 'propose', deleteMode: 'delete' };
  if (raw.gc !== undefined) {
    if (!isObject(raw.gc)) p.add('config.gc must be a mapping');
    else {
      checkKeys(raw.gc, ['after_integration', 'delete_mode', 'protect'], 'config.gc', p);
      if (raw.gc.protect !== undefined) {
        if (Array.isArray(raw.gc.protect) && raw.gc.protect.every(item => typeof item === 'string' && item.trim() !== '')) gc.protect = (raw.gc.protect as string[]).map(item => resolvePath(item.trim(), path.dirname(file)));
        else p.add('config.gc.protect must be a list of folders, e.g. [~/Projects/agentctl-devtest]');
      }
      gc.afterIntegration = parseEnumValue(raw.gc.after_integration, ['off', 'propose'] as const, 'config.gc.after_integration', p) ?? gc.afterIntegration;
      gc.deleteMode = parseEnumValue(raw.gc.delete_mode, ['delete', 'trash'] as const, 'config.gc.delete_mode', p) ?? gc.deleteMode;
    }
  }
  p.throwIfAny(`Invalid config ${file}:`, 'Fix the listed keys; see the README section "Configuration".');
  const warnings: string[] = [];
  const usageMap = isObject(raw.usage) ? raw.usage : {};
  for (const id of PROVIDER_IDS.filter(id => !providers.includes(id))) {
    const configuredUsage = usageMap[`${id}_dir`] !== undefined || ['warn', 'critical', 'queue_hold'].some(k => { const values = usageMap[k]; return isObject(values) && values[id] !== undefined; });
    if (agentMap[id] !== undefined || (isObject(raw.limits) && raw.limits[id] !== undefined) || configuredUsage) warnings.push(`${id} is not in providers; its agent/limit/usage settings are inactive`);
  }
  const config: GlobalConfig = { ...layer, providers, launch, ...(modelMatrix ? { modelMatrix } : {}), ...(providersConfig ? { providersConfig } : {}), ...(startFailure ? { startFailure } : {}), cache: resolvePath(cache), stateDir: resolvePath(stateDir), session, ...(ui ? { ui } : {}), ...(tmux ? { tmux } : {}), deliveryConfirmS: deliveryConfirmS as number, limits, limitSettings, limitRuntime: { timed: {} }, ...(quotas ? { quotas } : {}), countExternal, countReportReady, reportReadyGraceM, preview, agents, equivalents, watch, notify, away, manager, board, mcp, queue, reportSettleS, cleanWorktreeCache, cohort, ...(cohorts ? { cohorts } : {}), overload, limited, collisions, cancel, usage, guideLang, capacity, disk, git, gc, startLockStaleS, setupTimeoutS, toolCheckTimeoutS, wall, hosts, ...(localHost ? { localHost } : {}), placement, perf, path: file, loaded: exists };
  if (mirror) config.mirrorDir = resolvePath(mirror);
  if (warnings.length) config.warnings = warnings;
  return effectiveLimitConfig(config, now);
}

export const PROJECT_CONFIG_NAME = '.agentctl.yaml';

/** Parse a project file read through the host transport with the same validation as local files. */
export function parseProjectConfigText(text: string, file: string): Layer {
  const raw = YAML.parse(text);
  if (!isObject(raw)) throw new AgentctlError(`${file}: the top level must be a mapping`);
  const p = new Problems();
  checkKeys(raw, LAYER_KEYS, PROJECT_CONFIG_NAME, p);
  const layer = parseLayer(raw, PROJECT_CONFIG_NAME, p);
  p.throwIfAny(`Invalid project config ${file}:`);
  return layer;
}

/** Project layer from `<repo>/.agentctl.yaml`; undefined when the repo has none. */
export function loadProjectConfig(repoPath: string): (Layer & { path: string }) | undefined {
  const file = path.join(expandHome(repoPath), PROJECT_CONFIG_NAME);
  if (!fs.existsSync(file)) return undefined;
  const raw = readYamlFile(file);
  if (!isObject(raw)) throw new AgentctlError(`${file}: the top level must be a mapping`);
  const p = new Problems();
  checkKeys(raw, LAYER_KEYS, PROJECT_CONFIG_NAME, p);
  const layer = parseLayer(raw, PROJECT_CONFIG_NAME, p);
  p.throwIfAny(`Invalid project config ${file}:`, 'Fix the listed keys; see the README section "Configuration".');
  return { ...layer, path: file };
}

/** Both original providers remain mandatory; order controls the alternatives. */
function parseProviders(value: unknown, p: Problems): ProviderId[] {
  if (value === undefined) return [...DEFAULT_PROVIDERS];
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !(PROVIDER_IDS as readonly string[]).includes(id))) {
    p.add(`config.providers must be a list of known providers: ${PROVIDER_IDS.join(', ')}`);
    return [...PROVIDER_IDS];
  }
  if (new Set(value).size !== value.length) p.add('config.providers must not contain duplicates');
  for (const required of DEFAULT_PROVIDERS) if (!value.includes(required)) p.add(`config.providers must include ${required}`);
  return value as ProviderId[];
}
