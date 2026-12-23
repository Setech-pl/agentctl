import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './atomic-file.ts';
import { tryFileLock } from './file-lock.ts';
import type { HostConfig, HostState } from './hosts.ts';
import { sshSocketDir } from './hosts.ts';
import type { ExecResult, ExecOptions, Runner } from './runner.ts';

/*
 * The SSH transport to a remote host. One multiplexed connection per host: OpenSSH ControlMaster with a
 * control socket under ~/.agentctl/ssh; after the first connect, later commands reuse it
 * (ControlPersist keeps it open). The configured host name is handed to ssh verbatim on every call: ssh
 * resolves it each time, and agentctl never caches an IP (the owner's WSL box may get a new IP after a
 * reboot — then the config value is updated once, and nothing else remembers the old address).
 *
 * Security posture (fixed, not configurable):
 * - BatchMode=yes: ssh never prompts for a password or a passphrase; a key or the agent must cover it.
 * - StrictHostKeyChecking=yes: a changed host key fails loudly (state host-key-changed) and is never
 *   auto-accepted. A first-time key also fails (state host-key-unknown): the owner accepts it by running
 *   the exact command doctor prints, once, in their own terminal.
 */

export const SSH_CONNECT_TIMEOUT_S = 8;
const SSH_PING_TIMEOUT_MS = 9_000;
const SSH_MUX_PING_TIMEOUT_MS = 3_000;
/** Default ceiling for one remote command including connection setup. */
export const SSH_COMMAND_TIMEOUT_MS = 20_000;

export function sshSocketPath(hostName: string, env: NodeJS.ProcessEnv = process.env): string {
  const dir = sshSocketDir(env);
  try {
    const generation = fs.readFileSync(path.join(dir, `${hostName}.generation`), 'utf8');
    if (/^[0-9a-f]{16}$/.test(generation)) return path.join(dir, `mux-${generation}.sock`);
  } catch { /* first connection */ }
  return path.join(dir, `${hostName}.sock`);
}

/** The fixed ssh options; `command` (one string) runs in the login shell of the remote user. */
export function sshArgs(hostName: string, host: HostConfig, command: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return connectionArgs(host, command, sshSocketPath(hostName, env));
}

function connectionArgs(host: HostConfig, command: string, socket: string | null): string[] {
  const args = [
    '-p', String(host.port),
    ...(host.identityFile ? ['-i', host.identityFile] : []),
    ...(socket === null
      ? ['-o', 'ControlPath=none', '-o', 'ControlMaster=no', '-o', 'ControlPersist=no']
      : ['-S', socket, '-o', 'ControlMaster=auto', '-o', 'ControlPersist=120']),
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `ConnectTimeout=${SSH_CONNECT_TIMEOUT_S}`,
    '-o', 'ServerAliveInterval=5',
    '-o', 'ServerAliveCountMax=2',
    host.ssh,
  ];
  if (command !== '') args.push(command);
  return args;
}

export interface HostRunResult extends ExecResult {
  state: HostState;
  /** True when the local timeout fired (as opposed to ssh's own ConnectTimeout). */
  timedOut: boolean;
}

/**
 * What an ssh failure means. Order matters: a changed key is reported before the generic host-key line,
 * and auth failures before generic "connection" wording (sshd may say "Connection closed by …" after
 * denying the key).
 */
export function classifySshFailure(stderr: string, timedOut: boolean): HostState {
  const text = stderr.toLowerCase();
  if (text.includes('remote host identification has changed')) return 'host-key-changed';
  if (text.includes('host key verification failed')) return 'host-key-unknown';
  if (text.includes('permission denied') || text.includes('too many authentication failures')) return 'auth-failed';
  return 'unreachable';
}

/**
 * Run one command on the host through the multiplexed connection. The state classifies the outcome:
 * `reachable` (exit code is whatever the remote command returned, in `code`), or one of the failure states,
 * where `code` is ssh's exit code (255 for ssh-level failures) and `stderr` carries the diagnostic.
 */
export async function runOnHost(runner: Runner, hostName: string, host: HostConfig, command: string, timeoutMs: number = SSH_COMMAND_TIMEOUT_MS, env: NodeJS.ProcessEnv = process.env, options: ExecOptions = {}): Promise<HostRunResult> {
  if (!runner.dryRun) await runner.mkdir(sshSocketDir(env));
  return runSsh(runner, sshArgs(hostName, host, command, env), timeoutMs, options);
}

export function probeTimedOut(stderr: string): boolean {
  return /(?:^|\n)ETIMEDOUT (?:after \d+ms|or interrupted before launch)/.test(stderr);
}

/**
 * SSHLOCALE0334: the environment of ssh without LANG, LANGUAGE and LC_*. ssh's usual `SendEnv LANG LC_*` (the macOS default) sent the
 * Mac's locale, here the LC_ALL=en_US.UTF-8 that agentctl itself gives tmux (and so the watch window), to a WSL host that has no such
 * locale: every remote shell printed "bash: warning: setlocale: LC_ALL: cannot change locale", and that text became the "detail" of a
 * refused start (LOAD-HANG-OBSTACLES-1, "host pc unreachable"). The remote shell keeps its own locale.
 */
export function sshEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key !== 'LANG' && key !== 'LANGUAGE' && !key.startsWith('LC_')));
}

async function runSsh(runner: Runner, args: string[], timeoutMs: number, options: ExecOptions, probe = false): Promise<HostRunResult> {
  const result = await runner.exec('ssh', args, { ...options, env: sshEnv(options.env ?? process.env), timeoutMs, readOnly: options.readOnly ?? false });
  const timedOut = probeTimedOut(result.stderr);
  // SSHLOCALE0334: unreachable means ssh's own failure (exit 255), no ssh at all, or a connection that never answered in time. A command
  // that the remote side already answered (stdout came back) and that then ran past its local budget is a slow command on a reachable
  // host, never an unreachable one. What stderr says never makes a host unreachable; it only tells the kind of an ssh failure.
  const answered = timedOut && !probe && result.stdout.length > 0;
  if (answered || result.code !== 255 && !timedOut && !(result.code === 127 && /spawn ssh.*ENOENT/.test(result.stderr))) return { ...result, state: 'reachable', timedOut };
  return { ...result, state: classifySshFailure(result.stderr, timedOut), timedOut };
}

function rotateSocket(hostName: string, socket: string, env: NodeJS.ProcessEnv): void {
  const marker = path.join(sshSocketDir(env), `${hostName}.generation`);
  const release = tryFileLock(`${marker}.lock`);
  if (!release) return;
  try {
    if (sshSocketPath(hostName, env) !== socket) return;
    // The old master can finish existing sessions and clean up its own path.
    atomicWriteFile(marker, randomBytes(8).toString('hex'));
    if (fs.lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) fs.unlinkSync(socket);
  } finally {
    release();
  }
}

/** Compare only safe pings. The command that encountered a transport failure is never replayed. */
export async function pingHost(runner: Runner, name: string, host: HostConfig, env: NodeJS.ProcessEnv = process.env): Promise<HostRunResult> {
  if (!runner.dryRun) await runner.mkdir(sshSocketDir(env));
  const socket = sshSocketPath(name, env);
  const ping = (controlPath: string | null, timeoutMs: number) => runSsh(runner, connectionArgs(host, 'true', controlPath), timeoutMs, { readOnly: true }, true);
  const mux = await ping(socket, fs.existsSync(socket) ? SSH_MUX_PING_TIMEOUT_MS : SSH_PING_TIMEOUT_MS);
  if (mux.state === 'reachable' && mux.code === 0) return mux;
  const direct = await ping(null, SSH_PING_TIMEOUT_MS);
  if (direct.state === 'reachable' && direct.code === 0) {
    if (!runner.dryRun) {
      try { rotateSocket(name, socket, env); }
      catch (error) { runner.note(`[${name}] could not rotate SSH control socket: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return direct;
  }
  return direct.state === 'reachable' ? { ...direct, state: 'unreachable' } : direct;
}

/** Exit the multiplex master of one host (the socket lingers at most ControlPersist seconds more). */
export async function closeHostConnection(runner: Runner, hostName: string, host: HostConfig, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const target = host.ssh;
  const args = sshArgs(hostName, host, '', env);
  await runner.exec('ssh', [...args.slice(0, args.length - 1), '-O', 'exit', target], { readOnly: false, env: sshEnv(env) });
}
