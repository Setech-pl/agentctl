import os from 'node:os';
import { activeProviders } from './providers/registry.ts';
import { collectMachine } from './machine.ts';
import type { GlobalConfig } from './config.ts';
import { providerCommand } from './providers/registry.ts';
import type { HostConfig, HostHealth, HostCli, HostRepo, HostToolchain } from './hosts.ts';
import { formatGb, npmCheckDue, hostCapabilitiesFresh, hostCapabilitiesStale, hostsCachePath, reachabilityAfterPing, readHostsCache, writeHostsCache } from './hosts.ts';
import { recordJournalOnce } from './journal.ts';
import type { Context } from './context.ts';
import { pingHost, probeTimedOut, runOnHost, SSH_COMMAND_TIMEOUT_MS } from './host-ssh.ts';
import type { Runner } from './runner.ts';

/*
 * A cheap SSH ping checks reachability. A separately timed script samples capabilities
 * (disk, GPU, tmux, provider CLIs, repo clones) when the cached sample is due.
 *
 * The "logged in" check looks at the CLI's credentials file on the host. It cannot prove the token is
 * valid; it only distinguishes "somebody signed in here" from "nobody did". CLIs without a known
 * credentials file (kimi, glm) report `unknown`. This is documented in the README "Hosts" section.
 */

/** The credentials file whose presence counts as "logged in", per provider; undefined: no check known. */
export const AUTH_FILE: Partial<Record<string, string>> = {
  claude: '$HOME/.claude/.credentials.json',
  codex: '$HOME/.codex/auth.json',
};

function shQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** Expand only the remote HOME, keeping all other path characters literal. */
function hostPath(value: string): string {
  return value === '~' ? '"$HOME"' : value.startsWith('~/') ? '"$HOME"/' + shQuote(value.slice(2)) : shQuote(value);
}

/** One remote shell script; sections are tagged so the parser below stays trivial. */
/** `toolchain`: the last toolchain of the host (HOSTTOOLS0343: npm runs when due, or when node fails or reports another version). */
export function healthScript(host: HostConfig, config: Pick<GlobalConfig, 'providersConfig'>, doctor = false, toolchain?: { npmDue: boolean; node?: string }): string {
  const first = `"$(printf '%s\\n' "$o" | grep -v '^[[:space:]]*$' | head -n 1 | tr -d '\\r')"`;
  const lines: string[] = [
    ...Object.entries(host.env ?? {}).map(([key, value]) => `export ${key}=${shQuote(value)}`),
    'echo ==df==',
    `df -Pk ${hostPath(host.workDir)} 2>/dev/null | tail -1 | awk '{print $2, $4}'`,
    'echo ==rootdf==',
    "df -Pk / | tail -1 | awk '{print $2, $4}'",
    'echo ==machine==',
    `printf '%s %s %s\\n' "$(cut -d' ' -f1 /proc/loadavg)" "$(getconf _NPROCESSORS_ONLN)" "$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)"`,
    'echo ==gpu==',
    'gpu=$(command -v nvidia-smi.exe || command -v nvidia-smi); if [ -n "$gpu" ]; then "$gpu" --query-gpu=name,memory.total,memory.used,utilization.gpu --format=csv,noheader | head -1; else echo none; fi',
    'echo ==tmux==',
    'command -v tmux >/dev/null 2>&1 && tmux -V || echo none',
    'echo ==home==',
    'printf \'%s\\n\' "$HOME"',
    // HOSTTOOLS0343: node and npm as a setup runs them; exit code and the first output line (a dyld error when the binary cannot load).
    'echo ==toolchain==',
    `o=$(node -v 2>&1); c=$?; l=${first}; printf 'node %s %s\\n' "$c" "$l"`,
    `if [ ${toolchain?.npmDue === false ? 0 : 1} = 1 ] || [ "$c" -ne 0 ] || [ "$l" != ${shQuote(toolchain?.node ?? '')} ]; then o=$(npm -v 2>&1); c=$?; printf 'npm %s %s\\n' "$c" ${first}; fi`,
  ];
  if (host.availability?.processes.length) {
    lines.push('echo ==processes==');
    lines.push(`if command -v powershell.exe >/dev/null 2>&1; then p=$(powershell.exe -NoProfile -Command ${shQuote('(Get-Process).ProcessName')} 2>/dev/null) && { printf '%s' "$p" | tr '\\r\\n' '  '; echo; } || echo unavailable; else echo unavailable; fi`);
  }
  if (doctor) {
    for (const [key, command] of Object.entries({
      PATH: 'printf "%s\\n" "$PATH"',
      node: 'node --version',
      git: 'git --version',
      powershell: `powershell.exe -NoProfile -Command ${shQuote('$PSVersionTable.PSVersion.ToString()')}`,
      windows_node: 'node.exe --version',
      windows_c_free: `powershell.exe -NoProfile -Command ${shQuote('(Get-PSDrive C).Free')}`,
      windows_browser: `powershell.exe -NoProfile -Command ${shQuote("Get-Item 'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName")}`,
      rsync: 'command -v rsync',
    })) lines.push(`echo ==doctor== ${key}`, `value=$(${command} 2>/dev/null); printf '%s\\n' "${'\${value:-missing}'}" | tr '\\r\\n' '  '; echo`);
  }
  for (const id of host.providers) {
    const command = providerCommand(config, id);
    lines.push(`echo ==cli== ${id} ${command}`);
    lines.push(`command -v ${shQuote(command)} 2>/dev/null || echo none`);
    lines.push(`version=$(${shQuote(command)} --version 2>/dev/null); vc=$?; printf '%s\\n' "$version" | head -n 1`);
    lines.push(`echo ==auth== ${id}`);
    const authFile = AUTH_FILE[id];
    if (id === 'codex') lines.push(`if ${shQuote(command)} login status >/dev/null 2>&1; then echo in; elif [ -f "$HOME/.codex/auth.json" ] || [ -f "\${CODEX_HOME:-$HOME/.codex}/auth.json" ]; then echo unknown; else echo out; fi`);
    else if (id === 'claude') lines.push(`auth=$(${shQuote(command)} auth status --json 2>/dev/null); if printf '%s' "$auth" | grep -Eq '"loggedIn"[[:space:]]*:[[:space:]]*true'; then echo in; elif [ -f "$HOME/.claude/.credentials.json" ] || [ -f "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json" ]; then echo in; else echo out; fi`);
    else if (id === 'kimi') lines.push('test -s "\${KIMI_CODE_HOME:-$HOME/.kimi-code}/config.toml" && echo in || echo unknown');
    else lines.push(authFile ? `[ -f "${authFile}" ] && echo in || echo out` : 'echo unknown');
    // HOSTTOOLS0343: an installed launcher whose --version fails cannot start; its first stderr line says why.
    lines.push(`echo ==clierr== ${id}`);
    lines.push(`if [ "$vc" -ne 0 ] && command -v ${shQuote(command)} >/dev/null 2>&1; then printf '%s %s\\n' "$vc" "$(${shQuote(command)} --version 2>&1 >/dev/null | grep -v '^[[:space:]]*$' | head -n 1 | tr -d '\\r')"; else echo 0; fi`);
  }
  for (const [name, dir] of Object.entries(host.repos)) {
    lines.push(`echo ==repo== ${name}`);
    lines.push(`git -C ${hostPath(dir)} rev-parse --verify HEAD 2>/dev/null || echo missing`);
    lines.push(`git -C ${hostPath(dir)} remote get-url origin 2>/dev/null || echo noremote`);
  }
  return lines.join('\n');
}

/** HOSTTOOLS0343: `node -v` / `npm -v` results into the sample: exit 127 (not installed) is `missing`, any other failure the `problem`. */
export function toolchainOf(results: readonly { tool: string; code: number; text: string }[], previous?: HostToolchain, at?: string): HostToolchain {
  const toolchain: HostToolchain = {};
  // npm not run this time: its last result stands (a failed npm makes the host degraded, and then npm runs every sample).
  if (!results.some(r => r.tool === 'npm') && previous) {
    if (previous.npm) toolchain.npm = previous.npm;
    if (previous.missing?.includes('npm')) toolchain.missing = ['npm'];
    if (previous.npmAt) toolchain.npmAt = previous.npmAt;
  } else if (at) toolchain.npmAt = at;
  for (const { tool, code, text } of results) {
    const line = text.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';
    if (code === 0) (toolchain as Record<string, string>)[tool] = /v?\d+(?:\.\d+)+/.exec(line)?.[0] ?? line;
    else if (code === 127 || /(?:not found|ENOENT)/.test(line)) (toolchain.missing ??= []).push(tool);
    else toolchain.problem ??= `${tool} -v (exit ${code}): ${line || 'no output'}`;
  }
  return toolchain;
}

function parseMiB(text: string): number {
  return Number(/(\d+)/.exec(text)?.[1] ?? 0) || 0;
}

/** The tagged script output back into fields; missing or malformed sections just stay undefined. `repoPaths` is the ordered remote path of each repos section. */
export function parseHealthOutput(name: string, stdout: string, latencyMs: number | undefined, probedAt: string, repoPaths: string[] = [], previousToolchain?: HostToolchain): Omit<HostHealth, 'state' | 'detail'> {
  const health: Omit<HostHealth, 'state' | 'detail'> = { name, probedAt };
  if (latencyMs !== undefined) health.latencyMs = latencyMs;
  const lines = stdout.split('\n');
  let i = 0;
  const clis: HostCli[] = [];
  const cliErrors = new Map<string, string>();
  const repos: HostRepo[] = [];
  while (i < lines.length) {
    const line = (lines[i] as string).trimEnd();
    i++;
    const [tag, ...rest] = line.split(' ');
    if (tag === '==df==' || tag === '==rootdf==') {
      const [total, free] = (lines[i] ?? '').trim().split(/\s+/);
      i++;
      if (/^\d+$/.test(total ?? '') && /^\d+$/.test(free ?? '')) {
        const disk = { freeKb: Number(free), totalKb: Number(total) };
        if (tag === '==df==') health.disk = { workDir: '', ...disk };
        else health.rootDisk = disk;
      }
    } else if (tag === '==machine==') {
      const values = (lines[i++] ?? '').trim().split(/\s+/).map(Number);
      if (values.length === 3 && values.every(Number.isFinite) && values[1]! > 0) [health.load, health.cpus, health.memoryFreeKb] = values;
    } else if (tag === '==processes==') {
      const row = (lines[i++] ?? '').trim();
      if (row !== 'unavailable') health.processes = row.split(/\s+/).filter(Boolean);
    } else if (tag === '==toolchain==') {
      const results: { tool: string; code: number; text: string }[] = [];
      for (let m = /^(node|npm) (\d+) ?(.*)$/.exec((lines[i] ?? '').trim()); m; m = /^(node|npm) (\d+) ?(.*)$/.exec((lines[i] ?? '').trim())) {
        results.push({ tool: m[1]!, code: Number(m[2]), text: m[3]! });
        i++;
      }
      if (results.length) health.toolchain = toolchainOf(results, previousToolchain, probedAt);
    } else if (tag === '==clierr==') {
      const m = /^(\d+) ?(.*)$/.exec((lines[i] ?? '').trim());
      if (m) { i++; if (m[1] !== '0') cliErrors.set(rest[0] ?? '', `${m[2] || 'no output'} (exit ${m[1]})`); }
    } else if (tag === '==home==') {
      const home = (lines[i] ?? '').trim();
      if (home.startsWith('/')) { health.home = home; i++; }
    } else if (tag === '==doctor==') {
      (health.diagnostics ??= {})[rest[0]!] = (lines[i++] ?? '').trim();
    } else if (tag === '==gpu==') {
      const row = (lines[i] ?? '').trim();
      i++;
      if (row && row !== 'none') {
        const [gpuName = '', total = '', used = '', utilization = ''] = row.split(',').map((part) => part.trim());
        health.gpu = { name: gpuName, totalMiB: parseMiB(total), usedMiB: parseMiB(used), ...(/^\d+/.test(utilization) ? { utilizationPct: parseMiB(utilization) } : {}) };
      } else health.gpu = null;
    } else if (tag === '==tmux==') {
      const row = (lines[i] ?? '').trim();
      i++;
      if (row && row !== 'none') health.tmux = { present: true, version: row.replace(/^tmux\s+/, '') };
      else health.tmux = { present: false };
    } else if (tag === '==cli==') {
      // HOSTCLI0278-VERSION: the section is read up to its ==auth== tag (or the next tag); the version is the first line with a
      // version number, never a tag line (0.27.7 reported "==auth== claude" for `2.1.332 (Claude Code)` when a line was missing).
      const [id = '', command = ''] = rest;
      const body: string[] = [];
      while (i < lines.length && !/^==[a-z]+==/.test((lines[i] ?? '').trim())) body.push((lines[i++] ?? '').trim());
      const pathLine = body[0] ?? '';
      const version = body.slice(1).find((l) => /\d+\.\d+/.test(l)) ?? (/\d+\.\d+/.test(pathLine) && !pathLine.startsWith('/') ? pathLine : '');
      let loggedIn: HostCli['loggedIn'] = 'unknown';
      const authTag = (lines[i] ?? '').trim().split(' ');
      if (authTag[0] === '==auth==') {
        i++;
        const auth = /^==[a-z]+==/.test((lines[i] ?? '').trim()) ? '' : (lines[i] ?? '').trim();
        if (auth) i++;
        if (auth === 'in' || auth === 'out') loggedIn = auth;
      }
      clis.push({ id: id as HostCli['id'], command, present: pathLine !== '' && pathLine !== 'none', ...(version ? { version } : {}), loggedIn });
    } else if (tag === '==repo==') {
      const repoName = rest.join(' ');
      const head = (lines[i] ?? '').trim();
      i++;
      const remote = (lines[i] ?? '').trim();
      i++;
      repos.push({ name: repoName, path: repoPaths[repos.length] ?? '', present: head !== 'missing' && head !== '', ...(head !== 'missing' && /^[0-9a-f]{7,40}$/i.test(head) ? { head } : {}), ...(remote !== 'noremote' && remote !== '' ? { remoteUrl: remote } : {}) });
    }
  }
  // HOSTTOOLS0343: a launcher that is on PATH but cannot start is not a usable CLI.
  for (const cli of clis) if (cliErrors.has(cli.id)) Object.assign(cli, { present: false, error: cliErrors.get(cli.id) });
  if (clis.length > 0) health.clis = clis;
  if (repos.length > 0) health.repos = repos;
  return health;
}

export interface ProbeOptions {
  /** Deadline for the capability script. SSH pings have their own deadline. */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  doctor?: boolean;
}

const remoteSamples = new WeakMap<Runner, Map<string, HostHealth>>();

export async function probeHost(runner: Runner, name: string, host: HostConfig, config: Pick<GlobalConfig, 'providersConfig'>, opts: ProbeOptions = {}): Promise<HostHealth> {
  let samples = remoteSamples.get(runner);
  if (!samples) remoteSamples.set(runner, samples = new Map());
  const key = JSON.stringify([hostsCachePath(opts.env), name, host.ssh, host.port, host.identityFile]);
  const cached = readHostsCache(opts.env, runner.now())?.hosts.find(h => h.name === name);
  const previous = samples.get(key) ?? cached;
  const started = runner.now();
  const ping = await pingHost(runner, name, host, opts.env);
  const probedAt = new Date(runner.now()).toISOString();
  const { state, failures } = reachabilityAfterPing(ping.state, previous?.reachabilityFailures ?? 0,
    previous?.reachabilityFailures !== undefined ? previous.state : undefined, host.reachabilityFailures);
  const sample: HostHealth = { name, state, probedAt, reachabilityFailures: failures };
  let health: HostHealth;
  if (ping.state !== 'reachable') {
    const detail = ping.stderr.split('\n').find(line => line.trim())?.trim() || `SSH ping exited ${ping.code}`;
    health = { ...previous, ...sample, latencyMs: undefined, detail, capabilitiesStale: true };
  } else {
    sample.latencyMs = Math.max(0, runner.now() - started);
    if (!opts.doctor && previous?.capabilitiesAt && !previous.capabilitiesStale && hostCapabilitiesFresh(previous, runner.now())) {
      health = { ...previous, ...sample, detail: undefined, offlineSince: undefined };
    } else {
      const tools = { npmDue: npmCheckDue(previous?.toolchain, runner.now()), node: previous?.toolchain?.node };
      const run = await runOnHost(runner, name, host, healthScript(host, config, opts.doctor, tools), opts.timeoutMs ?? SSH_COMMAND_TIMEOUT_MS, opts.env, { readOnly: true });
      if (run.state === 'reachable' && run.code === 0) {
        const parsed = parseHealthOutput(name, run.stdout, sample.latencyMs, probedAt, Object.values(host.repos), previous?.toolchain);
        if (parsed.disk) parsed.disk.workDir = host.workDir;
        health = { ...sample, ...parsed, capabilitiesAt: new Date(runner.now()).toISOString() };
      } else {
        health = { ...previous, ...sample, detail: undefined, offlineSince: undefined, capabilitiesStale: true };
      }
    }
  }
  if (!opts.doctor) samples.set(key, health);
  return health;
}

/** Every configured host, probed in parallel, each under its own timeout. */
export async function probeHosts(runner: Runner, hosts: Record<string, HostConfig>, config: Pick<GlobalConfig, 'providersConfig'>, opts: ProbeOptions = {}): Promise<HostHealth[]> {
  return Promise.all(Object.entries(hosts).map(([name, host]) => probeHost(runner, name, host, config, opts)));
}

/** `agentctl hosts` output: one block per host. */
export function renderHostsHealth(health: HostHealth[]): string[] {
  const lines: string[] = [];
  for (const host of health) {
    const latency = host.latencyMs !== undefined ? ` · ${host.latencyMs}ms` : '';
    const stale = hostCapabilitiesStale(host, Date.now()) ? ' · capabilities stale' : '';
    lines.push(`${host.name}  ${host.state}${latency}${stale}${host.toolchain?.problem ? ' · DEGRADED' : ''}${host.detail ? ` — ${host.detail}` : ''}`);
    if (host.state !== 'reachable') continue;
    const parts: string[] = [];
    if (host.load !== undefined) parts.push(`load1 ${host.load} · RAM free ${formatGb(host.memoryFreeKb ?? 0)}`);
    if (host.rootDisk) parts.push(`root free ${formatGb(host.rootDisk.freeKb)}`);
    if (host.gpu) parts.push(`GPU ${host.gpu.name} ${host.gpu.usedMiB}/${host.gpu.totalMiB} MiB`);
    else if (host.gpu === null) parts.push('GPU n/d (no nvidia-smi)');
    if (host.disk) parts.push(`disk free ${formatGb(host.disk.freeKb)} of ${formatGb(host.disk.totalKb)} in ${host.disk.workDir}`);
    if (parts.length > 0) lines.push(`  ${parts.join(' · ')}`);
    if (host.tmux) lines.push(`  tmux ${host.tmux.present ? (host.tmux.version ?? 'present') : 'missing'}`);
    if (host.toolchain) lines.push(`  ${toolchainText(host.toolchain)}`);
    if (host.diagnostics) for (const [key, value] of Object.entries(host.diagnostics)) lines.push(`  ${key}: ${value}`);
    if (host.clis) lines.push(`  ${host.clis.map((cli) => `${cli.command}${cli.present ? ` ${cli.version ?? ''} (logged ${cli.loggedIn})` : cli.error ? ` (cannot start: ${cli.error})` : ' (missing)'}`).join(' · ')}`);
    for (const repo of host.repos ?? []) lines.push(`  repo ${repo.name} ${repo.present ? `@ ${repo.path} · HEAD ${repo.head ?? 'n/d'} · origin ${repo.remoteUrl ?? 'n/d'}` : `missing at ${repo.path}`}`);
  }
  return lines;
}

/** `node v24.1.0 · npm 11.2.0`, and what is missing or broken. */
export function toolchainText(toolchain: HostToolchain): string {
  const parts = [`node ${toolchain.node ?? (toolchain.missing?.includes('node') ? 'missing' : 'n/d')}`, `npm ${toolchain.npm ?? (toolchain.missing?.includes('npm') ? 'missing' : 'n/d')}`];
  return `${parts.join(' · ')}${toolchain.problem ? ` — DEGRADED: ${toolchain.problem}; new starts that need a setup here are held` : ''}`;
}

/**
 * HOSTTOOLS0343: write host samples and record, once each, a CLI that went from present to absent (with its launcher's stderr) and a
 * toolchain that broke or recovered.
 */
export async function writeHostsHealth(ctx: Context, hosts: HostHealth[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const changes = await writeHostsCache(ctx.runner, hosts, env);
  for (const change of changes) await recordJournalOnce(ctx, { kind: 'host-toolchain', text: change.text, changeId: change.changeId }).catch(() => undefined);
}

/** The board `H` view and the `--json` shape share the cached HostHealth records as they are. */
export function hostsViewLines(health: HostHealth[] | undefined, writtenAt: string | undefined): string[] {
  if (!health || health.length === 0) return ['No hosts configured: see the README "Hosts" section.'];
  const lines = [`Cached ${writtenAt ? new Date(writtenAt).toLocaleTimeString() : 'n/d'} — H closes, r refreshes the board.`];
  for (const host of health) {
    const bits: string[] = [host.state];
    if (hostCapabilitiesStale(host, Date.now())) bits.push('capabilities stale');
    if (host.toolchain?.problem) bits.push(`DEGRADED: ${host.toolchain.problem}`);
    if (host.gpu) bits.push(`${host.gpu.name} ${host.gpu.usedMiB}/${host.gpu.totalMiB} MiB`);
    else if (host.gpu === null) bits.push('GPU n/d');
    if (host.disk) bits.push(`free ${formatGb(host.disk.freeKb)}/${formatGb(host.disk.totalKb)}`);
    lines.push(`${host.name}  ${bits.join(' · ')}${host.detail ? ` — ${host.detail}` : ''}`);
    if (host.diagnostics) for (const [key, value] of Object.entries(host.diagnostics)) lines.push(`  ${key}: ${value}`);
    if (host.clis) lines.push(`    ${host.clis.map((cli) => `${cli.command} ${cli.present ? (cli.version ?? '') : 'missing'} · logged ${cli.loggedIn}`).join('  ')}`);
    for (const repo of host.repos ?? []) lines.push(`    ${repo.name}: ${repo.present ? `HEAD ${repo.head ?? 'n/d'} · ${repo.remoteUrl ?? 'no origin'}` : `missing at ${repo.path}`}`);
  }
  return lines;
}


export async function probeLocalHost(runner: Runner, config: GlobalConfig): Promise<HostHealth> {
  const machine = collectMachine(config);
  const availability = config.localHost?.availability;
  const previous = readHostsCache(process.env, runner.now())?.hosts.find(h => h.name === 'local');
  const sample: HostHealth = {
    name: 'local', state: 'reachable', home: os.homedir(), probedAt: new Date(runner.now()).toISOString(), load: machine.loadAverage[0],
    cpus: machine.cpuCount, memoryFreeKb: os.freemem() / 1024,
  };
  if (previous?.capabilitiesAt && !previous.capabilitiesStale && hostCapabilitiesFresh(previous, runner.now())) return { ...previous, ...sample };
  const opts = { readOnly: true, timeoutMs: 3000 };
  const [providers, processes, gpu, tools] = await Promise.all([
    Promise.all(activeProviders(config).map(async (id): Promise<{ cli?: HostCli; timedOut: boolean }> => {
      const command = providerCommand(config, id);
      const version = await runner.exec(command, ['--version'], opts);
      if (probeTimedOut(version.stderr)) return { timedOut: true };
      const login = id === 'codex' && version.code === 0 ? await runner.exec(command, ['login', 'status'], opts)
        : id === 'claude' && version.code === 0 ? await runner.exec(command, ['auth', 'status', '--json'], opts) : undefined;
      const timedOut = login !== undefined && probeTimedOut(login.stderr);
      const authenticated = login?.code === 0 && (id === 'codex' || /"loggedIn"\s*:\s*true/.test(login.stdout));
      const error = version.code !== 0 && version.code !== 127 ? `${`${version.stderr}\n${version.stdout}`.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? 'no output'} (exit ${version.code})` : undefined;
      return { timedOut, cli: { id, command, present: version.code === 0, loggedIn: authenticated ? 'in' : login && !timedOut ? 'out' : 'unknown', ...(error ? { error } : {}) } };
    })),
    availability?.processes.length ? runner.exec('ps', ['-Aco', 'comm='], opts) : undefined,
    availability?.gpuBusyPct !== undefined ? runner.exec('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,utilization.gpu', '--format=csv,noheader'], opts) : undefined,
    // HOSTTOOLS0343: the node and npm a setup on this machine would run (npm when due, or when node failed or changed).
    (async () => {
      const node = await runner.exec('node', ['-v'], opts);
      const runs = [{ tool: 'node', run: node }];
      const version = node.code === 0 ? toolchainOf([{ tool: 'node', code: 0, text: node.stdout }]).node : undefined;
      if (node.code !== 0 || version !== previous?.toolchain?.node || npmCheckDue(previous?.toolchain, runner.now())) runs.push({ tool: 'npm', run: await runner.exec('npm', ['-v'], opts) });
      return runs;
    })(),
  ]);
  const stale = providers.some(provider => provider.timedOut) || [processes, gpu].some(run => run && probeTimedOut(run.stderr));
  // A tool check that timed out says nothing about the tools: the last result stands, and the capability sample is not made stale.
  const toolsKnown = !tools.some(({ run }) => probeTimedOut(run.stderr));
  const toolchain = toolsKnown ? toolchainOf(tools.map(({ tool, run }) => ({ tool, code: run.code, text: run.code === 0 ? run.stdout : `${run.stderr}\n${run.stdout}` })), previous?.toolchain, sample.probedAt) : previous?.toolchain;
  if (stale && previous) return { ...previous, ...sample, capabilitiesStale: true };
  return {
    ...sample, clis: providers.flatMap(({ cli }) => cli ? [cli] : []),
    ...(toolchain ? { toolchain } : {}),
    ...(stale ? { capabilitiesStale: true } : { capabilitiesAt: new Date(runner.now()).toISOString() }),
    ...(processes?.code === 0 ? { processes: processes.stdout.trim().split(/\r?\n/).map(line => line.trim()) } : {}),
    ...(gpu?.code === 0 ? { gpu: parseHealthOutput('local', `==gpu==\n${gpu.stdout}`, undefined, '').gpu } : {}),
  };
}
