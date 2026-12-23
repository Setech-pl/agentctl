import { appendJournalFile, atomicWriteFileAsync, atomicAppendFileAsync, noteStateWriteFailure } from './atomic-file.ts';
import { withStateWriteLock, taskLock } from './file-lock.ts';
import { readRateLimits } from './readonly-rpc.ts';
import type { ReadOnlyRpc } from './providers/codex-rpc.ts';
import { spawn, spawnSync } from 'node:child_process';
import { commandStage, commandStageRemaining } from './command-stage.ts';
import fs from 'node:fs';
import path from 'node:path';
import { shellLine } from './util.ts';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  env?: NodeJS.ProcessEnv;
  rpc?: ReadOnlyRpc;
  cwd?: string;
  /** Written to the command's stdin. */
  input?: string;
  /** Pure query (no side effects): a dry run skips printing it and returns `dryResult` instead. */
  readOnly?: boolean;
  /** What a dry run pretends a read-only query returned. */
  dryResult?: Partial<ExecResult>;
  timeoutMs?: number;
  /** Allow a maintenance process to stop at a safe checkpoint before escalation. */
  killGraceMs?: number;
  /** Reap descendants which inherited this maintenance process's group. */
  cleanProcessGroup?: boolean;
  signal?: AbortSignal;
  /** Kept for callers that say so; every command except `interactive` runs without blocking the event loop (the MCP server answers other calls meanwhile). */
  async?: boolean;
  /** Hand the terminal to the command (stdin, stdout and stderr are inherited, no timeout): `tmux attach-session`. */
  interactive?: boolean;
}

/**
 * Everything agentctl does to the outside world goes through this interface:
 * external commands (tmux, git, clipboard) and file-system writes. Production uses
 * `RealRunner`; `--dry-run` and the tests use `RecordingRunner`, which only records.
 */
export interface Runner {
  readonly dryRun: boolean;
  exec(cmd: string, args: string[], opts?: ExecOptions): Promise<ExecResult>;
  mkdir(dir: string): Promise<void>;
  writeFile(file: string, content: string): Promise<void>;
  appendFile(file: string, content: string): Promise<void>;
  copyFile(src: string, dest: string): Promise<void>;
  /** Move a file or directory (same file system). */
  rename(from: string, to: string): Promise<void>;
  /**
   * PROTECT0334: set a file's mode. Locally a system call, never a child process: a `chmod` command shared the start's command budget, and
   * once a slow start lock had used it up the command failed before launch ("Cannot protect event script", MERGE-TRAIN-NC-3).
   */
  chmod(file: string, mode: number): Promise<void>;
  /** Delete a file or a directory with its contents (`agentctl gc` only; never a path it did not list). */
  remove(target: string): Promise<void>;
  /** Create `linkPath` pointing at `target`, replacing an existing symlink. */
  symlink(target: string, linkPath: string): Promise<void>;
  /** Wait `ms`; aborting `signal` ends the wait early. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  now(): number;
  /** Explanatory line for dry-run output; ignored by the real runner. */
  note(message: string): void;
}

/**
 * The environment for a tmux command. tmux prints control characters (the tab in `-F '#{window_id}\t#{window_name}'`) and
 * non-ASCII window names as "_" unless a locale variable says UTF-8, and a notification click or a hook runs without any.
 */
/** `0700` for 0o700: the spelling of the chmod command. */
export const octalMode = (mode: number): string => mode.toString(8).padStart(4, '0');

export function tmuxEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || '';
  return /utf-?8/i.test(locale) ? env : { ...env, LC_ALL: 'en_US.UTF-8' };
}

/**
 * LOCALE0278-WORKTREE: Git messages and the text Git writes into its own files (the `locked` reason of `git worktree add`) follow
 * the locale; agentctl reads some of them, so Git runs with English messages. LANGUAGE wins over LC_ALL/LANG for gettext and leaves
 * the character set (UTF-8 paths) alone.
 */
export function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env.LANGUAGE === 'en' ? env : { ...env, LANGUAGE: 'en' };
}

/** REMOTEIO0337: a command timer this late means the event loop was stalled, not that the command overran its budget. */
export const TIMER_STALL_SLACK_MS = 1000;
/** REMOTEIO0337: how long a late timer gives the pending I/O of the command before it stops the command. */
export const TIMER_STALL_GRACE_MS = 1000;

export class RealRunner implements Runner {
  readonly dryRun = false;
  private readonly inheritProcessGroup: boolean;
  constructor(inheritProcessGroup = false) { this.inheritProcessGroup = inheritProcessGroup; }

  async exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const timeoutMs = Math.min(opts.timeoutMs ?? (opts.rpc ? 3000 : 30_000), commandStageRemaining(), 2 ** 31 - 1);
    const signals = [opts.signal, commandStage.getStore()?.signal].filter(s => s !== undefined);
    const signal = signals.length ? AbortSignal.any(signals) : undefined;
    if (signal?.aborted || timeoutMs <= 0) return { code: 1, stdout: '', stderr: 'ETIMEDOUT or interrupted before launch' };
    if (opts.rpc) return readRateLimits(cmd, args, opts.cwd, timeoutMs, opts.env, opts.rpc);
    const commandEnv = opts.env ?? process.env;
    const env = cmd === 'tmux' ? tmuxEnv(commandEnv) : cmd === 'git' ? gitEnv(commandEnv) : commandEnv;
    if (opts.interactive) {
      const r = spawnSync(cmd, args, { cwd: opts.cwd, stdio: 'inherit', env });
      if (r.error) return { code: (r.error as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 1, stdout: '', stderr: r.error.message };
      return { code: r.status ?? 1, stdout: '', stderr: '' };
    }
    return new Promise<ExecResult>((resolve) => {
      let stopReason: string | undefined;
      let failure: NodeJS.ErrnoException | undefined;
      let size = 0;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const ownGroup = process.platform !== 'win32' && !this.inheritProcessGroup;
      const child = spawn(cmd, args, { cwd: opts.cwd, env, detached: ownGroup, stdio: 'pipe' });
      const track = (active: boolean) => {
        if (child.pid && process.env.AGENTCTL_WATCH_WORKER === '1' && process.connected) process.send?.({ watchCommand: child.pid, active }, () => {});
      };
      track(true);
      const signalGroup = (signal: NodeJS.Signals): void => {
        if (!child.pid) return;
        try { process.kill(ownGroup ? -child.pid : child.pid, signal); } catch { /* already exited */ }
      };
      let escalation: NodeJS.Timeout | undefined;
      let settled = false;
      const finish = (code: number): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearTimeout(escalation);
        signal?.removeEventListener('abort', abort);
        track(false);
        const detail = stopReason ?? failure?.message;
        const err = Buffer.concat(stderr).toString('utf8');
        resolve({ code: failure?.code === 'ENOENT' ? 127 : stopReason || failure ? 1 : code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: detail ? `${err}${err ? '\n' : ''}${detail}` : err });
      };
      const stop = (reason: string): void => {
        if (stopReason || settled) return;
        stopReason = reason;
        if (opts.killGraceMs) child.kill('SIGTERM');
        else signalGroup('SIGTERM');
        escalation = setTimeout(() => {
          signalGroup('SIGKILL');
          // A descendant can retain the pipes or a process can be stuck in kernel I/O.
          child.stdout.destroy();
          child.stderr.destroy();
          child.stdin.destroy();
          child.unref();
          finish(1);
        }, opts.killGraceMs ?? 1000);
      };
      const abort = () => stop('interrupted');
      // REMOTEIO0337 (prod 16.12: "host pc: sh failed: ETIMEDOUT after 20000ms" while the Mac watch tick was slow): after a stalled event
      // loop the timers run before the I/O of a child that already ended, so a finished command was killed as timed out. A timer that
      // fires more than TIMER_STALL_SLACK_MS late waits one short grace (at most 3 times) for the pending I/O before it stops the child.
      let due = performance.now() + timeoutMs, rearms = 0;
      const expire = (): void => {
        if (performance.now() - due > TIMER_STALL_SLACK_MS && rearms < 3) {
          rearms++;
          due = performance.now() + TIMER_STALL_GRACE_MS;
          timeout = setTimeout(expire, TIMER_STALL_GRACE_MS);
          return;
        }
        stop(`ETIMEDOUT after ${timeoutMs}ms`);
      };
      let timeout = setTimeout(expire, timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      const collect = (into: Buffer[], chunk: Buffer): void => {
        size += chunk.length;
        if (size > 64 * 1024 * 1024) {
          failure = new Error('command output exceeded 64 MiB');
          signalGroup('SIGKILL');
        } else into.push(chunk);
      };
      child.stdout.on('data', (chunk: Buffer) => collect(stdout, chunk));
      child.stderr.on('data', (chunk: Buffer) => collect(stderr, chunk));
      child.on('error', (error: NodeJS.ErrnoException) => { failure = error; });
      child.on('close', (code) => {
        if (stopReason || opts.cleanProcessGroup) signalGroup('SIGKILL');
        finish(code ?? 1);
      });
      child.stdin.on('error', () => { /* a child that exits before reading stdin may close the pipe */ });
      child.stdin.end(opts.input);
    });
  }

  async mkdir(dir: string): Promise<void> {
    fs.mkdirSync(dir, { recursive: true });
  }

  private async writeLocked(file: string, operation: () => void | Promise<void>): Promise<void> {
    let entered = false;
    try { await withStateWriteLock(path.basename(file) === 'TASK.md' ? taskLock(file) : `${file}.write.lock`, async () => {
      entered = true;
      try { await operation(); } catch (error) { noteStateWriteFailure(file, error); throw error; }
    }); } catch (error) { if (!entered) noteStateWriteFailure(file, error); throw error; }
  }

  async writeFile(file: string, content: string): Promise<void> {
    await this.writeLocked(file, () => atomicWriteFileAsync(file, content));
  }

  async appendFile(file: string, content: string): Promise<void> {
    // WATCHOVERLOAD0328: a log or journal append is one O_APPEND write. The copy-and-replace read and rewrote the whole file (an 11 MB
    // watch log) with fsync for each line, under the write lock that queue starts also wait for: under load the log alone timed out
    // every stage. TASK.md (a record with a header) keeps the atomic replace.
    await this.writeLocked(file, () => path.basename(file) === 'TASK.md' ? atomicAppendFileAsync(file, content) : appendJournalFile(file, content));
  }

  async copyFile(src: string, dest: string): Promise<void> {
    await this.writeLocked(dest, async () => atomicWriteFileAsync(dest, await fs.promises.readFile(src)));
  }

  async rename(from: string, to: string): Promise<void> {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
  }

  async chmod(file: string, mode: number): Promise<void> {
    await fs.promises.chmod(file, mode);
  }

  async remove(target: string): Promise<void> {
    await fs.promises.rm(target, { recursive: true, force: true });
  }

  async symlink(target: string, linkPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    try {
      if (fs.lstatSync(linkPath).isSymbolicLink()) fs.unlinkSync(linkPath);
    } catch {
      // nothing at linkPath yet
    }
    fs.symlinkSync(target, linkPath);
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  now(): number {
    return Date.now();
  }

  note(): void {}
}

export interface RecordedCall {
  /** One-line, shell-style rendering of the call. */
  line: string;
  input?: string;
}

export interface RecordingOptions {
  readRunner?: Runner;
  /** `true` (default) for --dry-run. Tests that exercise polling pass `false`. */
  dryRun?: boolean;
  /** Scripted answers for commands; return undefined to fall back to the default (success, empty output). */
  respond?: (cmd: string, args: string[], opts: ExecOptions) => Partial<ExecResult> | undefined;
  /** Called with every printable line as it is recorded (the CLI passes console.log here). */
  emit?: (line: string) => void;
  /** Start of the fake clock, in ms. `sleep` advances it instantly. */
  startTime?: number;
}

/** Records the commands agentctl would run instead of running them. */
export class RecordingRunner implements Runner {
  readonly dryRun: boolean;
  readonly calls: RecordedCall[] = [];
  readonly queries: string[] = [];
  readonly notes: string[] = [];
  /** Content of every file the run would have written, by path. */
  readonly written = new Map<string, string>();
  /** Everything the run would have appended to files, by path. */
  readonly appended = new Map<string, string>();
  private clock: number;
  private readonly readRunner: Runner | undefined;
  private respond: RecordingOptions['respond'];
  private emit: RecordingOptions['emit'];

  constructor(options: RecordingOptions = {}) {
    this.dryRun = options.dryRun ?? true;
    this.readRunner = options.readRunner;
    this.respond = options.respond;
    this.emit = options.emit;
    this.clock = options.startTime ?? Date.UTC(2026, 9, 31, 12, 0, 0);
  }

  /** The recorded mutating commands, one line each. */
  get commands(): string[] {
    return this.calls.map((c) => c.line);
  }

  private record(line: string, input?: string): void {
    this.calls.push(input === undefined ? { line } : { line, input });
    if (!this.emit) return;
    this.emit(line);
    if (input !== undefined) {
      this.emit(`# stdin of the command above:`);
      for (const l of input.split('\n')) this.emit(`#   ${l}`);
    }
  }

  async exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const line = opts.cwd ? `(cd ${shellLine(opts.cwd, [])} && ${shellLine(cmd, args)})` : shellLine(cmd, args);
    const scripted = this.respond?.(cmd, args, opts);
    if (opts.readOnly) {
      this.queries.push(line);
      if (this.readRunner && !scripted) return this.readRunner.exec(cmd, args, opts);
      // dryResult is only the stand-in for a dry run; a scripted (test) answer always wins.
      return { code: 0, stdout: '', stderr: '', ...(this.dryRun ? opts.dryResult : undefined), ...scripted };
    }
    this.record(line, opts.input);
    return { code: 0, stdout: '', stderr: '', ...scripted };
  }

  async mkdir(dir: string): Promise<void> {
    this.record(`mkdir -p ${shellLine(dir, [])}`);
  }

  async writeFile(file: string, content: string): Promise<void> {
    this.written.set(file, content);
    this.record(`write ${shellLine(file, [])} (${Buffer.byteLength(content)} bytes)`);
  }

  async appendFile(file: string, content: string): Promise<void> {
    this.appended.set(file, (this.appended.get(file) ?? '') + content);
    this.record(`append ${shellLine(file, [])} (${Buffer.byteLength(content)} bytes)`);
  }

  async copyFile(src: string, dest: string): Promise<void> {
    this.record(`cp ${shellLine(src, [])} ${shellLine(dest, [])}`);
  }

  async rename(from: string, to: string): Promise<void> {
    this.record(`mv ${shellLine(from, [])} ${shellLine(to, [])}`);
  }

  async chmod(file: string, mode: number): Promise<void> {
    this.record(shellLine('chmod', [octalMode(mode), file]));
  }

  async remove(target: string): Promise<void> {
    this.record(`rm -rf ${shellLine(target, [])}`);
  }

  async symlink(target: string, linkPath: string): Promise<void> {
    this.record(`ln -sfn ${shellLine(target, [])} ${shellLine(linkPath, [])}`);
  }

  async sleep(ms: number): Promise<void> {
    this.clock += ms;
  }

  now(): number {
    return this.clock;
  }

  note(message: string): void {
    this.notes.push(message);
    this.emit?.(`# ${message}`);
  }
}
