import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { collectStatus, statusCollectStats } from '../src/core/status.ts';
import { nativeVerdict, parseClaudeTranscript, parseCodexRollout, readClaudeRegistry, readSessionFile, tailLines, TAIL_START, nativeSessionFile } from '../src/core/native-state.ts';
import { buildClaudeSettings, parseClaudeEvent, validateClaudeSettings, planClaudeEvents } from '../src/core/providers/claude-events.ts';
import { codexHookArgs, codexHookCommand, parseCodexEvent, planCodexEvents } from '../src/core/providers/codex-events.ts';
import { handleEvent, readSessionEnd } from '../src/core/event-command.ts';
import { Alerts } from '../src/core/alert.ts';
import { taskDir } from '../src/core/taskstore.ts';
import { DiskRunner, FakeTmux, makeConfig, REPO_ROOT, seedTask, useScratch } from './helpers.ts';

/* ACTL-0275 A: native signals for the screen driver (session registry, transcripts, rollouts, hooks). Fixtures: spike/ACTL-0267. */
const scratch = useScratch();
const F = path.join(REPO_ROOT, 'tests', 'fixtures', 'native');
const lines = (name: string) => fs.readFileSync(path.join(F, name), 'utf8').split('\n').filter(Boolean);
const SELF = ['/usr/bin/node', '/opt/agentctl/dist/bin/agentctl.js'];
const WORKING = '● Running npm test\n\n✻ Thinking… (12s · esc to interrupt)\n';

describe('ACTL-0275 A: session files', () => {
  it('claude transcript: a finished turn, a pending AskUserQuestion, a torn last line', () => {
    const done = parseClaudeTranscript(lines('claude-turn-done.jsonl'));
    assert.equal(done.phase, 'turn-done');
    assert.equal(done.lastAssistant, 'Done. Report written to /r/REPORT.md');
    assert.equal(done.sessionId, '11111111-2222-4333-8444-555555555555');
    const asking = parseClaudeTranscript(lines('claude-asking.jsonl'));
    assert.deepEqual([asking.phase, asking.waiting], ['needs-input', { kind: 'question', text: 'Which database?' }]);
    assert.equal(parseClaudeTranscript([...lines('claude-turn-done.jsonl').slice(0, 3), '{"type":"assis']).phase, 'working');
    assert.equal(parseClaudeTranscript([]).phase, 'starting');
  });

  it('codex rollout: a finished turn and a pending request_user_input', () => {
    const done = parseCodexRollout(lines('codex-turn-done.jsonl'));
    assert.deepEqual([done.phase, done.lastAssistant], ['turn-done', 'All green. Report: /r/REPORT.md']);
    const asking = parseCodexRollout(lines('codex-asking.jsonl'));
    assert.deepEqual([asking.phase, asking.waiting?.text], ['needs-input', 'Touch src/ too?']);
  });

  it('the tail grows from 64 KB until it holds a turn boundary, and an unchanged file is not parsed again', () => {
    const file = path.join(scratch.sub('tail'), 'long.jsonl');
    const start = lines('claude-turn-done.jsonl').slice(0, 2).join('\n');
    const noise = Array.from({ length: 400 }, (_, i) => JSON.stringify({ type: 'assistant', message: { id: `m${i}`, content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: 'x'.repeat(300) } }] } })).join('\n');
    fs.writeFileSync(file, `${start}\n${noise}\n`);
    assert.ok(fs.statSync(file).size > TAIL_START);
    assert.equal(tailLines(file, TAIL_START).lines.some((l) => l.includes('promptSource')), false);
    const state = readSessionFile('claude', file)!;
    assert.deepEqual([state.phase, state.truncated], ['working', false]);
    assert.equal(readSessionFile('claude', file), state, 'same size and mtime: the parsed state is reused');
  });

  it('the Claude registry: keyed by tmux window, entries of dead processes left out', () => {
    const dir = scratch.sub('registry');
    fs.copyFileSync(path.join(F, 'claude-registry', '4242.json'), path.join(dir, '4242.json'));
    assert.equal(readClaudeRegistry(dir, () => true).get('@7')?.status, 'idle');
    assert.equal(readClaudeRegistry(dir, () => true).get('@7')?.paneId, '%7');
    assert.equal(readClaudeRegistry(dir, () => false).size, 0);
    assert.equal(readClaudeRegistry(path.join(dir, 'missing')).size, 0);
  });
});

/** A Claude task whose window @1 is in the registry (this process: alive) and whose transcript is pinned by a hook. */
function claudeWorld(name: string, opts: { status: string; transcript: 'working' | 'turn-done'; extraYaml?: string }) {
  const root = scratch.sub(name);
  const config = makeConfig(root, opts.extraYaml ?? '');
  const started = new Date(Date.now() - 600_000).toISOString();
  const record = seedTask(config, 'NC-1', { windowId: '@1', started, attemptStarted: started, attemptId: 'a1' });
  const transcript = path.join(root, 'claude-home', 'projects', 'w', 's1.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const all = lines('claude-turn-done.jsonl');
  fs.writeFileSync(transcript, `${(opts.transcript === 'working' ? all.slice(0, 3) : all).join('\n')}\n`);
  fs.writeFileSync(nativeSessionFile(config, record.window), JSON.stringify({ sessionId: '11111111-2222-4333-8444-555555555555', transcript, at: new Date().toISOString(), source: 'session-start' }));
  const registry = path.join(root, 'claude-home', 'sessions');
  fs.mkdirSync(registry, { recursive: true });
  fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: '11111111-2222-4333-8444-555555555555', tmux: 'agentctl:@1.%1', status: opts.status, statusUpdatedAt: Date.now() }));
  const tmux = new FakeTmux();
  tmux.add('nc-1', opts.transcript === 'working' ? WORKING : '❯ \n', '@1');
  const runner = new DiskRunner({ dryRun: false, startTime: Date.now(), respond: tmux.respond });
  const ctx = new Context(runner, config, () => {});
  const captures = () => runner.queries.filter((q) => q.includes('capture-pane')).length;
  return { config, record, ctx, runner, tmux, captures, transcript, registry };
}

describe('ACTL-0275 A: status reads the session files before the screen', () => {
  it('a settled working window is captured once, then served from its files until the key changes', async () => {
    const w = claudeWorld('reuse', { status: 'busy', transcript: 'working' });
    const [first] = await collectStatus(w.ctx, { progress: false });
    assert.equal(first?.state, 'working');
    const once = w.captures();
    const [second] = await collectStatus(w.ctx, { progress: false });
    assert.equal(second?.state, 'working');
    assert.equal(w.captures(), once, 'no capture-pane while registry and transcript agree');
    assert.deepEqual([statusCollectStats()?.reused, statusCollectStats()?.captures], [1, 0]);
    // A hook event after the capture (a permission dialog) sends the window back to the screen.
    fs.writeFileSync(path.join(taskDir(w.config, 'nc-1'), 'event.json'), JSON.stringify({ outcome: 'needs-input', at: new Date(w.runner.now() + 1000).toISOString(), type: 'notification:permission_prompt', text: 'Bash?' }));
    await collectStatus(w.ctx, { progress: false });
    assert.ok(w.captures() > once);
  });

  it('registry and transcript disagreeing, or watch.native_state: false, keep capturing every time', async () => {
    const w = claudeWorld('disagree', { status: 'idle', transcript: 'working' });
    await collectStatus(w.ctx, { progress: false });
    const a = w.captures();
    await collectStatus(w.ctx, { progress: false });
    assert.ok(w.captures() > a);
    const off = claudeWorld('off', { status: 'busy', transcript: 'working', extraYaml: 'watch: {native_state: false}\n' });
    await collectStatus(off.ctx, { progress: false });
    const b = off.captures();
    await collectStatus(off.ctx, { progress: false });
    assert.ok(off.captures() > b);
  });

  it('nativeVerdict: idle + turn-done settles; a dead registry entry or another session does not', () => {
    const w = claudeWorld('verdict', { status: 'idle', transcript: 'turn-done' });
    const record = { ...w.record };
    assert.equal(nativeVerdict(w.config, record, readClaudeRegistry(w.registry), Date.now()).phase, 'turn-done');
    assert.equal(nativeVerdict(w.config, record, readClaudeRegistry(w.registry, () => false), Date.now()).phase, undefined);
    fs.writeFileSync(path.join(w.registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'other', tmux: 'agentctl:@1.%1', status: 'idle' }));
    assert.match(nativeVerdict(w.config, record, readClaudeRegistry(w.registry), Date.now()).why, /other sessions/);
  });
});

describe('ACTL-0275 A: Claude hooks', () => {
  it('PermissionRequest is a structured needs-input; SessionEnd keeps its reason', () => {
    const e = parseClaudeEvent('permission-request', { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm run gate -- quick' } });
    assert.deepEqual([e.outcome, e.type, e.text], ['needs-input', 'permission-request:Bash', 'Bash: npm run gate -- quick']);
    const end = parseClaudeEvent('session-end', { reason: 'logout' });
    assert.deepEqual([end.outcome, end.type], ['ignored', 'session-end:logout']);
  });

  it('every event is a command hook in the per-task settings file, validated before the launch', () => {
    const settings = buildClaudeSettings('NC-1', SELF) as { hooks: Record<string, unknown> };
    assert.deepEqual(Object.keys(settings.hooks), ['Notification', 'Stop', 'StopFailure', 'UserPromptSubmit', 'SessionStart', 'PermissionRequest', 'SessionEnd']);
    assert.deepEqual(validateClaudeSettings(settings), []);
    assert.match(validateClaudeSettings({ hooks: { SessionStart: [{ hooks: [{ type: 'prompt', prompt: 'x' }] }] } }).join(), /only command hooks/);
    assert.match(validateClaudeSettings({ hooks: { Nope: [{ hooks: [{ type: 'command', command: 'x' }] }] } }).join(), /unknown hook event Nope/);
    const config = makeConfig(scratch.sub('claude-plan'));
    const plan = planClaudeEvents({ agent: 'claude', task: 'NC-1', window: 'nc-1', config, self: SELF, env: {}, readConfig: () => undefined });
    assert.match(plan.note, /PermissionRequest, Stop, StopFailure and SessionEnd/);
  });

  it('SessionStart pins the transcript; PermissionRequest is announced without a screen read; SessionEnd is kept for the status', async () => {
    const w = claudeWorld('hooks', { status: 'busy', transcript: 'working' });
    fs.rmSync(nativeSessionFile(w.config, 'nc-1'));
    const alerts = new Alerts(w.ctx, { notify: async () => {} } as never, {});
    await handleEvent(w.ctx, alerts, { task: 'NC-1', agent: 'claude', kind: 'session-start', attempt: 'a1', payload: { session_id: 's-9', transcript_path: w.transcript, source: 'startup' } });
    assert.equal(JSON.parse(fs.readFileSync(nativeSessionFile(w.config, 'nc-1'), 'utf8')).transcript, w.transcript);
    const before = w.captures();
    const r = await handleEvent(w.ctx, alerts, { task: 'NC-1', agent: 'claude', kind: 'permission-request', attempt: 'a1', payload: { tool_name: 'Bash', tool_input: { command: 'rm -rf build' } } });
    assert.equal(r.announced?.text, 'NC-1: Bash: rm -rf build');
    assert.equal(w.captures(), before, 'no capture-pane for a structured question');
    await handleEvent(w.ctx, alerts, { task: 'NC-1', agent: 'claude', kind: 'session-end', attempt: 'a1', payload: { reason: 'prompt_input_exit' } });
    assert.equal(readSessionEnd(w.config, w.record)?.reason, 'prompt_input_exit');
  });
});

describe('ACTL-0275 A: Codex hooks', () => {
  it('one byte-identical hook command for every task: the task travels in the launch environment', () => {
    const config = makeConfig(scratch.sub('codex-hooks'), 'providers_config:\n  codex: {hooks: true}\n');
    const self = ['/usr/bin/env', 'AGENTCTL_HOME=/h', 'PATH=/a:/b', ...SELF];
    const a = planCodexEvents({ agent: 'codex', task: 'NC-1', window: 'nc-1', config, self, env: {}, attempt: 'x1', readConfig: () => undefined });
    const b = planCodexEvents({ agent: 'codex', task: 'NC-2', window: 'nc-2', config, self: ['/usr/bin/env', 'AGENTCTL_HOME=/h', 'PATH=/other', ...SELF], env: {}, attempt: 'x2', readConfig: () => undefined });
    const hooksOf = (w: typeof a) => w.args.filter((x) => x.startsWith('hooks.'));
    assert.equal(hooksOf(a).length, 4);
    assert.deepEqual(hooksOf(a), hooksOf(b), 'same argv whatever the task, attempt or PATH');
    assert.equal(codexHookCommand(self), '/usr/bin/node /opt/agentctl/dist/bin/agentctl.js event --from-env --agent codex');
    assert.deepEqual(a.env, { AGENTCTL_HOME: '/h', AGENTCTL_TASK: 'NC-1', AGENTCTL_ATTEMPT: 'x1' });
    assert.ok(a.args.includes('-c') && a.args.some((x) => x.startsWith('notify=')), 'notify stays');
    assert.ok(!a.args.some((x) => /bypass/.test(x)));
    const off = planCodexEvents({ agent: 'codex', task: 'NC-1', window: 'nc-1', config: makeConfig(scratch.sub('codex-off')), self, env: {}, readConfig: () => undefined });
    assert.equal(off.args.filter((x) => x.startsWith('hooks.')).length, 0);
    assert.equal(off.env, undefined);
    assert.match(codexHookArgs(SELF)[1]!, /^hooks\.SessionStart=\[\{hooks=\[\{type="command",command="\/usr\/bin\/node .* event --from-env --agent codex",timeout=15\}\]\}\]$/);
  });

  it('hook payloads: Stop ends the turn, PermissionRequest asks, the rest is ignored; notify still parses', () => {
    assert.deepEqual([parseCodexEvent({ hook_event_name: 'Stop', last_assistant_message: 'Done.' }).outcome, parseCodexEvent({ hook_event_name: 'Stop' }).type], ['turn-complete', 'hook:Stop']);
    const ask = parseCodexEvent({ hook_event_name: 'PermissionRequest', tool_name: 'shell', tool_input: { command: ['npm', 'test'] } });
    assert.deepEqual([ask.outcome, ask.text], ['needs-input', 'shell: npm test']);
    assert.equal(parseCodexEvent({ hook_event_name: 'SessionStart', session_id: 't' }).outcome, 'ignored');
    assert.equal(parseCodexEvent({ type: 'agent-turn-complete', 'last-assistant-message': 'ok' }).outcome, 'turn-complete');
  });
});
