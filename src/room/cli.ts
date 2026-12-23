import type { Command } from 'commander';
import type { GlobalConfig } from '../core/config.ts';
import { promptPreamble, speedLaunchArgs } from '../core/speed.ts';
import { AgentctlError } from '../core/util.ts';
import { nextStep, RoomEngine } from './engine.ts';
import { DEFAULT_ROOM_PORT, entryLine, serveRooms } from './server.ts';
import { DISPLAY, listRooms, parseSettings, RoomStore } from './store.ts';

/*
 * ROOM0345: `agentctl room …`. The commands run on the owner's terminal; a turn runs in the process that holds the room's run
 * lock (`room say` in the foreground, or `room serve`).
 */

export interface RoomCliDeps {
  line: (text: string) => void;
  stderr: (text: string) => void;
  guarded: (fn: (...args: any[]) => Promise<void>) => (...args: any[]) => Promise<void>;
  config: () => GlobalConfig;
  env: NodeJS.ProcessEnv;
  readStdin: () => string;
  /** Tests stop `room serve` without a signal. */
  serveUntil?: () => Promise<void>;
}

/** The engine of this machine: the CLIs on PATH (AGENTCTL_ROOM_CLAUDE_BIN / AGENTCTL_ROOM_CODEX_BIN override), Codex pinned to Standard. */
export function engineFor(config: GlobalConfig, env: NodeJS.ProcessEnv = process.env, pollMs?: number): RoomEngine {
  const codexPreamble = promptPreamble(config, 'codex');
  return new RoomEngine({
    stateDir: config.stateDir,
    bins: { claude: env.AGENTCTL_ROOM_CLAUDE_BIN || 'claude', codex: env.AGENTCTL_ROOM_CODEX_BIN || 'codex' },
    env: { ...(config.agents.claude?.env ? { claude: config.agents.claude.env } : {}), ...(config.agents.codex?.env ? { codex: config.agents.codex.env } : {}) },
    ...(codexPreamble ? { codexPreamble } : {}),
    codexArgs: speedLaunchArgs(config, 'codex'),
    ...(pollMs ? { pollMs } : {}),
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function registerRoomCommands(program: Command, d: RoomCliDeps): void {
  const room = program.command('room')
    .description('ROOM: a live conversation of you, Claude and ChatGPT (Codex). You write once; agentctl relays every message to both models through their CLIs (your subscriptions, no API keys), and they answer in turn. Without a subcommand: the rooms.');

  const showList = async (opts: { json?: boolean }) => {
    const rooms = listRooms(d.config().stateDir).map((r) => {
      const m = r.meta(), s = r.status(), all = r.entries();
      return { name: r.name, state: s.state, ...(s.model ? { model: s.model } : {}), messages: all.filter((e) => e.kind === 'message').length, last: all.at(-1)?.at ?? m.created, claude: m.claudeEffective ?? m.settings.claudeModel, codex: `${m.settings.codexModel}/${m.settings.codexEffort}`, rounds: m.settings.rounds };
    });
    if (opts.json) return d.line(JSON.stringify({ rooms }, null, 2));
    if (!rooms.length) return d.line('No rooms. agentctl room new <name> creates one.');
    for (const r of rooms) d.line(`${r.name.padEnd(20)} ${r.state === 'working' ? `working (${DISPLAY[r.model ?? 'claude']})` : 'idle'.padEnd(17)}  ${String(r.messages).padStart(4)} msg  last ${r.last.slice(0, 16).replace('T', ' ')}  claude ${r.claude}  codex ${r.codex}  rounds ${r.rounds}`);
  };

  room.command('list', { isDefault: true })
    .description('The rooms: state (idle or which model is working), messages, last activity and models.')
    .option('--json', 'machine-readable output')
    .action(d.guarded(showList));

  room.command('new')
    .description('Create a room. Defaults: Claude claude-opus-5-6 (falls back to the opus alias when the CLI rejects it), Codex gpt-6.3-astra effort high, 2 auto-rounds.')
    .argument('<name>', 'room name: lower-case letters, digits and hyphens')
    .option('--claude-model <model>', 'Claude model (default claude-opus-5-6)')
    .option('--codex-model <model>', 'Codex model (default gpt-6.3-astra)')
    .option('--codex-effort <effort>', 'Codex reasoning effort: minimal, low, medium, high (default), xhigh')
    .option('--rounds <n>', 'extra rounds the models may answer each other after your message, 0–5 (default 2)')
    .option('--timeout <s>', 'seconds one model answer may take, 5–3600 (default 600)')
    .action(d.guarded(async (name: string, opts: { claudeModel?: string; codexModel?: string; codexEffort?: string; rounds?: string; timeout?: string }) => {
      const store = new RoomStore(d.config().stateDir, name);
      const meta = store.create(parseSettings(opts));
      const s = meta.settings;
      d.line(`Room ${name} created: Claude ${s.claudeModel}, ChatGPT ${s.codexModel}/${s.codexEffort}, ${s.rounds} auto-round${s.rounds === 1 ? '' : 's'}, timeout ${s.timeoutS} s.`);
      d.line(`Next: agentctl room serve (page on http://127.0.0.1:${DEFAULT_ROOM_PORT}/) or agentctl room say ${name} "…"`);
    }));

  room.command('say')
    .description('Write to the room and wait for the answers (printed as they come). A turn already running elsewhere (room serve) is interrupted and answers there; Ctrl+C stops the turn.')
    .argument('<name>', 'room name')
    .argument('<text...>', 'your message ("-" reads it from stdin)')
    .action(d.guarded(async (name: string, words: string[]) => {
      const config = d.config();
      const engine = engineFor(config, d.env);
      const text = words.length === 1 && words[0] === '-' ? d.readStdin() : words.join(' ');
      const own = engine.say(name, text);
      const store = engine.store(name);
      let printed = own.id;
      const flush = () => { for (const e of store.entries()) if (e.id > printed) { d.line(entryLine(e)); printed = e.id; } };
      const ticker = setInterval(flush, 200);
      const onSignal = () => { engine.stop(name); engine.shutdown(); };
      process.once('SIGINT', onSignal);
      try {
        for (;;) {
          const r = await engine.run(name);
          if (r === 'done' && !nextStep(store.entries(), store.meta())) break;
          if (r === 'busy') {
            await sleep(300);
            if (!nextStep(store.entries(), store.meta()) && store.status().state === 'idle') break;
          }
        }
      } finally { clearInterval(ticker); process.removeListener('SIGINT', onSignal); flush(); }
    }));

  room.command('show')
    .description('The transcript of a room, oldest first, and who is working now.')
    .argument('<name>', 'room name')
    .option('--last <n>', 'only the last n entries', (v) => Number(v))
    .option('--json', 'machine-readable: settings, status and entries')
    .action(d.guarded(async (name: string, opts: { last?: number; json?: boolean }) => {
      const store = new RoomStore(d.config().stateDir, name);
      const meta = store.meta(), status = store.status();
      let entries = store.entries();
      if (opts.last !== undefined) {
        if (!Number.isInteger(opts.last) || opts.last < 1) throw new AgentctlError('--last must be a positive whole number');
        entries = entries.slice(-opts.last);
      }
      if (opts.json) return d.line(JSON.stringify({ name, settings: meta.settings, sessions: meta.sessions, claudeEffective: meta.claudeEffective, status, entries }, null, 2));
      d.line(`Room ${name}: ${status.state === 'working' ? `${DISPLAY[status.model ?? 'claude']} is answering` : 'idle'}; Claude ${meta.claudeEffective ?? meta.settings.claudeModel}, ChatGPT ${meta.settings.codexModel}/${meta.settings.codexEffort}, ${meta.settings.rounds} auto-rounds`);
      for (const e of entries) d.line(entryLine(e));
    }));

  room.command('stop')
    .description('Stop the turn of a room: the model answering now is stopped and nobody answers until your next message.')
    .argument('<name>', 'room name')
    .action(d.guarded(async (name: string) => {
      const engine = engineFor(d.config(), d.env);
      engine.stop(name);
      d.line(`Stopped the turn of ${name}.`);
    }));

  room.command('serve')
    .description('The local page of the rooms (transcript, who is typing, input, Stop) on http://127.0.0.1:<port>/, live over SSE. Bound to the loopback interface only; runs the turns of every room until Ctrl+C.')
    .option('--port <port>', `port (default ${DEFAULT_ROOM_PORT}; 0 picks a free one)`)
    .option('--host <host>', 'loopback address to bind: 127.0.0.1 (default), localhost or ::1; any other is refused')
    .action(d.guarded(async (opts: { port?: string; host?: string }) => {
      const port = opts.port === undefined ? DEFAULT_ROOM_PORT : Number(opts.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new AgentctlError('--port must be a port number (0–65535)');
      const engine = engineFor(d.config(), d.env);
      const server = await serveRooms(engine, { port, ...(opts.host ? { host: opts.host } : {}) });
      d.line(`ROOM page: ${server.url}  (Ctrl+C stops)`);
      await (d.serveUntil?.() ?? new Promise<void>((resolve) => { process.once('SIGINT', () => resolve()); process.once('SIGTERM', () => resolve()); }));
      await server.close();
    }));
}
