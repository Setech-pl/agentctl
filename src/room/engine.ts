import { callModel } from './adapters.ts';
import type { CallOrder, CallResult } from './adapters.ts';
import { DISPLAY, MAX_TEXT, MODELS, RoomStore, roomCwd } from './store.ts';
import type { RoomEntry, RoomMeta, RoomModel } from './store.ts';
import { AgentctlError } from '../core/util.ts';

/*
 * ROOM0345: the turn scheduler. The transcript is the source of truth: the next step is computed from it every time, so a
 * runner that restarts (or another process) continues where the last one stopped.
 *  - Owner turn k (k-th owner message): odd k → Claude first, even k → ChatGPT first; the second model sees the first answer.
 *  - Then up to `rounds` extra rounds in the same order, while there is something new: a model is called only when the others
 *    said something it has not seen; a round in which both models PASS (or fail) ends the turn.
 *  - A newer owner message interrupts the call in flight and starts a new turn; a stop entry ends the turn at once.
 */

export interface Step { model: RoomModel; step: number; round: number; owner: RoomEntry }

const isModel = (a: string): a is RoomModel => (MODELS as readonly string[]).includes(a);
export const isPass = (text: string): boolean => /^\s*\**PASS\**[.!]?\s*$/i.test(text);

/** Messages of the others (owner and the other model) that `model` has not been sent yet. */
export function unseenFor(entries: RoomEntry[], meta: RoomMeta, model: RoomModel): RoomEntry[] {
  return entries.filter((e) => e.id > (meta.seen[model] ?? 0) && e.kind === 'message' && e.author !== model && e.author !== 'system');
}

export function nextStep(entries: RoomEntry[], meta: RoomMeta): Step | undefined {
  let last = -1, turn = 0;
  entries.forEach((e, i) => { if (e.author === 'owner' && e.kind === 'message') { last = i; turn++; } });
  if (last < 0) return undefined;
  const after = entries.slice(last + 1);
  if (after.some((e) => e.kind === 'stop')) return undefined;
  const answers = after.filter((e) => isModel(e.author) && !e.late && (e.kind === 'message' || e.kind === 'pass' || e.kind === 'error'));
  const s = answers.length;
  if (s >= 2 * (1 + meta.settings.rounds)) return undefined;
  if (s >= 2 && answers.slice(-2).every((e) => e.kind !== 'message')) return undefined;
  const order: RoomModel[] = turn % 2 === 1 ? ['claude', 'codex'] : ['codex', 'claude'];
  const model = order[s % 2]!;
  if (!unseenFor(entries, meta, model).length) return undefined;
  return { model, step: s, round: Math.floor(s / 2), owner: entries[last]! };
}

export function preamble(room: string, model: RoomModel, extra?: string): string {
  const me = DISPLAY[model];
  return [
    ...(extra ? [extra] : []),
    `You are ${me} in "${room}", a live three-way chat room run by agentctl: the Owner (a human), Claude (Anthropic) and ChatGPT (OpenAI, through Codex). ` +
    'agentctl relays every message to both models, so each of you sees the whole conversation; below are only the messages you have not seen yet. ' +
    'Reply concisely, in the language the Owner uses, and address the others by name. If you have nothing to add, reply exactly PASS. ' +
    'Do not use tools, run commands or edit files: answer in text (Markdown) only.',
  ].join('\n\n');
}

export function buildPrompt(room: string, model: RoomModel, unseen: RoomEntry[], first: boolean, extra?: string): string {
  const body = unseen.map((e) => `[${DISPLAY[e.author]}]\n${e.text.length > MAX_TEXT ? `${e.text.slice(0, MAX_TEXT)}…` : e.text}`).join('\n\n');
  return `${preamble(room, model, extra)}\n\n${first ? 'The conversation so far:' : 'New messages since your last turn:'}\n\n${body}\n\nYour turn, ${DISPLAY[model]}: reply now, or exactly PASS.\n`;
}

export interface EngineOptions {
  stateDir: string;
  bins?: Partial<Record<RoomModel, string>>;
  env?: Partial<Record<RoomModel, NodeJS.ProcessEnv>>;
  /** The paragraph before every Codex prompt (PREAMBLE0277-CODEX, providers_config.codex.prompt_preamble). */
  codexPreamble?: string;
  /** The Standard-speed overrides (SPEED0277-GUARD speedLaunchArgs). */
  codexArgs?: string[];
  /** How often a running call checks the transcript for a stop or a newer owner message. */
  pollMs?: number;
  /** Tests replace the CLI call. */
  call?: (o: CallOrder) => Promise<CallResult>;
}

const LOST_SESSION = /no conversation found|session not found|thread not found|no (?:rollout|session) found|could not find (?:session|thread)/i;

export class RoomEngine {
  readonly options: EngineOptions;
  private readonly active = new Map<string, AbortController>();
  private closed = false;
  constructor(options: EngineOptions) { this.options = options; }

  store(name: string): RoomStore {
    const s = new RoomStore(this.options.stateDir, name);
    s.meta();
    return s;
  }

  say(name: string, text: string): RoomEntry {
    const t = text.replace(/\r\n/g, '\n').trim();
    if (!t) throw new AgentctlError('empty message');
    if (t.length > MAX_TEXT) throw new AgentctlError(`message too long (${t.length} characters, at most ${MAX_TEXT})`);
    const entry = this.store(name).append({ author: 'owner', kind: 'message', text: t });
    this.active.get(name)?.abort('owner');
    return entry;
  }

  stop(name: string): RoomEntry {
    const entry = this.store(name).append({ author: 'system', kind: 'stop', text: 'The owner stopped the turn.' });
    this.active.get(name)?.abort('stop');
    return entry;
  }

  /** Stop every call in flight of this process and start no new one (the server or the CLI exits). */
  shutdown(): void {
    this.closed = true;
    for (const c of this.active.values()) c.abort('shutdown');
  }

  /** Is a turn of this room running in this process? */
  running(name: string): boolean { return this.active.has(name); }

  /**
   * Run the pending steps of the room. 'done': nothing is left; 'busy': another process (or call) runs the room now and
   * will see the new entries itself.
   */
  async run(name: string): Promise<'done' | 'busy'> {
    if (this.closed) return 'done';
    if (this.active.has(name)) return 'busy';
    const store = this.store(name);
    for (;;) {
      const release = store.tryRunLock();
      if (!release) return 'busy';
      try { await this.loop(store); }
      finally { this.active.delete(name); store.setStatus({ state: 'idle', since: new Date().toISOString() }); release(); }
      // An entry written while the lock was being released: run it now (the writer saw the lock still held).
      if (this.closed || !nextStep(store.entries(), store.meta())) return 'done';
    }
  }

  private async loop(store: RoomStore): Promise<void> {
    const call = this.options.call ?? ((o: CallOrder) => callModel(o));
    let retries = 0;
    while (!this.closed) {
      const entries = store.entries();
      const meta = store.meta();
      const step = nextStep(entries, meta);
      if (!step) return;
      const { model } = step;
      const unseen = unseenFor(entries, meta, model);
      const sentUpTo = entries.at(-1)!.id;
      const modelId = model === 'claude' ? (meta.claudeEffective ?? meta.settings.claudeModel) : meta.settings.codexModel;
      const controller = new AbortController();
      this.active.set(store.name, controller);
      store.setStatus({ state: 'working', model, since: new Date().toISOString(), pid: process.pid });
      // Another process may write a stop or a newer owner message: watch the transcript while the CLI works.
      let size = store.size();
      const watcher = setInterval(() => {
        const now = store.size();
        if (now === size) return;
        size = now;
        const later = store.entries().filter((e) => e.id > sentUpTo);
        if (later.some((e) => e.kind === 'stop' || (e.author === 'owner' && e.kind === 'message'))) controller.abort('transcript');
      }, this.options.pollMs ?? 250);
      let result: CallResult;
      try {
        result = await call({
          model, bin: this.options.bins?.[model] ?? model, modelId, ...(model === 'codex' ? { effort: meta.settings.codexEffort, extraArgs: this.options.codexArgs ?? [] } : {}),
          ...(meta.sessions[model] ? { session: meta.sessions[model] } : {}),
          prompt: buildPrompt(store.name, model, unseen, !meta.sessions[model], model === 'codex' ? this.options.codexPreamble : undefined),
          cwd: roomCwd(store.dir), timeoutMs: meta.settings.timeoutS * 1000, signal: controller.signal, ...(this.options.env?.[model] ? { env: this.options.env[model] } : {}),
        });
      } finally { clearInterval(watcher); }
      if (!result.ok && result.failure === 'cancelled') { retries = 0; continue; }
      if (result.ok) {
        retries = 0;
        store.updateMeta((m) => { m.seen[model] = sentUpTo; if (result.session) m.sessions[model] = result.session; });
        // The owner wrote meanwhile (the call ended before it could be interrupted): the answer is kept, marked late, and does not
        // count as a step of the owner's new turn.
        const late = store.entries().some((e) => e.id > sentUpTo && (e.kind === 'stop' || (e.author === 'owner' && e.kind === 'message')));
        const pass = isPass(result.text);
        store.append({ author: model, kind: pass ? 'pass' : 'message', text: pass ? 'PASS' : result.text, model: modelId, ms: result.ms, ...(late ? { late: true } : {}) });
        continue;
      }
      if (result.session && !meta.sessions[model]) store.updateMeta((m) => { m.sessions[model] = result.session; });
      if (model === 'claude' && result.failure === 'model' && modelId !== meta.settings.claudeFallback && retries === 0) {
        retries++;
        store.updateMeta((m) => { m.claudeEffective = m.settings.claudeFallback; });
        store.append({ author: 'system', kind: 'note', text: `The Claude CLI rejected the model ${modelId}; using ${meta.settings.claudeFallback} in this room.` });
        continue;
      }
      if (meta.sessions[model] && LOST_SESSION.test(result.message) && retries === 0) {
        retries++;
        store.updateMeta((m) => { delete m.sessions[model]; m.seen[model] = 0; });
        store.append({ author: 'system', kind: 'note', text: `${DISPLAY[model]} lost its session; starting a new one with the whole conversation.` });
        continue;
      }
      retries = 0;
      const why = result.failure === 'limit' ? 'usage limit' : result.failure === 'timeout' ? 'timeout' : result.failure === 'model' ? 'model rejected' : 'CLI error';
      store.append({ author: model, kind: 'error', text: `${DISPLAY[model]} could not answer (${why}): ${result.message}`, model: modelId, ms: result.ms });
    }
  }
}
