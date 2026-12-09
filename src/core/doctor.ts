import { pidAlive } from './native-state.ts';
import { stableDir } from './stable-cwd.ts';
import { watchDeadLine, watchRestartCommand } from './watch-alarm.ts';
import { quotaWarnings } from './chat-quotas.ts';
import { WATCH_SAFE_MODE_TEXT, readWatchProgress } from './watch-snapshot.ts';
import { watchHealth } from './watch-health.ts';
import { performance } from 'node:perf_hooks';
import { cachedRequest } from './response-budget.ts';
import { socketRunner } from './tmux-socket.ts';
import { provider, PROVIDER_IDS, isActive } from './providers/registry.ts';
import { collectStatus } from './status.ts';
import { inspectReport } from './report-state.ts';
import { linkBaseWarnings, missingLinkTargets, projectLinks } from './links.ts';
import { listTaskRecords, listArchivedRecords, snapshotRecords } from './taskstore.ts';
import { collectDisk, diskLine } from './disk.ts';
import { projectGuide } from './guide.ts';
import { developmentEnvironment, installation } from './installation.ts';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { codexHookArgs, codexHookWiring } from './providers/codex-events.ts';
import { agentHomes } from './usage-sources.ts';
import os from 'node:os';
import path from 'node:path';
import { INSTALL_HINTS } from './agents.ts';
import { configStatePath, configStateWarning, readConfigState } from './config-store.ts';
import { PROJECT_CONFIG_NAME, configDir, loadGlobalConfig, loadProjectConfig } from './config.ts';
import type { GlobalConfig } from './config.ts';
import type { Runner } from './runner.ts';
import { findMcpProcesses, staleProcesses, staleWarning } from './mcp-processes.ts';
import { describeAllow, desktopConfigPath, readClaudeCodeRegistration, readDesktopRegistration, stableScript } from './mcp-install.ts';
import type { McpRegistration } from './mcp-install.ts';
import { awayReport, renderAway } from './away.ts';
import { Context } from './context.ts';
import { blockingEnv, managerFiles, managerView, readManagerMcp, remoteControlSupport } from './manager.ts';
import { isPublicServer, weakTopic } from './ntfy-setup.ts';
import { findTerminalNotifier, notifierMemoryPath, readNotifierMemory } from './notify.ts';
import { Tmux } from './tmux.ts';
import { firstConnectCommand, readHostsCache } from './hosts.ts';
import { probeHosts } from './host-health.ts';
import { isMacPath } from './safety.ts';
import { errorMessage, safeCwd } from './util.ts';

export interface Check {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

const MIN_NODE = [22, 14];
const MIN_TMUX = [3, 2];

function firstLine(s: string): string {
  return s.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
}

/** The "Problems found" of `terminal-notifier -diagnose` (3.x): no permission yet, alert style None … Empty for an older version or when all is fine. */
export function notifierProblems(diagnose: string): string[] {
  const after = diagnose.split(/^Problems found:\s*$/m)[1];
  if (after === undefined) return [];
  return after.split('\n').map((l) => /^\s*-\s+(.*\S)\s*$/.exec(l)?.[1] ?? '').filter(Boolean);
}

/** What to do when terminal-notifier cannot show notifications (macOS does not let it ask from the command line). */
const NOTIFIER_STEPS =
  'Fix: System Settings > Notifications > terminal-notifier > Allow Notifications, alert style Banners; if terminal-notifier is not on that list, set "notify: {backend: osascript}" in config.yaml. Check with: agentctl notify-test';

function atLeast(version: string, min: number[]): boolean {
  const nums = (/(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number);
  const [major = 0, minor = 0] = nums;
  return major > (min[0] as number) || (major === min[0] && minor >= (min[1] as number));
}

/** The manager (optional, so a warning at most): does it run, is its configuration usable, can Claude Code reach the agentctl MCP server. */
async function managerChecks(runner: Runner, config: GlobalConfig, tmuxOk: boolean, add: (name: string, status: Check['status'], detail: string) => void): Promise<void> {
  const m = config.manager;
  const problems: string[] = [];
  if (m.project && !fs.existsSync(m.project)) problems.push(`manager.project ${m.project} does not exist`);
  if (m.guide && !fs.existsSync(m.guide)) problems.push(`manager.guide ${m.guide} does not exist (the manager starts without it)`);
  const configured = m.autostart || m.project !== null;
  if (!tmuxOk) {
    if (m.autostart) problems.push('manager.autostart is on, but tmux is missing');
  } else {
    const view = await managerView(new Context(runner, config, () => {}));
    if (view.state === 'connected') add('manager', problems.length > 0 ? 'warn' : 'ok', [`"${view.name}" runs in window ${config.session}:manager, connected to Remote Control`, ...problems].join('; '));
    else if (view.state === 'missing') {
      if (m.autostart) problems.push('manager.autostart is on, but it is not running: agentctl manager (agentctl up starts it)');
      add('manager', problems.length > 0 ? 'warn' : 'ok', problems.length > 0 ? problems.join('; ') : configured ? 'not running: agentctl manager' : 'not running (optional): agentctl manager, then talk to it from the Claude app on the phone');
    } else add('manager', 'warn', [`window ${config.session}:manager is up, but ${view.text}`, ...problems].join('; '));
  }
  if (!tmuxOk && problems.length > 0) add('manager', 'warn', problems.join('; '));
  // Claude Code reaches the MCP server of agentctl either from its user scope (agentctl mcp install --claude-code) or from the manager's mcp.json.
  const file = readManagerMcp(config);
  if (file) {
    const missing = [file.command, file.script].filter((p): p is string => p !== undefined && !fs.existsSync(p));
    if (missing.length > 0) add('manager mcp', 'warn', `${managerFiles(config).mcp} runs ${missing.join(', ')}, which does not exist; start the manager again (agentctl manager stop, agentctl manager)`);
    else add('manager mcp', 'ok', `the manager gets the agentctl MCP server from ${managerFiles(config).mcp}${file.script ? ` (runs ${file.script})` : ''}`);
  } else add('manager mcp', 'ok', 'written at the first start of the manager (--mcp-config); for other Claude Code sessions: agentctl mcp install --claude-code');
}

/** Probe the machine: required tools fail the check, optional ones only warn. */
/**
 * ACTL-0275 A: Codex hooks (providers_config.codex.hooks). They are per-task `-c hooks.*` session flags with one stable command;
 * Codex runs them only after the owner trusts that command (its hash), and agentctl never passes --dangerously-bypass-hook-trust.
 * The CLI doctor asks a short-lived `codex app-server` for `hooks/list` (read-only: no thread, no turn) and reports trustStatus.
 */
export async function codexHookCheck(runner: Runner, config: GlobalConfig, self: string[] | undefined, cwd: string | undefined, cachedOnly: boolean): Promise<{ status: Check['status']; detail: string }> {
  if (config.providersConfig?.codex?.hooks !== true) return { status: 'ok', detail: 'off (providers_config.codex.hooks: false); notify reports agent-turn-complete; approvals and questions come from the rollout and the screen' };
  if (!self) return { status: 'ok', detail: 'on: SessionStart, UserPromptSubmit, PermissionRequest, Stop with one stable command; trustStatus is checked by the CLI doctor' };
  const wiring = codexHookWiring(self);
  const hash = `sha256:${createHash('sha256').update(wiring.command).digest('hex')}`;
  if (cachedOnly) return { status: 'ok', detail: `on: command ${wiring.command} (${hash.slice(0, 19)}…); trustStatus is checked by the CLI doctor` };
  const args = ['-c', 'check_for_update_on_startup=false', ...codexHookArgs(self), 'app-server'];
  const result = await runner.exec('codex', args, { readOnly: true, timeoutMs: 8000, rpc: { method: 'hooks/list', params: { cwds: [cwd ?? os.homedir()] } }, env: { ...process.env, CODEX_HOME: agentHomes(config).codex } });
  let statuses: string[] = [];
  try {
    const data = JSON.parse(result.stdout) as { data?: { hooks?: { command?: string; source?: string; trustStatus?: string }[] }[] };
    statuses = (data.data ?? []).flatMap((entry) => entry.hooks ?? []).filter((h) => h.command === wiring.command).map((h) => String(h.trustStatus ?? 'unknown'));
  } catch { /* no answer: reported below */ }
  if (result.code !== 0 || statuses.length === 0) return { status: 'warn', detail: `on, trustStatus unknown (codex app-server hooks/list: ${result.code !== 0 ? result.stderr.trim() || `exit ${result.code}` : 'our command not listed'}); command ${wiring.command}` };
  const trusted = statuses.every((s) => s === 'trusted');
  return trusted
    ? { status: 'ok', detail: `on, trustStatus trusted (${statuses.length} events); command ${wiring.command}` }
    : { status: 'warn', detail: `on, trustStatus ${[...new Set(statuses)].join('/')}: Codex does not run them until you trust this command once in Codex (/hooks); agentctl never bypasses hook trust (${hash.slice(0, 19)}…). Command: ${wiring.command}` };
}

/** UPDATE0278-LINKS: checks of a project (not of agentctl itself) that `doctor --required-only` reports as warnings. */
export const OPTIONAL_DOCTOR_CHECKS: ReadonlySet<string> = new Set(['project links', 'project config']);

export async function runDoctor(
  runner: Runner,
  loadConfig: () => GlobalConfig = loadGlobalConfig,
  cwd: string | null | undefined = undefined,
  nodeVersion: string = process.versions.node,
  platform: string = os.platform(),
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  options: { cachedOnly?: boolean; onTiming?: (name: string, ms: number) => void; self?: string[]; /** DOCTOR0278-COLLAPSE: one line per task without a report. */ verbose?: boolean } = {},
): Promise<Check[]> {
  cwd = cwd === undefined ? safeCwd() : cwd;
  const cachedOnly = options.cachedOnly ?? cachedRequest();
  let sectionStarted = performance.now();
  const section = (name: string) => { const now = performance.now(); options.onTiming?.(name, now - sectionStarted); sectionStarted = now; };
  const checks: Check[] = [];
  const add = (name: string, status: Check['status'], detail: string): void => {
    checks.push({ name, status, detail });
  };

  add('node', atLeast(nodeVersion, MIN_NODE) ? 'ok' : 'fail', atLeast(nodeVersion, MIN_NODE) ? `v${nodeVersion}` : `v${nodeVersion}: Node ${MIN_NODE.join('.')}+ is required`);

  const installed = installation(undefined, env);
  add('installation', 'ok', `${installed.source}: ${installed.executable}`);
  const dev = developmentEnvironment(undefined, process.argv[1] ?? installed.executable, stableScript(env, home), home) || developmentEnvironment(env.AGENTCTL_HOME ? path.join(env.AGENTCTL_HOME, 'config.yaml') : undefined, undefined, undefined, home);
  add('agentctl PATH', installed.matches || dev ? 'ok' : 'warn', dev && !installed.matches ? `środowisko dev; PATH: ${installed.found ?? 'not installed'}; running ${installed.executable}` : installed.matches
    ? `${installed.found} points to this package`
    : `${installed.found ?? 'agentctl not found in PATH'}; expected ${installed.executable}. Do not confuse @setech-pl/agentctl with @orgloop/agentctl (same command name). Check: command -v agentctl`);

  const git = await runner.exec('git', ['--version'], { readOnly: true });
  if (git.code === 0) add('git', 'ok', firstLine(git.stdout));
  else add('git', 'fail', `not found. ${INSTALL_HINTS.git}`);

  section('installation');
  let config: GlobalConfig | undefined;
  let currentRecords: ReturnType<typeof listTaskRecords> = [], archivedRecords: ReturnType<typeof listArchivedRecords> = [];
  try {
    config = loadConfig();
    if (cachedOnly) {
      const inventory = await snapshotRecords(config, true);
      currentRecords = inventory.current;
      archivedRecords = inventory.archived;
    } else {
      currentRecords = listTaskRecords(config);
      archivedRecords = listArchivedRecords(config);
    }
    const disk = await collectDisk(new Context(runner, config, () => {}), undefined, { records: [...currentRecords, ...archivedRecords] });
    add('disk', disk.level === 'critical' ? 'fail' : disk.level === 'ok' ? 'ok' : 'warn', diskLine(disk));
    add('MCP permissions', 'ok', 'Existing queue permission still permits only queue insertion; queue:* explicitly enables the queue group. close/interrupt/queue_rm now require preview then confirm.');
  } catch (e) {
    // A running watch or MCP server keeps the last good settings meanwhile: say so.
    const warning = configStateWarning(readConfigState(path.join(configDir(env), 'config-state.json')));
    add('config', 'fail', warning ?? errorMessage(e).split('\n').join(' '));
  }

  section('disk/config (cached sizes)');
  runner = socketRunner(runner, () => config?.tmux?.socket);
  add('tmux socket', 'ok', config?.tmux?.socket ?? 'default (unset)');
  const tmuxVersion = await runner.exec('tmux', ['-V'], { readOnly: true });
  if (tmuxVersion.code !== 0) add('tmux', 'fail', `not found. ${INSTALL_HINTS.tmux}`);
  else {
    const v = firstLine(tmuxVersion.stdout);
    if (atLeast(v, MIN_TMUX)) add('tmux', 'ok', v);
    else add('tmux', 'warn', `${v}: tmux ${MIN_TMUX.join('.')}+ is needed for per-window environment (new-window -e)`);
  }

  for (const id of PROVIDER_IDS) {
    const adapter = provider(id);
    if (config && !isActive(config, id)) continue;
    const detection = await adapter.detect(runner, config);
    if (config && !isActive(config, id) && !detection.found) continue;
    for (const check of adapter.doctor(detection, env, config)) add(check.name, check.level, check.text);
  }

  if (config && isActive(config, 'codex')) {
    const hooks = await codexHookCheck(runner, config, options.self, cwd ?? undefined, cachedOnly);
    add('codex hooks', hooks.status, hooks.detail);
  }

  if (config) for (const warning of quotaWarnings(config)) add('quotas', 'warn', warning);
  for (const warning of config?.warnings ?? []) add('providers', 'warn', warning);

  const gh = await runner.exec('gh', ['--version'], { readOnly: true });
  if (gh.code === 0) add('gh', 'ok', firstLine(gh.stdout));
  else add('gh', 'warn', 'not found (optional; used by humans for PRs, never by agentctl)');

  if (config && Object.keys(config.hosts).length > 0) {
    // Remote hosts are optional: nothing here is a hard fail except a changed host key (never auto-accepted).
    const names = Object.keys(config.hosts);
    const cached = cachedOnly ? readHostsCache(env) : undefined;
    if (cachedOnly && !cached) add('hosts', 'ok', `${names.join(', ')}: no cached health yet; run "agentctl hosts" once`);
    else {
      const health = cached?.hosts ?? await probeHosts(runner, config.hosts, config, { timeoutMs: 12_000, env });
      for (const host of health) {
        const age = cached ? ` (cached ${cached.writtenAt.slice(11, 19)})` : '';
        const gpu = host.gpu ? `, ${host.gpu.name} ${host.gpu.usedMiB}/${host.gpu.totalMiB} MiB` : '';
        const disk = host.disk ? `, free ${Math.round(host.disk.freeKb / (1024 * 1024))}G of ${Math.round(host.disk.totalKb / (1024 * 1024))}G in ${host.disk.workDir}` : '';
        if (host.state === 'reachable') add(`host ${host.name}`, 'ok', `reachable${host.latencyMs !== undefined ? ` ${host.latencyMs}ms` : ''}${gpu}${disk}${age}`);
        else if (host.state === 'host-key-changed') add(`host ${host.name}`, 'fail', `HOST KEY CHANGED — refused to connect; check the machine (MITM or reinstalled sshd), fix ~/.ssh/known_hosts: ${host.detail ?? ''}`);
        else if (host.state === 'host-key-unknown') add(`host ${host.name}`, 'warn', `first connection: accept the host key by running this once in your terminal: ${firstConnectCommand(config.hosts[host.name]!)}`);
        else if (host.state === 'auth-failed') add(`host ${host.name}`, 'warn', `authentication failed: ${host.detail ?? ''}. Check identity_file/ssh-agent for ${config.hosts[host.name]!.ssh}`);
        else add(`host ${host.name}`, 'warn', `unreachable: ${host.detail ?? 'no answer'}${age}`);
      }
    }
    // REMOTEENV0279: a host env value that names a Mac directory (a copied CODEX_HOME, CLAUDE_CONFIG_DIR...) cannot exist on the host.
    for (const name of names) {
      const mac = Object.entries(config.hosts[name]!.env ?? {}).filter(([, value]) => isMacPath(value, home));
      if (mac.length) add(`host ${name} env`, 'warn', `${mac.map(([key, value]) => `${key}=${value}`).join(', ')} points at a Mac path; remove it from hosts.${name}.env or use a path on the host (~/...)`);
    }
  }

  section('tools/providers');
  const notifier = await findTerminalNotifier(runner, platform);
  if (platform === 'darwin') {
    const backend = config?.notify.backend ?? 'auto';
    const remembered = config ? readNotifierMemory(notifierMemoryPath(path.dirname(config.path)), runner.now()) : undefined;
    if (backend === 'osascript') add('notifications', 'ok', 'osascript, no click action (notify.backend: osascript)');
    else if (!notifier) add('notifications', 'warn', 'osascript, no click action. For click-to-window: brew install terminal-notifier');
    else {
      const problems = notifierProblems((await runner.exec(notifier, ['-diagnose'], { readOnly: true, timeoutMs: 10_000 })).stdout);
      if (remembered) {
        add('notifications', 'warn', `terminal-notifier (${notifier}) failed (${remembered.reason || 'no reason given'}); notifications go through osascript (no click action) until ${new Date(remembered.until).toLocaleTimeString()}. ${NOTIFIER_STEPS}`);
      } else if (problems.length > 0) {
        add('notifications', 'warn', `terminal-notifier (${notifier}) will not show notifications yet: ${problems.join(' ')} agentctl then falls back to osascript (no click action). ${NOTIFIER_STEPS}`);
      } else add('notifications', 'ok', `terminal-notifier (${notifier}): a click on a notification switches to the task window`);
    }
  } else add('notifications', 'ok', 'notify-send (no click action)');

  // The phone is optional: a weak topic or a missing token is a warning.
  if (config) {
    const ntfy = config.notify.ntfy;
    if (!ntfy?.topic) add('phone', 'ok', 'not set up (optional): agentctl ntfy-setup');
    else {
      const problems: string[] = [];
      const weak = weakTopic(ntfy.topic);
      if (weak && isPublicServer(ntfy.server)) problems.push(`the topic is guessable (${weak}) and on ${ntfy.server} the name is the only protection: run agentctl ntfy-setup --regenerate`);
      else if (weak) problems.push(`the topic is weak (${weak})`);
      if (!isPublicServer(ntfy.server) && !ntfy.token) problems.push(`${ntfy.server} is not the public server and notify.ntfy.token is not set (a private server wants a token)`);
      add('phone', problems.length > 0 ? 'warn' : 'ok', problems.length > 0 ? problems.join('; ') : `${ntfy.server}, topic ${ntfy.topic.slice(0, 9)}…, ${ntfy.events.length} events`);
      const report = awayReport(config);
      add('away', 'ok', renderAway(report).join('; '));
    }
  }

  section('notifications/phone');
  // The chat integration is optional: every line here is ok or a warning, never a failure.
  const registrations: McpRegistration[] = [];
  if (platform === 'darwin') registrations.push(readDesktopRegistration(desktopConfigPath(home), env, home));
  const code = await readClaudeCodeRegistration(runner, env, home);
  if (code) registrations.push(code);
  for (const r of registrations) {
    if (r.command && /\/Cellar\/node(?:@[^/]+)?\//.test(r.command)) add(`mcp node (${r.where})`, 'warn', `versioned Node path ${r.command}; repair: agentctl mcp install --desktop --claude-code`);
    if (!r.registered) add(`mcp (${r.where})`, 'warn', `agentctl is not registered: ${r.detail}`);
    else if (r.scriptExists === false) add(`mcp (${r.where})`, 'warn', `registered, but the script ${r.script} does not exist; run "agentctl mcp install --desktop --claude-code" again`);
    else if (r.stable === false) add(`mcp (${r.where})`, 'warn', `registered, but it runs ${r.script ?? 'an unknown script'}, not the stable copy ${stableScript(env, home)}; run "agentctl mcp install --desktop --claude-code" from the stable copy`);
    else add(`mcp (${r.where})`, 'ok', `registered${r.script ? `, runs ${r.script}` : ''}`);
  }
  if (config) {
    add('mcp access', 'ok', describeAllow(config.mcp));
    // A config written for another version names tools this one does not know: the server runs without them, and says so here.
    for (const w of config.mcp.warnings) add('mcp config', 'warn', w);
  }
  const procs = await findMcpProcesses(runner);
  const stale = staleProcesses(procs, stableScript(env, home));
  const warning = staleWarning(stale, stableScript(env, home));
  if (warning && !dev) add('mcp server', 'warn', warning);
  else if (dev) add('mcp server', 'ok', 'środowisko dev; stable MCP version comparison is informational');
  else if (procs.length > 0) add('mcp server', 'ok', `${procs.length} running (pid ${procs.map((p) => p.pid).join(', ')}), none older than the stable copy`);

  section('MCP registrations/processes');
  if (config) {
    const now = runner.now();
    // WATCHHEALTH0305: one verdict (watchHealth) for doctor, board, MCP, status line and the dead-watch alarm.
    const health = watchHealth(config, now);
    const steps = health.stepWarning;
    if (health.dataAt !== undefined || steps) {
      const age = health.dataAgeMs === undefined ? '' : health.warning ?? health.dataNote ?? `Watch snapshot age: ${Math.floor(health.dataAgeMs / 1000)} s`;
      add('watch snapshot', health.warning || health.dataNote || steps ? 'warn' : 'ok', [steps, age].filter(Boolean).join(' '));
    }
    // WATCHDEAD0279: a dead watch is the first line of doctor, with the exact restart command of this instance.
    const dead = watchDeadLine(config, now, health);
    if (dead) checks.unshift({ name: 'watch alarm', status: 'warn', detail: dead });
    // WATCHCWD0279: a running watch in a removed directory fails every start that resolves a path ("removed by gc?").
    const progress = readWatchProgress(config);
    if (progress?.safeMode && pidAlive(progress.pid)) add('watch safe mode', 'warn', WATCH_SAFE_MODE_TEXT);
    if (progress?.cwd && pidAlive(progress.pid) && !fs.existsSync(progress.cwd)) {
      add('watch cwd', 'warn', `running watch (PID ${progress.pid}) works in a removed directory ${progress.cwd}; it moves to ${stableDir(config)} at its next tick – if it does not, restart: ${watchRestartCommand(config)}`);
    }
    if (tmuxVersion.code === 0) {
      const tmux = new Tmux(runner, config.session);
      const window = (await tmux.windows()).find((w) => w.role === 'watch' || w.plain === 'watch');
      const alive = window && !(await tmux.paneDead('watch'));
      add('watch', alive ? 'ok' : 'warn', alive ? 'watch window is running' : 'watch is not running; start: agentctl watch --tmux --restart (or agentctl up --no-attach)');
    }
    const cache = config.cache;
    if (!fs.existsSync(cache)) add('cache', 'warn', `${cache} does not exist yet (created on first "agentctl new")`);
    else {
      try {
        fs.accessSync(cache, fs.constants.W_OK);
        add('cache', 'ok', cache);
      } catch {
        add('cache', 'fail', `${cache} is not writable`);
      }
    }
    const stateDir = config.stateDir;
    if (!fs.existsSync(stateDir)) add('state', 'warn', `${stateDir} does not exist yet (created on first "agentctl new")`);
    else {
      try {
        fs.accessSync(stateDir, fs.constants.W_OK);
        add('state', 'ok', stateDir);
      } catch {
        add('state', 'fail', `${stateDir} is not writable`);
      }
    }
    add('config', 'ok', config.loaded ? `${config.path}` : `${config.path} not found, using defaults`);
    const warning = configStateWarning(readConfigState(configStatePath(config)));
    if (warning) add('config reload', 'warn', warning);
    if (config.mirrorDir) {
      const dir = config.mirrorDir;
      try {
        fs.accessSync(fs.existsSync(dir) ? dir : path.dirname(dir), fs.constants.W_OK);
        add('mirror', 'ok', `${dir}${fs.existsSync(dir) ? '' : ' (created on first status/pull)'}`);
      } catch {
        add('mirror', 'fail', `${dir} is not writable`);
      }
    } else add('mirror', 'ok', 'off (set mirror_dir in the config to enable)');
    // Exact managed-state paths and one process snapshot; never discover files in worktrees.
    try {
      const commands = (await runner.exec('ps', ['-axo', 'command='], { readOnly: true })).stdout.split('\n');
      const legacyTokens = new Set(commands.filter(command => /\/Cellar\/node(?:@[^/]+)?\//.test(command) && command.includes('--task')).flatMap(command => command.replaceAll(/[^a-zA-Z0-9_-]+/g, ' ').split(' ')));
      const stateDir = config.stateDir;
      const active = currentRecords.filter(record => !record.closed && !record.cancelled);
      const checkWiring = async (record: typeof active[number]): Promise<string[]> => {
        const warnings = legacyTokens.has(record.task) ? ['versioned Node path in active callback argv'] : [];
        for (const wiringFile of ['claude-settings.json', 'glm-settings.json']) {
          const file = path.join(stateDir, record.window, wiringFile);
          try {
            const content = cachedOnly ? await fs.promises.readFile(file, 'utf8') : fs.readFileSync(file, 'utf8');
            if (/\/Cellar\/node(?:@[^/]+)?\//.test(content)) warnings.push('versioned Node path in ' + wiringFile);
          } catch { /* missing/unreadable managed wiring */ }
        }
        return warnings;
      };
      for (let i = 0; i < active.length; i += 48) {
        const batch = active.slice(i, i + 48);
        const warnings = await Promise.all(batch.map(checkWiring));
        for (const [index, record] of batch.entries()) for (const warning of warnings[index]!) {
          add('task node ' + record.task, 'warn', warning + '; works until Node is upgraded; regenerate task wiring when convenient');
        }
      }
    } catch (e) { add('task wiring', 'warn', errorMessage(e)); }
    if (cachedOnly) add('task inventory', 'ok', `${currentRecords.length} current, ${archivedRecords.length} archived; per-task report/link checks skipped in cached mode; active callback wiring checked (CLI doctor runs detailed checks)`);
    else try {
      const reportRows = new Map((await collectStatus(new Context(runner, config, () => {}), { progress: false, archived: true, cachedOnly: true, shallowClosed: true, records: { current: currentRecords, archived: archivedRecords } })).map(r => [r.task, r]));
      // DOCTOR0278-COLLAPSE: plain "no report" tasks fold into one count line (a long history printed hundreds); --verbose lists them.
      const noReport: string[] = [];
      for (const record of [...currentRecords, ...archivedRecords]) {
        const report = inspectReport(config, record, runner.now(), !record.attemptId);
        if (reportRows.get(record.task)?.report !== 'yes' && !options.verbose && !report.ready && report.reason === 'no report' && !record.reportSource) noReport.push(record.task);
        else if (reportRows.get(record.task)?.report !== 'yes') add(`report ${record.task}`, 'warn', `${report.ready ? 'incomplete for current turn' : report.reason}: ${record.report}${record.reportSource ? ` (previous copy: ${record.reportSource})` : ''}`);
        else if (!record.reportConfirmed && record.reportSource && path.normalize(record.reportSource) !== path.normalize(record.report)) add(`report ${record.task}`, 'warn', `raport pochodzi z kopii ${record.reportSource} – sprawdź`);
        if (record.closed || record.cancelled) continue;
        for (const warning of [...missingLinkTargets(record.links), ...(cachedOnly ? [] : await linkBaseWarnings(runner, record.links, record.repos))]) add(`task links ${record.task}`, 'warn', warning);

      }
      if (noReport.length) add('reports', 'warn', `${noReport.length} task${noReport.length === 1 ? '' : 's'} without a report (${noReport.slice(0, 5).join(', ')}${noReport.length > 5 ? ', …' : ''}); agentctl doctor --verbose lists them`);
    } catch (e) { add('task diagnostics', 'warn', errorMessage(e)); }
    if (cachedOnly) add('link bases', 'ok', 'cached read: live git ancestry checks skipped; CLI doctor performs them');
    section('task diagnostics (cached reads)');
    for (const repo of new Set([...currentRecords, ...archivedRecords].flatMap(r => r.repos.map(repo => repo.path)))) {
      if (repo === cwd) continue;
      try { for (const warning of missingLinkTargets(projectLinks(repo, '', config.cache))) add('project links', 'fail', `${repo}: ${warning}`); }
      catch (e) { add('project links', 'fail', errorMessage(e)); }
    }
    if (cwd === null) add('project', 'ok', 'bez projektu');
    else try {
      const project = loadProjectConfig(cwd);
      for (const warning of missingLinkTargets(projectLinks(cwd, '', config.cache))) add('project links', 'fail', warning);
      for (const warning of projectGuide(cwd).warnings) add('project guide', 'warn', warning);
      add('project config', 'ok', project ? project.path : `no ${PROJECT_CONFIG_NAME} in ${path.resolve(cwd)} (optional)`);
    } catch (e) {
      add('project config', 'fail', errorMessage(e).split('\n').join(' '));
    }
    if (tmuxVersion.code === 0) {
      const tmux = new Tmux(runner, config.session);
      const up = await tmux.hasSession();
      const expectedHome = env.AGENTCTL_HOME ?? path.dirname(config.path);
      const differences: string[] = [];
      for (const scope of [['-g'], ['-t', `=${config.session}`]]) {
        const result = await runner.exec('tmux', ['show-environment', ...scope, 'AGENTCTL_HOME'], { readOnly: true, dryResult: { code: 1 } });
        const value = /^AGENTCTL_HOME=(.*)$/m.exec(result.stdout)?.[1];
        if (result.code === 0 && value !== undefined && value !== expectedHome) differences.push(`${scope[0] === '-g' ? 'global' : 'session'} AGENTCTL_HOME=${value}`);
      }
      add('tmux home', differences.length ? 'warn' : 'ok', differences.length ? `${differences.join('; ')}; current AGENTCTL_HOME=${expectedHome}; use a dedicated tmux.socket for dev` : `AGENTCTL_HOME=${expectedHome}; no conflicting server/session value`);
      add('session', 'ok', up ? `"${config.session}" is running` : `"${config.session}" not running yet (created by "agentctl new")`);
    }
    section('project/session');
    await managerChecks(runner, config, tmuxVersion.code === 0, add);
  }
  section('manager');
  return checks;
}
