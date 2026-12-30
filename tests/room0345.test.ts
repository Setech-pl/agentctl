import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RoomEngine, nextStep } from '../src/room/engine.ts';
import { checkLoopback, serveRooms } from '../src/room/server.ts';
import { RoomStore, parseSettings, DEFAULT_SETTINGS } from '../src/room/store.ts';
import type { RoomEntry, RoomModel } from '../src/room/store.ts';
import { claudeArgs, codexArgs, parseCodex } from '../src/room/adapters.ts';
import { MCP_TOOLS } from '../src/core/mcp-tools.ts';
import type { McpDeps } from '../src/core/mcp-tools.ts';
import { speedLaunchArgs } from '../src/core/speed.ts';
import { makeConfig, runCli, useScratch, REPO_ROOT } from './helpers.ts';
import { RecordingRunner } from '../src/core/runner.ts';

/*
 * ROOM0345: the three-way ROOM (owner + Claude + ChatGPT) with fake claude/codex executables (tests/fixtures/room-fake-cli.mjs):
 * ordering, alternation, auto-rounds, PASS, timeout/limit/model errors, stop and interrupt, resume across restarts, SSE, MCP, CLI.
 */

const scratch = useScratch();
const FAKE = path.join(REPO_ROOT, 'tests/fixtures/room-fake-cli.mjs');
let seq = 0;

interface Call { kind: RoomModel; argv: string[]; stdin: string; cwd: string; pid: number }
interface Fixture { stateDir: string; bins: Record<RoomModel, string>; log: string; script: string; calls(): Call[]; engine(extra?: { reject?: string }): RoomEngine; room(name?: string, rounds?: number): RoomStore }

function fixture(responses: { claude?: unknown[]; codex?: unknown[] }): Fixture {
  const dir = scratch.sub(`f${++seq}`);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const bins = {} as Record<RoomModel, string>;
  for (const kind of ['claude', 'codex'] as const) {
    bins[kind] = path.join(bin, kind);
    fs.writeFileSync(bins[kind], `#!/bin/sh\nFAKE_KIND=${kind} exec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
  }
  const log = path.join(dir, 'calls.jsonl');
  const script = path.join(dir, 'script.json');
  fs.writeFileSync(script, JSON.stringify(responses));
  const stateDir = path.join(dir, 'state');
  return {
    stateDir, bins, log, script,
    calls: () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Call); } catch { return []; } },
    engine: (extra = {}) => {
      const env = { FAKE_LOG: log, FAKE_SCRIPT: script, ...(extra.reject ? { FAKE_REJECT_MODEL: extra.reject } : {}) };
      return new RoomEngine({ stateDir, bins, env: { claude: env, codex: env }, codexPreamble: 'Run on the default Codex service tier only.', codexArgs: speedLaunchArgs({}, 'codex'), pollMs: 20 });
    },
    room: (name = 'r', rounds = 2) => { const s = new RoomStore(stateDir, name); s.create({ ...DEFAULT_SETTINGS, rounds }); return s; },
  };
}

const said = (entries: RoomEntry[]) => entries.map((e) => `${e.author}:${e.kind === 'message' ? e.text : e.kind}`);
const waitFor = async (cond: () => boolean, what: string, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); }
};

describe('ROOM0345 scheduler', () => {
  it('runs sequentially: the first owner turn starts with Claude, the second sees the first answer, then 2 auto-rounds', async () => {
    const f = fixture({ claude: ['C1', 'C2', 'C3'], codex: ['X1', 'X2', 'X3'] });
    const room = f.room();
    const engine = f.engine();
    engine.say('r', 'hello both');
    assert.equal(await engine.run('r'), 'done');
    assert.deepEqual(said(room.entries()), ['owner:hello both', 'claude:C1', 'codex:X1', 'claude:C2', 'codex:X2', 'claude:C3', 'codex:X3']);
    const calls = f.calls();
    assert.deepEqual(calls.map((c) => c.kind), ['claude', 'codex', 'claude', 'codex', 'claude', 'codex']);
    // The second model sees the first answer; each later call carries only what that model has not seen.
    assert.match(calls[1]!.stdin, /\[Owner\]\nhello both[\s\S]*\[Claude\]\nC1/);
    assert.doesNotMatch(calls[2]!.stdin, /hello both|\[Claude\]/);
    assert.match(calls[2]!.stdin, /\[ChatGPT\]\nX1/);
    // Preamble: who is in the room, PASS, no tools; Codex additionally gets the Standard-speed rule.
    assert.match(calls[0]!.stdin, /You are Claude in "r"[\s\S]*the Owner \(a human\), Claude \(Anthropic\) and ChatGPT[\s\S]*reply exactly PASS[\s\S]*Do not use tools/);
    assert.match(calls[1]!.stdin, /^Run on the default Codex service tier only\.\n\nYou are ChatGPT/);
    // CLI flags: first call creates the session, later calls resume it.
    assert.deepEqual(calls[0]!.argv, ['-p', '--model', 'claude-opus-5-6', '--output-format', 'json', '--tools', '', '--strict-mcp-config']);
    assert.deepEqual(calls[2]!.argv.slice(0, 3), ['-p', '--resume', 'claude-session-1']);
    assert.deepEqual(calls[1]!.argv.slice(0, 2), ['exec', '--json']);
    assert.ok(calls[1]!.argv.includes('model="gpt-6.3-astra"') && calls[1]!.argv.includes('model_reasoning_effort="high"') && calls[1]!.argv.includes('service_tier="default"') && calls[1]!.argv.includes('sandbox_mode="read-only"'));
    assert.deepEqual(calls[3]!.argv.slice(0, 2), ['exec', 'resume']);
    assert.deepEqual(calls[3]!.argv.slice(-2), ['codex-session-1', '-']);
    assert.ok(calls.every((c) => c.cwd === path.join(room.dir, 'cwd')), 'the CLIs run in the empty room directory');
    // Owner turn 2: ChatGPT goes first.
    fs.writeFileSync(f.script, JSON.stringify({ claude: ['C1', 'C2', 'C3', 'C4'], codex: ['X1', 'X2', 'X3', 'X4'] }));
    engine.say('r', 'next');
    await engine.run('r');
    assert.deepEqual(said(room.entries()).slice(7, 10), ['owner:next', 'codex:X4', 'claude:C4']);
  });

  it('PASS: a model may stay silent; a model with nothing new to read is not called; both passing ends the turn', async () => {
    const f = fixture({ claude: ['C1', 'PASS'], codex: ['X1', 'X2'] });
    const room = f.room();
    const engine = f.engine();
    engine.say('r', 'q');
    await engine.run('r');
    // Claude passed in round 1: ChatGPT has nothing it has not seen, so it is not called and the turn waits for the owner.
    assert.deepEqual(said(room.entries()), ['owner:q', 'claude:C1', 'codex:X1', 'claude:pass']);
    assert.equal(f.calls().length, 3);
    const g = fixture({ claude: ['**PASS**', 'C2'], codex: ['pass.', 'X2'] });
    const room2 = g.room();
    const e2 = g.engine();
    e2.say('r', 'q');
    await e2.run('r');
    assert.deepEqual(said(room2.entries()), ['owner:q', 'claude:pass', 'codex:pass']);
    assert.equal(g.calls().length, 2, 'both passed: no auto-round');
  });

  it('rounds 0: only the two answers to the owner', async () => {
    const f = fixture({ claude: ['C1', 'C2'], codex: ['X1', 'X2'] });
    const room = f.room('r', 0);
    const engine = f.engine();
    engine.say('r', 'q');
    await engine.run('r');
    assert.deepEqual(said(room.entries()), ['owner:q', 'claude:C1', 'codex:X1']);
  });

  it('a timeout, a usage limit and a CLI failure become clear errors in the transcript; the other model still answers', async () => {
    const f = fixture({ claude: [{ sleep: 30_000, text: 'late' }], codex: [{ limit: true }] });
    const room = f.room('r', 0);
    room.updateMeta((m) => { m.settings.timeoutS = 0.3; });
    const engine = f.engine();
    engine.say('r', 'q');
    await engine.run('r');
    const [, claude, codex] = room.entries();
    assert.equal(claude!.kind, 'error');
    assert.match(claude!.text, /^Claude could not answer \(timeout\): no answer within 0 s/);
    assert.equal(codex!.kind, 'error');
    assert.match(codex!.text, /^ChatGPT could not answer \(usage limit\): You've hit your usage limit/);
    const pid = f.calls()[0]!.pid;
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the timed-out CLI to be killed');
    const g = fixture({ claude: [{ fail: 'boom: no auth', code: 3 }], codex: ['X1'] });
    const room2 = g.room('r', 0);
    const e2 = g.engine();
    e2.say('r', 'q');
    await e2.run('r');
    assert.deepEqual(said(room2.entries()), ['owner:q', 'claude:error', 'codex:X1']);
    assert.match(room2.entries()[1]!.text, /\(CLI error\): exit code 3: boom: no auth/);
    // The failed model is sent the messages again next time (its read position did not move).
    assert.equal(room2.meta().seen.claude, 0);
  });

  it('a Claude model the CLI rejects falls back to the opus alias once, noted in the transcript', async () => {
    const f = fixture({ claude: ['C1'], codex: ['X1'] });
    const room = f.room('r', 0);
    const engine = f.engine({ reject: 'claude-opus-5-6' });
    engine.say('r', 'q');
    await engine.run('r');
    assert.deepEqual(said(room.entries()), ['owner:q', 'system:note', 'claude:C1', 'codex:X1']);
    assert.match(room.entries()[1]!.text, /rejected the model claude-opus-5-6; using opus/);
    assert.equal(room.entries()[2]!.model, 'opus');
    assert.equal(room.meta().claudeEffective, 'opus');
  });

  it('stop kills the answering CLI and ends the turn; a newer owner message interrupts and starts the next turn', async () => {
    const f = fixture({ claude: [{ sleep: 30_000, text: 'never' }, 'C2'], codex: [{ sleep: 30_000, text: 'never' }, 'X2'] });
    const room = f.room('r', 0);
    const engine = f.engine();
    engine.say('r', 'q');
    const running = engine.run('r');
    await waitFor(() => f.calls().length === 1, 'the first call');
    assert.deepEqual(room.status().model, 'claude');
    // The stop comes from another process (a second engine = `agentctl room stop`): the runner sees it in the transcript.
    f.engine().stop('r');
    assert.equal(await running, 'done');
    assert.deepEqual(said(room.entries()), ['owner:q', 'system:stop']);
    assert.equal(room.status().state, 'idle');
    assert.equal(nextStep(room.entries(), room.meta()), undefined);
    // Interrupt: owner turn 2 starts with ChatGPT; the owner writes again while it works.
    engine.say('r', 'second');
    const again = engine.run('r');
    await waitFor(() => f.calls().length === 2, 'the second call');
    assert.equal(f.calls()[1]!.kind, 'codex');
    f.engine().say('r', 'third');
    await again;
    // Turn 3 (odd): Claude first; it is sent everything it has not seen (both owner messages).
    assert.deepEqual(said(room.entries()), ['owner:q', 'system:stop', 'owner:second', 'owner:third', 'claude:C2', 'codex:X2']);
    assert.match(f.calls()[2]!.stdin, /\[Owner\]\nq[\s\S]*\[Owner\]\nsecond[\s\S]*\[Owner\]\nthird/);
  });

  it('resumes across restarts: a new process continues a half-finished turn and the sessions', async () => {
    const f = fixture({ claude: ['C1', 'C2'], codex: ['X1', 'X2'] });
    const room = f.room('r', 0);
    await (async () => { const e = f.engine(); e.say('r', 'one'); await e.run('r'); })();
    // A runner that died after Claude's answer of turn 2: the transcript holds the owner message and that answer.
    const store = new RoomStore(f.stateDir, 'r');
    const owner = store.append({ author: 'owner', kind: 'message', text: 'two' });
    store.append({ author: 'codex', kind: 'message', text: 'X2-before-crash' });
    store.updateMeta((m) => { m.seen.codex = owner.id; });
    fs.writeFileSync(f.script, JSON.stringify({ claude: ['C1', 'C2'], codex: ['X1', 'X2'] }));
    const restarted = f.engine();
    assert.equal(await restarted.run('r'), 'done');
    const calls = f.calls();
    assert.equal(calls.length, 3, 'only the missing step ran');
    assert.equal(calls[2]!.kind, 'claude');
    assert.deepEqual(calls[2]!.argv.slice(0, 3), ['-p', '--resume', 'claude-session-1']);
    assert.doesNotMatch(calls[2]!.stdin, /\[Owner\]\none/);
    assert.match(calls[2]!.stdin, /\[Owner\]\ntwo[\s\S]*\[ChatGPT\]\nX2-before-crash/);
    assert.deepEqual(said(room.entries()).slice(-3), ['owner:two', 'codex:X2-before-crash', 'claude:C2']);
  });
});

function request(port: number, method: string, url: string, body?: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (d) => { text += d; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('ROOM0345 page and SSE', () => {
  it('serves the page on loopback only, streams entries and the working model over SSE, and takes say/stop as same-origin JSON', async () => {
    assert.throws(() => checkLoopback('0.0.0.0'), /loopback interface only/);
    assert.throws(() => checkLoopback('192.168.1.5'), /loopback interface only/);
    const f = fixture({ claude: [{ sleep: 300, text: 'C1' }], codex: ['X1'] });
    f.room('r', 0);
    const server = await serveRooms(f.engine(), { port: 0, pollMs: 20 });
    try {
      assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      const page = await request(server.port, 'GET', '/');
      assert.equal(page.status, 200);
      assert.match(page.text, /EventSource/);
      assert.equal((await request(server.port, 'GET', '/api/rooms', undefined, { host: 'evil.example:80' })).status, 403);
      assert.equal((await request(server.port, 'POST', '/api/rooms/r/say', 'text=x', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
      assert.equal((await request(server.port, 'POST', '/api/rooms/r/say', '{"text":"x"}', { 'content-type': 'application/json', origin: 'http://evil.example' })).status, 403);
      const events: Array<{ event: string; data: Record<string, unknown> }> = [];
      const sse = http.get({ host: '127.0.0.1', port: server.port, path: '/api/rooms/r/events' });
      const res = await new Promise<http.IncomingMessage>((resolve) => sse.on('response', resolve));
      assert.match(String(res.headers['content-type']), /text\/event-stream/);
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1];
          if (event && data) events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
        }
      });
      const ok = await request(server.port, 'POST', '/api/rooms/r/say', JSON.stringify({ text: 'hi from the page' }), { 'content-type': 'application/json', origin: `http://127.0.0.1:${server.port}` });
      assert.equal(ok.status, 200);
      await waitFor(() => events.some((e) => e.event === 'entry' && e.data.author === 'codex'), 'the codex entry on SSE');
      await waitFor(() => events.filter((e) => e.event === 'status').at(-1)?.data.state === 'idle', 'idle status');
      const entries = events.filter((e) => e.event === 'entry').map((e) => `${e.data.author}:${e.data.text}`);
      assert.deepEqual(entries, ['owner:hi from the page', 'claude:C1', 'codex:X1']);
      assert.ok(events.some((e) => e.event === 'status' && e.data.state === 'working' && e.data.model === 'claude'), 'Claude typing indicator');
      // Reconnect with Last-Event-ID: only newer entries.
      const stop = await request(server.port, 'POST', '/api/rooms/r/stop', '{}', { 'content-type': 'application/json' });
      assert.equal(stop.status, 200);
      const replay = await new Promise<string>((resolve) => {
        const r2 = http.get({ host: '127.0.0.1', port: server.port, path: '/api/rooms/r/events', headers: { 'last-event-id': '3' } }, (res2) => {
          let t = ''; res2.setEncoding('utf8');
          res2.on('data', (d: string) => { t += d; if (t.includes('event: status')) { r2.destroy(); resolve(t); } });
        });
      });
      assert.doesNotMatch(replay, /hi from the page/);
      assert.match(replay, /id: 4\nevent: entry\ndata: .*"kind":"stop"/);
      sse.destroy();
    } finally { await server.close(); }
  });
});

describe('ROOM0345 MCP and CLI', () => {
  it('room_list and room_read are read-only MCP tools', async () => {
    const f = fixture({ claude: ['C1'], codex: ['X1'] });
    f.room('r', 0);
    const e = f.engine(); e.say('r', 'q'); await e.run('r');
    const deps = { context: () => ({ config: { stateDir: f.stateDir } }), notify: async () => {} } as unknown as McpDeps;
    const list = MCP_TOOLS.find((t) => t.name === 'room_list')!;
    const read = MCP_TOOLS.find((t) => t.name === 'room_read')!;
    assert.equal(list.kind, 'read'); assert.equal(read.kind, 'read'); assert.equal(read.annotations.readOnlyHint, true);
    assert.match((await list.run(deps, {})).text, /^r: idle, 3 messages/);
    const text = (await read.run(deps, { name: 'r' })).text;
    assert.match(text, /#1 \d\d:\d\d Owner: q\n#2 \d\d:\d\d Claude: C1\n#3 \d\d:\d\d ChatGPT: X1/);
    assert.doesNotMatch((await read.run(deps, { name: 'r', after: 2 })).text, /Owner: q/);
    assert.equal((await read.run(deps, { name: 'nope' })).isError, true);
    assert.ok(!MCP_TOOLS.some((t) => t.name.startsWith('room_') && t.kind === 'write'));
  });

  it('agentctl room new/say/show/list/stop drive a room with the CLIs named by AGENTCTL_ROOM_*_BIN', async () => {
    const f = fixture({ claude: ['C1'], codex: ['X1'] });
    const root = scratch.sub('cli');
    const config = { ...makeConfig(root), stateDir: f.stateDir };
    const runner = new RecordingRunner();
    const env = { ...process.env, AGENTCTL_ROOM_CLAUDE_BIN: f.bins.claude, AGENTCTL_ROOM_CODEX_BIN: f.bins.codex, FAKE_LOG: f.log, FAKE_SCRIPT: f.script };
    const created = await runCli(config, runner, ['room', 'new', 'talk', '--rounds', '0', '--codex-effort', 'medium'], { env });
    assert.equal(created.code, 0, created.stderr);
    assert.match(created.stdout, /Room talk created: Claude claude-opus-5-6, ChatGPT gpt-6\.3-astra\/medium, 0 auto-rounds/);
    assert.equal((await runCli(config, runner, ['room', 'new', 'talk'], { env })).code, 1);
    assert.equal((await runCli(config, runner, ['room', 'new', 'Bad_Name'], { env })).code, 1);
    // The CLIs see the room's env through process.env of the child: set it for this call.
    const saved = { ...process.env };
    Object.assign(process.env, { FAKE_LOG: f.log, FAKE_SCRIPT: f.script });
    try {
      const say = await runCli(config, runner, ['room', 'say', 'talk', 'how', 'are', 'you'], { env });
      assert.equal(say.code, 0, say.stderr);
      assert.match(say.stdout, /Claude: C1\n.*ChatGPT: X1\n$/);
    } finally { for (const k of ['FAKE_LOG', 'FAKE_SCRIPT']) if (saved[k] === undefined) delete process.env[k]; }
    assert.ok(f.calls()[1]!.argv.includes('model_reasoning_effort="medium"'));
    const show = await runCli(config, runner, ['room', 'show', 'talk'], { env });
    assert.match(show.stdout, /^Room talk: idle;[^\n]*\n\d\d:\d\d Owner: how are you\n/);
    const list = await runCli(config, runner, ['room', 'list', '--json'], { env });
    assert.equal(JSON.parse(list.stdout).rooms[0].messages, 3);
    const stop = await runCli(config, runner, ['room', 'stop', 'talk'], { env });
    assert.match(stop.stdout, /Stopped the turn of talk/);
    assert.equal((await runCli(config, runner, ['room', 'serve', '--host', '0.0.0.0', '--port', '0'], { env })).code, 1);
  });

  it('settings and flags', () => {
    assert.throws(() => parseSettings({ rounds: '9' }), /--rounds/);
    assert.throws(() => parseSettings({ codexEffort: 'turbo' }), /--codex-effort/);
    assert.deepEqual(parseSettings({}), DEFAULT_SETTINGS);
    assert.deepEqual(claudeArgs({ modelId: 'opus', session: 's1' }), ['-p', '--resume', 's1', '--model', 'opus', '--output-format', 'json', '--tools', '', '--strict-mcp-config']);
    assert.deepEqual(codexArgs({ modelId: 'm', effort: 'high' }).slice(-1), ['-']);
    assert.deepEqual(parseCodex('{"type":"thread.started","thread_id":"t1"}\n{"type":"turn.failed","error":{"message":"usage limit"}}\n'), { session: 't1', error: 'usage limit' });
  });
});
