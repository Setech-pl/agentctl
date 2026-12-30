import { spawn } from 'node:child_process';
import type { RoomModel } from './store.ts';

/*
 * ROOM0345: one turn of a model through its CLI, on the owner's subscription (no API key):
 *   claude -p [--resume <session>] --model <m> --output-format json --tools "" --strict-mcp-config   (prompt on stdin)
 *   codex exec [resume <session>] --json --skip-git-repo-check -c model=… -c model_reasoning_effort=… -c sandbox_mode="read-only"
 *     -c approval_policy="never" <Standard-speed overrides> -                                        (prompt on stdin)
 * The first call creates the session; its id comes back in the output (claude session_id, codex thread.started thread_id).
 */

export interface CallOrder {
  model: RoomModel;
  bin: string;
  modelId: string;
  effort?: string;
  session?: string;
  prompt: string;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Extra codex arguments (the Standard-speed overrides of speedLaunchArgs). */
  extraArgs?: string[];
}

export type CallFailure = 'timeout' | 'cancelled' | 'limit' | 'model' | 'failed';
export type CallResult =
  | { ok: true; text: string; session?: string; ms: number }
  | { ok: false; failure: CallFailure; message: string; session?: string; ms: number };

export function claudeArgs(o: Pick<CallOrder, 'modelId' | 'session'>): string[] {
  return ['-p', ...(o.session ? ['--resume', o.session] : []), '--model', o.modelId, '--output-format', 'json', '--tools', '', '--strict-mcp-config'];
}

const toml = (v: string): string => JSON.stringify(v);
export function codexArgs(o: Pick<CallOrder, 'modelId' | 'effort' | 'session' | 'extraArgs'>): string[] {
  const options = ['--json', '--skip-git-repo-check', '-c', `model=${toml(o.modelId)}`, ...(o.effort ? ['-c', `model_reasoning_effort=${toml(o.effort)}`] : []),
    '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', ...(o.extraArgs ?? [])];
  return o.session ? ['exec', 'resume', ...options, o.session, '-'] : ['exec', ...options, '-'];
}

const LIMIT = /usage limit|rate limit|hit your limit|limit reached|quota|too many requests|\b429\b|out of (?:credits|extra usage)/i;
const MODEL = /selected model|model[^\n]{0,60}(?:not found|does not exist|not exist|invalid|unknown|not supported|not available|unavailable)|(?:unknown|invalid|unsupported) model/i;

export function classify(message: string): CallFailure {
  if (LIMIT.test(message)) return 'limit';
  if (MODEL.test(message)) return 'model';
  return 'failed';
}

/** The answer of `claude -p --output-format json`: one JSON object (the last JSON line, when the CLI printed more). */
export function parseClaude(stdout: string): { text?: string; session?: string; error?: string } {
  const lines = stdout.trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const j = JSON.parse(line) as Record<string, unknown>;
      const session = typeof j.session_id === 'string' ? j.session_id : undefined;
      const result = typeof j.result === 'string' ? j.result : undefined;
      if (j.is_error === true || (typeof j.subtype === 'string' && j.subtype !== 'success')) return { session, error: result || String(j.subtype ?? 'error') };
      if (result !== undefined) return { text: result, session };
    } catch { /* not JSON */ }
  }
  try {
    const j = JSON.parse(stdout) as Record<string, unknown>;
    if (typeof j.result === 'string') return { text: j.result, session: typeof j.session_id === 'string' ? j.session_id : undefined };
  } catch { /* fall through */ }
  return {};
}

/** The JSONL events of `codex exec --json`: thread.started (the session), item.completed agent_message (the answer), error / turn.failed. */
export function parseCodex(stdout: string): { text?: string; session?: string; error?: string } {
  let text: string | undefined, session: string | undefined, error: string | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let j: Record<string, unknown>;
    try { j = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (j.type === 'thread.started' && typeof j.thread_id === 'string') session = j.thread_id;
    const item = j.item as Record<string, unknown> | undefined;
    if (j.type === 'item.completed' && item && (item.type === 'agent_message' || item.item_type === 'assistant_message') && typeof item.text === 'string') text = item.text;
    if (j.type === 'error' && typeof j.message === 'string') error = j.message;
    const failed = j.error as Record<string, unknown> | undefined;
    if (j.type === 'turn.failed') error = typeof failed?.message === 'string' ? failed.message : 'turn failed';
  }
  return { ...(text !== undefined ? { text } : {}), ...(session ? { session } : {}), ...(error !== undefined && text === undefined ? { error } : {}) };
}

const tail = (s: string, n = 600): string => { const t = s.trim(); return t.length > n ? `…${t.slice(-n)}` : t; };

/** Run one CLI call: the prompt on stdin, killed (whole process group) on timeout or cancellation. Never throws. */
export function callModel(o: CallOrder, now: () => number = Date.now): Promise<CallResult> {
  const args = o.model === 'claude' ? claudeArgs(o) : codexArgs(o);
  const started = now();
  return new Promise((resolve) => {
    let stdout = '', stderr = '', settled = false, why: 'timeout' | 'cancelled' | undefined;
    const done = (r: CallResult) => { if (!settled) { settled = true; clearTimeout(timer); o.signal?.removeEventListener('abort', onAbort); resolve(r); } };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(o.bin, args, { cwd: o.cwd, env: { ...process.env, ...o.env }, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    } catch (e) {
      return done({ ok: false, failure: 'failed', message: `${o.bin} could not start: ${(e as Error).message}`, ms: 0 });
    }
    const kill = (signal: NodeJS.Signals) => {
      try { if (child.pid !== undefined && process.platform !== 'win32') process.kill(-child.pid, signal); else child.kill(signal); } catch { /* gone */ }
    };
    const stop = (reason: 'timeout' | 'cancelled') => { why = reason; kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 3000).unref(); };
    const onAbort = () => stop('cancelled');
    const timer = setTimeout(() => stop('timeout'), o.timeoutMs);
    if (o.signal?.aborted) onAbort(); else o.signal?.addEventListener('abort', onAbort);
    child.stdout?.setEncoding('utf8').on('data', (d: string) => { if (stdout.length < 4_000_000) stdout += d; });
    child.stderr?.setEncoding('utf8').on('data', (d: string) => { if (stderr.length < 200_000) stderr += d; });
    child.stdin?.on('error', () => { /* the CLI closed stdin early */ });
    child.stdin?.end(o.prompt);
    child.on('error', (e) => done({ ok: false, failure: 'failed', message: `${o.bin} could not start: ${e.message}`, ms: now() - started }));
    child.on('close', (code) => {
      const ms = now() - started;
      const parsed = o.model === 'claude' ? parseClaude(stdout) : parseCodex(stdout);
      const session = parsed.session ? { session: parsed.session } : {};
      if (why === 'timeout') return done({ ok: false, failure: 'timeout', message: `no answer within ${Math.round(o.timeoutMs / 1000)} s (stopped)`, ...session, ms });
      if (why === 'cancelled') return done({ ok: false, failure: 'cancelled', message: 'cancelled', ...session, ms });
      if (parsed.text !== undefined && !parsed.error && code === 0) return done({ ok: true, text: parsed.text, ...session, ms });
      const message = parsed.error ?? (tail(stderr) || tail(stdout) || `exit code ${code}`);
      done({ ok: false, failure: classify(`${message}\n${stderr}`), message: code && !parsed.error ? `exit code ${code}: ${message}` : message, ...session, ms });
    });
  });
}
