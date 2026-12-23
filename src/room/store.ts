import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from '../core/atomic-file.ts';
import { tryFileLock, withFileLockSync } from '../core/file-lock.ts';
import { AgentctlError, isObject } from '../core/util.ts';

/*
 * ROOM0345: the store of a ROOM, a live conversation of the owner with Claude and ChatGPT (Codex).
 * One directory per room under `<state_dir>/rooms/<name>/`:
 *   room.json        settings and the models' sessions and read positions,
 *   transcript.jsonl one entry per line, append-only (the source of truth of the scheduler),
 *   status.json      who is working now (typing indicator),
 *   run.lock         held by the one process that runs the turns of the room,
 *   cwd/             the empty working directory of the models' CLIs (no repository, nothing to edit).
 */

export const MODELS = ['claude', 'codex'] as const;
export type RoomModel = typeof MODELS[number];
export type RoomAuthor = 'owner' | RoomModel | 'system';
/** message: text of an author; pass: a model chose to stay silent; error: a CLI call failed; stop: the owner stopped the turn; note: agentctl's remark. */
export type EntryKind = 'message' | 'pass' | 'error' | 'stop' | 'note';

export interface RoomEntry {
  id: number;
  at: string;
  author: RoomAuthor;
  kind: EntryKind;
  text: string;
  /** The model id that answered (for claude/codex entries). */
  model?: string;
  /** Duration of the CLI call in ms. */
  ms?: number;
  /** An answer that arrived after a newer owner message: shown, but not a step of the new turn. */
  late?: boolean;
}

export interface RoomSettings {
  claudeModel: string;
  /** Used when the CLI rejects claudeModel. */
  claudeFallback: string;
  codexModel: string;
  codexEffort: string;
  /** Extra rounds the models may talk to each other after an owner message. */
  rounds: number;
  /** Seconds one CLI call may take. */
  timeoutS: number;
}

export interface RoomMeta {
  version: 1;
  name: string;
  created: string;
  settings: RoomSettings;
  /** Session ids of the CLIs (claude session_id, codex thread_id); absent until the first answer. */
  sessions: Partial<Record<RoomModel, string>>;
  /** Id of the last transcript entry each model has been sent. */
  seen: Record<RoomModel, number>;
  /** The Claude model the CLI accepted last (the fallback after a rejection). */
  claudeEffective?: string;
}

export type RoomState = 'idle' | 'working';
export interface RoomStatus { state: RoomState; model?: RoomModel; since: string; pid?: number }

export const DEFAULT_SETTINGS: RoomSettings = {
  claudeModel: 'claude-opus-5-6', claudeFallback: 'opus', codexModel: 'gpt-6.3-astra', codexEffort: 'high', rounds: 2, timeoutS: 600,
};
export const MAX_ROUNDS = 5;
export const MAX_TEXT = 20_000;
export const DISPLAY: Record<RoomAuthor, string> = { owner: 'Owner', claude: 'Claude', codex: 'ChatGPT', system: 'agentctl' };

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
export function checkRoomName(name: string): string {
  if (!NAME.test(name)) throw new AgentctlError(`invalid room name "${name}"`, 'Use 1–40 lower-case letters, digits and hyphens, starting with a letter or digit.');
  return name;
}

export const roomsDir = (stateDir: string): string => path.join(stateDir, 'rooms');
export const roomDir = (stateDir: string, name: string): string => path.join(roomsDir(stateDir), checkRoomName(name));
const metaFile = (dir: string) => path.join(dir, 'room.json');
const transcriptFile = (dir: string) => path.join(dir, 'transcript.jsonl');
const statusFile = (dir: string) => path.join(dir, 'status.json');
const appendLock = (dir: string) => path.join(dir, 'append.lock');
export const runLockFile = (dir: string): string => path.join(dir, 'run.lock');
export const roomCwd = (dir: string): string => path.join(dir, 'cwd');

/** A handle on one room's files; every read goes to disk, so several processes (CLI, serve, MCP) see the same room. */
export class RoomStore {
  readonly name: string;
  readonly dir: string;
  constructor(stateDir: string, name: string) {
    this.name = checkRoomName(name);
    this.dir = roomDir(stateDir, name);
  }

  exists(): boolean { return fs.existsSync(metaFile(this.dir)); }

  create(settings: RoomSettings, now = new Date()): RoomMeta {
    if (this.exists()) throw new AgentctlError(`room ${this.name} already exists`, `agentctl room show ${this.name}`);
    fs.mkdirSync(roomCwd(this.dir), { recursive: true, mode: 0o700 });
    fs.chmodSync(this.dir, 0o700);
    const meta: RoomMeta = { version: 1, name: this.name, created: now.toISOString(), settings, sessions: {}, seen: { claude: 0, codex: 0 } };
    this.writeMeta(meta);
    fs.writeFileSync(transcriptFile(this.dir), '', { mode: 0o600 });
    return meta;
  }

  meta(): RoomMeta {
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(metaFile(this.dir), 'utf8')); }
    catch { throw new AgentctlError(`no room ${this.name}`, 'agentctl room list shows the rooms; agentctl room new <name> creates one.'); }
    if (!isObject(raw) || !isObject(raw.settings)) throw new AgentctlError(`room ${this.name}: room.json is damaged`);
    const meta = raw as unknown as RoomMeta;
    return { ...meta, settings: { ...DEFAULT_SETTINGS, ...meta.settings }, sessions: meta.sessions ?? {}, seen: { claude: meta.seen?.claude ?? 0, codex: meta.seen?.codex ?? 0 } };
  }

  writeMeta(meta: RoomMeta): void {
    atomicWriteFile(metaFile(this.dir), `${JSON.stringify(meta, null, 2)}\n`);
    try { fs.chmodSync(metaFile(this.dir), 0o600); } catch { /* best effort */ }
  }

  /** Change room.json under the append lock (the runner and the CLI may both write it). */
  updateMeta(change: (meta: RoomMeta) => void): RoomMeta {
    return withFileLockSync(appendLock(this.dir), () => { const meta = this.meta(); change(meta); this.writeMeta(meta); return meta; });
  }

  /** Every entry; a torn last line (a writer that died mid-write) is skipped. */
  entries(): RoomEntry[] {
    let text: string;
    try { text = fs.readFileSync(transcriptFile(this.dir), 'utf8'); } catch { return []; }
    const out: RoomEntry[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { const e = JSON.parse(line) as RoomEntry; if (typeof e.id === 'number' && typeof e.text === 'string') out.push(e); } catch { /* torn line */ }
    }
    return out;
  }

  /** Size of the transcript in bytes: a cheap "did anything change" for pollers. */
  size(): number { try { return fs.statSync(transcriptFile(this.dir)).size; } catch { return 0; } }

  append(entry: Omit<RoomEntry, 'id' | 'at'> & { at?: string }): RoomEntry {
    if (entry.text.length > MAX_TEXT * 4) entry = { ...entry, text: `${entry.text.slice(0, MAX_TEXT * 4)}\n…(cut by agentctl)` };
    return withFileLockSync(appendLock(this.dir), () => {
      const all = this.entries();
      const full: RoomEntry = { id: (all.at(-1)?.id ?? 0) + 1, at: entry.at ?? new Date().toISOString(), ...entry } as RoomEntry;
      fs.appendFileSync(transcriptFile(this.dir), `${JSON.stringify(full)}\n`, { mode: 0o600 });
      return full;
    });
  }

  status(): RoomStatus {
    try {
      const s = JSON.parse(fs.readFileSync(statusFile(this.dir), 'utf8')) as RoomStatus;
      // A runner that died leaves "working" behind: only a live pid keeps it.
      if (s.state === 'working' && s.pid !== undefined && !alive(s.pid)) return { state: 'idle', since: s.since };
      return s;
    } catch { return { state: 'idle', since: this.exists() ? this.meta().created : new Date(0).toISOString() }; }
  }

  setStatus(status: RoomStatus): void { atomicWriteFile(statusFile(this.dir), `${JSON.stringify(status)}\n`); }

  /** The run lock: one process runs the turns of a room; undefined when another live process holds it. */
  tryRunLock(): (() => void) | undefined { return tryFileLock(runLockFile(this.dir)); }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

export function listRooms(stateDir: string): RoomStore[] {
  let names: string[];
  try { names = fs.readdirSync(roomsDir(stateDir)); } catch { return []; }
  return names.filter((n) => NAME.test(n)).sort().map((n) => new RoomStore(stateDir, n)).filter((r) => r.exists());
}

export function parseSettings(opts: { claudeModel?: string; codexModel?: string; codexEffort?: string; rounds?: string | number; timeout?: string | number }): RoomSettings {
  const s: RoomSettings = { ...DEFAULT_SETTINGS };
  const model = /^[A-Za-z0-9][A-Za-z0-9._:\-[\]]{0,79}$/;
  if (opts.claudeModel !== undefined) { if (!model.test(opts.claudeModel)) throw new AgentctlError(`invalid --claude-model "${opts.claudeModel}"`); s.claudeModel = opts.claudeModel; }
  if (opts.codexModel !== undefined) { if (!model.test(opts.codexModel)) throw new AgentctlError(`invalid --codex-model "${opts.codexModel}"`); s.codexModel = opts.codexModel; }
  if (opts.codexEffort !== undefined) {
    if (!['minimal', 'low', 'medium', 'high', 'xhigh'].includes(opts.codexEffort)) throw new AgentctlError(`invalid --codex-effort "${opts.codexEffort}"`, 'One of minimal, low, medium, high, xhigh.');
    s.codexEffort = opts.codexEffort;
  }
  if (opts.rounds !== undefined) {
    const n = Number(opts.rounds);
    if (!Number.isInteger(n) || n < 0 || n > MAX_ROUNDS) throw new AgentctlError(`--rounds must be a whole number from 0 to ${MAX_ROUNDS}`);
    s.rounds = n;
  }
  if (opts.timeout !== undefined) {
    const n = Number(opts.timeout);
    if (!Number.isInteger(n) || n < 5 || n > 3600) throw new AgentctlError('--timeout must be a whole number of seconds from 5 to 3600');
    s.timeoutS = n;
  }
  return s;
}
