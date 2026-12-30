import { areaKey, inspectField } from '../src/core/input-field.ts';
import { readMcpRequests } from '../src/core/mcp-requests.ts';
import { writeHostsCache } from '../src/core/hosts.ts';
import { publishMcpSnapshot } from '../src/core/mcp-tools.ts';
import { setProviderHolds } from '../src/core/provider-hold.ts';
import { adoptTask } from '../src/core/adopt.ts';
import { findResumable, planResume, resumeTasks } from '../src/core/resume.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { it } from 'node:test';
import { MCP_TOOLS, applyMcpRequest } from '../src/core/mcp-tools.ts';
import { readJournal } from '../src/core/journal.ts';
import { Context } from '../src/core/context.ts';
import { newTasks } from '../src/core/new.ts';
import { answerMenu } from '../src/core/answer.ts';
import { closeTask } from '../src/core/close.ts';
import { planCancel, cancelTasks } from '../src/core/cancel.ts';
import { interruptTask } from '../src/core/interrupt.ts';
import { peekTask } from '../src/core/peek.ts';
import { waitForReady } from '../src/core/ready.ts';
import { sendPrompts } from '../src/core/send.ts';
import { collectStatus } from '../src/core/status.ts';
import { hostSampleIdentity } from '../src/core/host-sampler.ts';
import { liveWindows, planBatch } from '../src/core/plan.ts';
import { queuePrompt, deliverPendingPrompt } from '../src/core/prompt-delivery.ts';
import { drainPromptQueue, readPromptQueue } from '../src/core/prompt-queue.ts';
import { readTaskRecord, setHeaderFields, taskFile } from '../src/core/taskstore.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { describeQueue, planQueueAdd, commitQueueAdd, queueTick, QueueMemory, readQueue } from '../src/core/queue.ts';
import { syncRemoteFiles, remoteAttachHint } from '../src/core/host-runtime.ts';
import { sshSocketPath } from '../src/core/host-ssh.ts';
import { remoteHookScript } from '../src/core/host-task.ts';
import { watchTick, WatchMemory } from '../src/core/watch.ts';
import { loadBoard, ProgressCache, runBoardEffect } from '../src/core/board.ts';
import { DiskRunner, FakeTmux, fakeWatcher, makeConfig, seedTask, useScratch } from './helpers.ts';
import { composerFixture, CODEX_COMPOSER_BOTTOM } from './composer-fixture.ts';
import type { ExecOptions, ExecResult } from '../src/core/runner.ts';

const scratch = useScratch();
const SHA = 'a'.repeat(40);
const TRUST = 'Trust this folder?\nDo you trust the files in this folder?\n❯ 1. Yes, I trust this folder\n  2. No, exit\n';
const QUESTION = 'Run this command?\n❯ 1. Yes\n  2. No\nEnter to select · Esc to cancel\n';
const ready = (agent = 'claude', text = '') => {
  if (agent === 'codex') return ['› ' + text.split('\n')[0], ...text.split('\n').slice(1).map(l => '  ' + l), ...CODEX_COMPOSER_BOTTOM, ''].join('\n');
  if (agent !== 'kimi') return composerFixture(`${agent === 'codex' ? '›' : '❯'} ${text}\n`);
  const screen = fs.readFileSync(new URL('./fixtures/screen-kimi-01-start.txt', import.meta.url), 'utf8');
  const row = screen.split('\n').find(line => /^\s*│ >/.test(line))!;
  const lines = text.split('\n').flatMap(line => line ? line.match(new RegExp(`.{1,${row.length - 7}}`, 'gu'))! : ['']);
  return screen.replace(row, lines.map((line, i) => `${i ? ' │   ' : ' │ > '}${line}`.padEnd(row.length - 1) + '│').join('\n'));
};

/** Shell argv parser for the quoted command produced by HostRunner (no eval). */
function words(line: string): string[] {
  const result: string[] = []; let word = '', quote = '', active = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) { if (ch === quote) quote = ''; else if (ch === '\\' && quote === '"') word += line[++i] ?? ''; else word += ch; active = true; }
    else if (ch === "'" || ch === '"') { quote = ch; active = true; }
    else if (ch === '\\') { word += line[++i] ?? ''; active = true; }
    else if (/\s/.test(ch)) { if (active) { result.push(word); word = ''; active = false; } }
    else { word += ch; active = true; }
  }
  if (active) result.push(word);
  assert.equal(quote, '', 'balanced generated shell quoting');
  return result;
}

let serial = 0;
function world(agent = 'claude', extra = '') {
  const root = scratch.sub(`remote-${serial++}`), remoteHome = path.join(root, 'remote-home'), work = path.join(remoteHome, 'work'), clone = path.join(remoteHome, 'src/app');
  fs.mkdirSync(clone, { recursive: true });
  fs.writeFileSync(path.join(clone, '.agentctl.yaml'), 'setup: ["printf remote-setup > setup-proof"]\nenv: {REMOTE_PROJECT: yes}\n');
  const config = makeConfig(root, `providers: [claude, codex, kimi, glm]\nlimits: {claude: 3, codex: 3, kimi: 3, glm: 3}\ncancel: {grace: 0}\nhosts:\n  pc:\n    ssh: owner@fake-pc\n    work_dir: ${work}\n    repos: {app: ${clone}}\n    providers: [claude, codex, kimi, glm]\n    limits: {claude: 1, codex: 1, kimi: 1, glm: 1}\n    env: {HOST_MARKER: pc}\n${extra}`);
  const tmux = new FakeTmux('agentctl-pc'), localTmux = new FakeTmux(config.session);
  tmux.newWindowScreen = TRUST;
  const commands: string[][] = [], sshCalls: string[][] = [], envs: Record<string, string>[] = [], keys: string[] = [], pastes: string[] = [];
  let branchCreated = false;
  const worktrees = new Set<string>();
  let offline = false, buffer = '', pasted = false, baseMissing = false, reportWrites = 0, listingOverride: ExecResult | undefined;
  const remoteRecords = () => fs.existsSync(config.stateDir) ? fs.readdirSync(config.stateDir).flatMap(name => { const r = readTaskRecord(config, name); return r?.host ? [r] : []; }) : [];
  const result = (code = 0, stdout = '', stderr = ''): ExecResult => ({ code, stdout, stderr });
  class FakeSSH extends DiskRunner {
    override async exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
      if (cmd !== 'ssh') {
        if (cmd === 'tmux') return { ...result(), ...localTmux.respond(cmd, args, opts) };
        if (cmd === 'git') return result(0, SHA);
        return super.exec(cmd, args, opts);
      }
      await super.exec(cmd, args, opts);
      sshCalls.push(args);
      if (offline) return result(255, '', 'ssh: Connection refused');
      const argv = words(args.at(-1)!);
      const remoteEnv: Record<string, string> = { HOME: remoteHome, PATH: process.env.PATH! };
      while (argv[0] === 'export') {
        argv.shift(); const item = argv.shift()!.replace(/;$/, ''), at = item.indexOf('='); remoteEnv[item.slice(0, at)] = item.slice(at + 1);
      }
      let cwd: string | undefined;
      if (argv[0] === 'cd') { argv.shift(); cwd = argv.shift(); assert.equal(argv.shift(), '&&'); }
      const command = argv.shift()!;
      commands.push([command, ...argv]); envs.push(remoteEnv);
      if (command === 'git') {
        const rest = argv.slice(2);
        if (rest[0] === 'fetch') return result();
        if (rest[0] === 'worktree' && rest[1] === 'add') {
          branchCreated = true;
          const at = rest.indexOf('-b');
          const wt = at >= 0 ? rest[at + 2]! : rest[2] === '--detach' ? rest[3]! : rest[2]!;
          fs.mkdirSync(wt, { recursive: true });
          fs.copyFileSync(path.join(clone, '.agentctl.yaml'), path.join(wt, '.agentctl.yaml'));
          worktrees.add(wt);
          return result();
        }
        if (rest[0] === 'worktree' && rest[1] === 'remove') { fs.rmSync(rest.at(-1)!, { recursive: true, force: true }); worktrees.delete(rest.at(-1)!); return result(); }
        if (rest[0] === 'worktree' && rest[1] === 'list') return result(0, [...worktrees].map(wt => `worktree ${wt}\n`).join('\n'));
        if (rest[0] === 'show-ref') return result(branchCreated ? 0 : 1);
        if (rest[0] === 'symbolic-ref') return rest.at(-1) === 'refs/remotes/origin/HEAD' ? result(0, 'origin/remote-default\n') : result(0, 'remote-feature\n');
        if (rest[0] === 'rev-parse') return baseMissing ? result(1) : result(0, SHA);
        if (rest[0] === 'status') return result();
        if (rest[0] === 'diff') return result();
        return result();
      }
      if (command === 'tmux') {
        // tmux's own answers: a session without windows is "can't find session"; a test may replace the listing (VANISH0331).
        if (argv[0] === 'list-windows' && listingOverride) return listingOverride;
        if (argv[0] === 'list-windows' && !tmux.windows.length) return result(1, '', "can't find session: agentctl-pc");
        const target = argv[argv.indexOf('-t') + 1] ?? '', win = tmux.find(target);
        if (argv[0] === 'set-option' && argv.includes('@agentctl-role') && win) { win.role = argv.at(-1); return result(); }
        if (argv[0] === 'load-buffer') { buffer = opts.input!; return result(); }
        if (argv[0] === 'paste-buffer') { pasted = true; pastes.push(buffer); if (win) win.screen = ready(agent, buffer); return result(); }
        if (argv[0] === 'send-keys') {
          const key = argv.at(-1)!; keys.push(key);
          if (/^[123]$/.test(key) && win) win.screen = ready(agent);
          if ((key === 'Enter' || key === 'C-m') && pasted && win) {
            pasted = false; win.screen = ready(agent).replace(/^/, 'Working (esc to interrupt)\n');
            const record = remoteRecords().find(r => r.window === win.name || r.windowId === win.id)!;
            const dir = record.remoteDir!;
            if (agent === 'claude' || agent === 'glm') execFileSync(process.execPath, [path.join(dir, 'event.cjs'), 'event', '--kind', 'user-prompt-submit'], { input: JSON.stringify({ prompt: buffer }), env: remoteEnv });
            if (agent === 'codex') {
              const folder = path.join(remoteHome, '.codex/sessions'); fs.mkdirSync(folder, { recursive: true });
              fs.writeFileSync(path.join(folder, 'rollout-test-thread-1.jsonl'), JSON.stringify({ timestamp: new Date(this.now()).toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: buffer }] } }) + '\n');
              fs.writeFileSync(path.join(dir, 'receipt.json'), JSON.stringify({ attempt: record.attemptId, session: { id: 'thread-1' } }));
            }
            if (agent === 'kimi') {
              const base = path.join(remoteHome, '.kimi-code/sessions/workspace/session-1'); fs.mkdirSync(path.join(base, 'agents/main'), { recursive: true });
              fs.writeFileSync(path.join(base, 'state.json'), JSON.stringify({ id: 'session-1', cwd: record.repos[0]!.worktree, createdAt: this.now() }));
              fs.writeFileSync(path.join(base, 'agents/main/wire.jsonl'), [JSON.stringify({ protocol_version: '1.5' }), JSON.stringify({ timestamp: new Date(this.now()).toISOString(), type: 'turn.prompt', data: { prompt: buffer } })].join('\n') + '\n');
            }
            return result();
          }
        }
        return { ...result(), ...tmux.respond(command, argv, opts) };
      }
      if (['claude', 'codex', 'kimi', 'claude-glm'].includes(command)) return result(0, 'fake-agent 1.0\n');
      if (command === 'node' && argv[0] === '-e' && argv[1]?.includes('statfsSync')) {
        assert.equal(argv[2], work);
        return result(0, '256\n');
      }
      try {
        const out = execFileSync(command === 'node' ? process.execPath : command, argv, { cwd, env: remoteEnv, input: opts.input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
        return result(0, out);
      } catch (error) { const e = error as { status: number; stdout: string; stderr: string }; return result(e.status ?? 1, String(e.stdout ?? ''), String(e.stderr ?? '')); }
    }
    override async writeFile(file: string, text: string): Promise<void> { if (file.endsWith('/R-1.md')) reportWrites++; await super.writeFile(file, text); }
  }
  const runner = new FakeSSH({ dryRun: false });
  const out: string[] = [], ctx = new Context(runner, config, s => out.push(s));
  const spec = (task = 'R-1', extra = '') => resolveSpec(splitSpecs(`---\ntask: ${task}\n${extra}\nhost: pc\nagent: ${agent}\nmodel: ${agent === 'codex' ? 'gpt-6.1-sol' : agent === 'kimi' ? 'k3' : agent === 'glm' ? 'glm-5.3' : 'opus'}\neffort: high\nrepos: [{path: app, base: origin/main, branch: remote-feature}]\n---\nRun a deterministic remote task.`)[0]!, { config });
  return { ctx, config, runner, tmux, localTmux, commands, sshCalls, envs, keys, pastes, out, work, clone, remoteHome, spec, record: () => readTaskRecord(config, 'r-1')!, offline: (v: boolean) => { offline = v; }, listing: (r?: ExecResult) => { listingOverride = r; }, missingBase: () => { baseMissing = true; }, writes: () => reportWrites };
}

async function startAtTrust(w: ReturnType<typeof world>) {
  await assert.rejects(newTasks(w.ctx, [w.spec()], { waitTrust: false }), /waits for folder trust/);
  assert.equal(w.pastes.length, 0);
  assert.equal(w.record().host, 'pc');
  assert.equal(w.record().session, 'agentctl-pc');
  assert.equal((await collectStatus(w.ctx, { progress: false }))[0]!.state, 'needs-trust');
}
async function acceptTrust(w: ReturnType<typeof world>) {
  const preview = await answerMenu(w.ctx, 'r-1', 1);
  assert.equal(preview.outcome, 'ready', preview.message);
  const done = await answerMenu(w.ctx, 'r-1', 1, { token: preview.token! });
  assert.equal(done.outcome, 'answered', done.message);
  assert.equal(await deliverPendingPrompt(w.ctx, 'r-1'), 'sent', w.record().promptError ?? '');
}

for (const agent of ['claude', 'glm', 'codex', 'kimi']) it(`remote ${agent}: full lifecycle start, manual trust, verified prompt, working, mirrored report, close`, async () => {
  const w = world(agent);
  await startAtTrust(w);
  assert.ok(w.commands.some(c => c[0] === 'git' && c.includes('fetch')));
  assert.equal(fs.readFileSync(path.join(w.record().repos[0]!.worktree, 'setup-proof'), 'utf8'), 'remote-setup');
  await acceptTrust(w);
  assert.equal(w.pastes.length, 1);
  assert.match(w.pastes[0]!, new RegExp(w.record().remoteReport!));
  assert.ok(!w.pastes[0]!.includes(w.config.cache));
  assert.equal((await collectStatus(w.ctx, { progress: false }))[0]!.state, 'working');
  const text = `Werdykt: PASS\n<!-- agentctl:attempt ${w.record().attemptId} -->\n\n\`\`\`agentctl-outputs\nversion: 1\nverdict: PASS\ncommits: [{repo: app, branch: remote-feature, sha: ${SHA}}]\nintegrate: []\ndecisions: []\nactions: []\nchecks: [{name: remote, result: PASS}]\nnotes: []\n\`\`\`\n<!-- agentctl:report-end -->\n`;
  fs.writeFileSync(w.record().remoteReport!, text);
  w.tmux.windows[0]!.screen = ready(agent);
  const rows = await collectStatus(w.ctx, { progress: false });
  assert.equal(rows[0]!.state, 'report-ready');
  assert.equal(rows[0]!.outputs_valid, true);
  assert.equal(rows[0]!.host, 'pc');
  assert.equal(fs.readFileSync(w.record().report, 'utf8'), text);
  const before = w.writes(); await syncRemoteFiles(w.ctx, w.record()); assert.equal(w.writes(), before, 'unchanged content is not rewritten');
  const peek = await peekTask(w.ctx, 'R-1'); assert.equal(peek.task, 'R-1');
  const hint = remoteAttachHint(w.config, w.record())!; assert.match(hint, /ssh -t owner@fake-pc/); assert.match(hint, /agentctl-pc:@/);
  await closeTask(w.ctx, 'R-1');
  assert.equal(w.tmux.windows.length, 0);
  assert.equal(w.record().closed, true);
  assert.equal(fs.readFileSync(w.record().report, 'utf8'), text);
  w.offline(true);
  const reads = w.sshCalls.length;
  const report = await MCP_TOOLS.find(t => t.name === 'get_report')!.run({ context: out => new Context(w.runner, w.config, out), notify: async () => {} }, { task: 'R-1', detail: true, mark_pulled: false });
  assert.match(report.text, /Werdykt: PASS/);
  assert.equal(w.sshCalls.length, reads, 'get_report reads the local mirror offline');
  assert.equal(w.localTmux.seen.some(c => /kill-window|paste-buffer/.test(c)), false);
  assert.ok(w.sshCalls.every(args => args.includes('BatchMode=yes') && args.includes('StrictHostKeyChecking=yes')));
});

it('remote unreachable mid-task: backoff, notification, slot retained, recovery without closing windows', async () => {
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  const memory = new WatchMemory(), notices: string[] = [], notify = { notify: async (_title: string, text: string) => { notices.push(text); } };
  await watchTick(w.ctx, memory, notify);
  w.offline(true);
  await w.ctx.hosts.windowsOf('pc');
  assert.equal(w.ctx.hosts.connection('pc').unreachable, false);
  await w.runner.sleep(5001);
  await watchTick(w.ctx, memory, notify);
  const row = (await collectStatus(w.ctx, { progress: false }))[0]!;
  assert.equal(row.state, 'host-unreachable'); assert.equal(row.finished, false); assert.equal(row.window, 'alive');
  assert.ok(notices.some(n => n.includes('host pc niedostępny')));
  const count = w.sshCalls.length;
  await collectStatus(w.ctx, { progress: false }); assert.equal(w.sshCalls.length, count, 'backoff makes no SSH call');
  assert.ok((await liveWindows(w.ctx)).some(l => l.window === 'r-1' && l.host === 'pc' && l.counted !== false));
  await assert.rejects(closeTask(w.ctx, 'R-1'), /host pc unreachable/); assert.equal(w.record().closed, undefined);
  assert.equal(w.tmux.windows.length, 1);
  w.offline(false); await w.runner.sleep(300_001);
  const recovered = await watchTick(w.ctx, memory, notify);
  assert.ok(recovered.some(e => e.from === 'host-unreachable' && e.to === 'working'));
  assert.equal(w.tmux.windows.length, 1);
  assert.ok(readJournal(w.config).some(e => e.kind === 'host-recovered'));
});

it('SSHPROBE0299: a write with an unknown outcome is never replayed after mux recovery', async () => {
  const w = world();
  const initial = sshSocketPath('pc');
  let writes = 0, directPings = 0;
  w.runner.exec = async (command, args) => {
    assert.equal(command, 'ssh');
    if (args.includes('ControlPath=none')) {
      assert.equal(args.at(-1), 'true');
      directPings++;
    } else if (args[args.indexOf('-S') + 1] === initial) {
      if (args.at(-1) !== 'true') writes++;
      return { code: 1, stdout: '', stderr: 'ETIMEDOUT after 9000ms' };
    } else if (args.at(-1) !== 'true') writes++;
    return { code: 0, stdout: '', stderr: '' };
  };
  await assert.rejects(w.ctx.hosts.forHost('pc').writeFile('/remote/task.txt', 'once'), /ETIMEDOUT/);
  assert.equal(writes, 1);
  assert.equal(directPings, 1);
  assert.equal(w.ctx.hosts.connection('pc').unreachable, false);
  assert.notEqual(sshSocketPath('pc'), initial);
});

it('remote send verifies exact follow-up and answer/interrupt/cancel affect only the remote window', async () => {
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  w.tmux.windows[0]!.screen = ready();
  const sent = await sendPrompts(w.ctx, [{ task: 'R-1', window: 'r-1', prompt: 'A remote follow-up.' }]);
  assert.equal(sent[0]!.warning, undefined, sent[0]!.message);
  assert.equal(w.record().deliveryResult, 'delivered'); assert.equal(w.pastes.at(-1), 'A remote follow-up.');
  w.tmux.windows[0]!.screen = QUESTION;
  const menu = await answerMenu(w.ctx, 'r-1', 2); assert.equal(menu.outcome, 'ready');
  const keys = w.keys.length;
  w.tmux.windows[0]!.screen = TRUST;
  assert.equal((await answerMenu(w.ctx, 'r-1', 2, { token: menu.token! })).outcome, 'refused'); assert.equal(w.keys.length, keys);
  await interruptTask(w.ctx, 'R-1'); assert.equal(w.keys.at(-1), 'Escape');
  const plan = await planCancel(w.ctx, ['R-1']); await cancelTasks(w.ctx, plan);
  assert.equal(w.record().cancelled, true); assert.equal(w.tmux.windows.length, 0);
});

it('WALL-23: remote MCP send, send_enter, answer and interrupt preview without dispatching either pane', async () => {
  const w = world('claude', 'mcp: {allow: [send, answer, interrupt, send_enter]}\n');
  await startAtTrust(w);
  await acceptTrust(w);
  fakeWatcher(w.config);
  const deps = {
    context: () => w.ctx, notify: async () => {},
    budgetClock: { now: () => w.runner.now(), schedule: () => () => {} },
  };
  const call = (name: string, args: Record<string, unknown>) => MCP_TOOLS.find(tool => tool.name === name)!.run(deps, args);
  const task = w.record();
  const keyCount = w.keys.length, pasteCount = w.pastes.length;
  const taskBefore = fs.readFileSync(taskFile(w.config, task.window), 'utf8');
  const screen = w.tmux.windows[0]!;
  const text = ' Remote follow-up\nwith spaces. ';
  screen.screen = 'Working (esc to interrupt)\n' + ready();
  const send = await call('send', { task: task.task, text });
  assert.deepEqual(readMcpRequests(w.config), [], send.text);
  assert.match(send.text, /R-1 \(pc\)[\s\S]*working[\s\S]*queued until the turn ends/);
  assert.ok(send.text.includes(text));
  screen.screen = QUESTION;
  const answer = await call('answer', { task: task.task, option: 1 });
  assert.match(answer.text, /preview_token:/, answer.text);
  assert.match((await call('interrupt', { task: task.task })).text, /preview_token:/);
  assert.equal(w.keys.length, keyCount);
  assert.equal(w.pastes.length, pasteCount);
  assert.deepEqual(readMcpRequests(w.config), []);
  assert.deepEqual(readPromptQueue(w.ctx, task.window), []);
  assert.equal(fs.readFileSync(taskFile(w.config, task.window), 'utf8'), taskBefore);
  assert.doesNotMatch(w.localTmux.seen.join('\n'), /send-keys|paste-buffer/);
  const token = /preview_token: (\S+)/.exec(send.text)?.[1];
  assert.ok(token);
  const confirm = { confirm: true, preview_token: token };
  assert.match((await call('send', confirm)).text, /^Accepted: send/);
  assert.match((await call('send', confirm)).text, /^already accepted: send/);
  const [request, ...duplicates] = readMcpRequests(w.config);
  assert.ok(request);
  assert.deepEqual(duplicates, []);
  assert.equal(request.args.text, text);
  assert.equal(w.pastes.length, pasteCount);
  screen.screen = ready();
  await applyMcpRequest(deps, request);
  assert.equal(w.pastes.at(-1), text.trimEnd());
  const draft = 'Existing remote draft';
  screen.screen = ready('claude', draft);
  await setHeaderFields(w.runner, taskFile(w.config, task.window), {
    delivery_id: 'remote-draft', delivery_field: areaKey(inspectField(screen.screen, 'claude').area),
    delivery_result: 'not-delivered-in-field', pending_prompt: draft, prompt_delivery: 'needs-attention',
  });
  const afterSend = [w.keys.length, w.pastes.length, readMcpRequests(w.config).length];
  const enter = await call('send', { task: task.task, enter_only: true });
  assert.match(enter.text, /preview_token:/, enter.text);
  assert.ok(enter.text.includes(draft));
  assert.deepEqual([w.keys.length, w.pastes.length, readMcpRequests(w.config).length], afterSend);
  assert.doesNotMatch(w.localTmux.seen.join('\n'), /send-keys|paste-buffer/);
});

for (const host of ['local', 'pc']) {
  it(`WALL-34-READY: ${host} waits through the Kimi welcome redraw with a bounded deadline`, async () => {
    const w = world('kimi');
    const record = seedTask(w.config, 'K-READY', { agent: 'kimi', ...(host === 'pc' ? { host } : {}) });
    const screen = (host === 'pc' ? w.tmux : w.localTmux).add(record.window, ready('kimi'));
    const settled = ready('kimi').replace(/^.*No session yet.*$/m, '   Session ready.');
    const started = w.runner.now();
    const sleep = w.runner.sleep.bind(w.runner);
    let finishRedraw = true;
    w.runner.sleep = async (ms) => {
      await sleep(ms);
      screen.screen = finishRedraw && w.runner.now() - started >= 1000 ? settled : 'Welcome to Kimi Code!\nNo session yet\n│ >';
    };
    const options = { pattern: w.config.agents.kimi.readyPattern, structuralComposer: true, agent: 'kimi' as const, emptyInput: true, timeoutMs: 2000 };
    const result = await waitForReady(w.runner, w.ctx.tmux, record.window, options);
    assert.equal(result.ready, true);
    assert.equal(result.screen, settled);
    finishRedraw = false;
    screen.screen = 'Welcome to Kimi Code!\nNo session yet\n│ >';
    const beforeTimeout = w.runner.now();
    assert.equal((await waitForReady(w.runner, w.ctx.tmux, record.window, options)).ready, false);
    // 0.26.3 (READY0263-RECAPTURE): one more capture, one poll interval (500 ms) after the deadline, before the wait gives up.
    assert.equal(w.runner.now() - beforeTimeout, options.timeoutMs + 500);
    assert.equal(w.pastes.length, 0);
    assert.doesNotMatch(w.localTmux.seen.join('\n'), /paste-buffer|send-keys/);
  });

  it(`WALL-34-FIFO: ${host} sends past a stalled Kimi start when the composer is ready and empty`, async () => {
    const w = world('kimi');
    const initial = 'Start instructions that remain in TASK.md';
    const followup = 'Read TASK.md and continue.';
    const task = seedTask(w.config, 'K-STALLED', {
      agent: 'kimi', model: 'k3', ...(host === 'pc' ? { host } : {}),
      promptKind: 'initial', promptDelivery: 'needs-attention', pendingPrompt: initial, deliveryId: 'failed-start',
      deliveryStartedAt: new Date(w.runner.now() - 120_000).toISOString(), deliveryEnters: 1,
    });
    const screen = (host === 'pc' ? w.tmux : w.localTmux).add(task.window, ready('kimi', 'The human owns this draft'));
    await w.runner.appendFile(taskFile(w.config, task.window), `\n${initial}\n`);
    await sendPrompts(w.ctx, [{ task: task.task, window: task.window, prompt: followup }]);
    assert.equal(readPromptQueue(w.ctx, task.window)[0]?.text, followup);
    assert.equal(w.pastes.length, 0);
    assert.doesNotMatch(w.localTmux.seen.join('\n'), /paste-buffer|send-keys/);
    screen.screen = ready('kimi');
    await drainPromptQueue(w.ctx, task.window);
    assert.deepEqual(readPromptQueue(w.ctx, task.window), []);
    const updated = readTaskRecord(w.config, task.window)!;
    assert.equal(updated.promptKind, 'followup');
    assert.equal(updated.pendingPrompt, followup);
    assert.ok(fs.readFileSync(taskFile(w.config, task.window), 'utf8').includes(initial));
    if (host === 'pc') {
      assert.deepEqual(w.pastes, [followup]);
      assert.doesNotMatch(w.localTmux.seen.join('\n'), /paste-buffer|send-keys/);
    } else {
      assert.equal(w.localTmux.seen.filter(cmd => cmd.startsWith('paste-buffer')).length, 1);
      assert.deepEqual(w.sshCalls, []);
    }
    await drainPromptQueue(w.ctx, task.window);
    assert.equal(host === 'pc' ? w.pastes.length : w.localTmux.seen.filter(cmd => cmd.startsWith('paste-buffer')).length, 1);
  });
}

it('remote Codex send stays in FIFO until turn end and verifies from its own rollout', async () => {
  const w = world('codex'); await startAtTrust(w); await acceptTrust(w);
  const before = w.pastes.length;
  const sent = await sendPrompts(w.ctx, [{ task: 'R-1', window: 'r-1', prompt: 'Run after this turn.' }]);
  assert.equal(sent[0]!.outcome, 'queued_until_turn_end'); assert.equal(w.pastes.length, before);
  assert.equal(readPromptQueue(w.ctx, 'r-1').length, 1);
  w.tmux.windows[0]!.screen = ready('codex');
  await w.runner.sleep(1);
  await w.ctx.runner.writeFile(path.join(w.config.stateDir, 'r-1', 'event.json'), JSON.stringify({ outcome: 'turn-complete', at: new Date(w.runner.now()).toISOString() }));
  for (let i = 0; i < w.config.watch.idleConfirmTicks + 1; i++) await drainPromptQueue(w.ctx, 'r-1', 'waiting');
  assert.equal(w.pastes.at(-1), 'Run after this turn.'); assert.equal(w.record().deliveryResult, 'delivered');
});

it('remote limits enforce both provider account and host cap, including a batch and the queue', async () => {
  const w = world(); await startAtTrust(w);
  const live = await liveWindows(w.ctx); assert.equal(live[0]!.host, 'pc');
  await assert.rejects(planBatch(w.ctx, [w.spec('R-2')], { noSwitch: true }), /host pc limit reached/);
  const raws = splitSpecs('---\ntask: R-2\nhost: pc\nagent: claude\nrepos: [{path: app, base: origin/main, branch: remote-two}]\n---\nSecond task.');
  const added = await commitQueueAdd(w.ctx, (await planQueueAdd(w.ctx, raws)).items);
  assert.equal(added[0]!.host, 'pc');
  await writeHostsCache(w.runner, [{name: 'pc', state: 'reachable', probedAt: new Date(w.runner.now()).toISOString(), disk: {workDir: w.work, freeKb: 256 * 1024 ** 2, totalKb: 1024 ** 3}}]);
  assert.equal(describeQueue(w.config, added, live)[0]!.condition.kind, 'slot');
  const memory = new QueueMemory(); assert.deepEqual(await queueTick(w.ctx, memory, { notify: async () => {} }), []);
  w.config.hosts.pc!.limits!.claude = 3;
  w.config.limits.claude = 1;
  await assert.rejects(planBatch(w.ctx, [w.spec('R-2')], { noSwitch: true }), /window limit for claude reached/);
  w.config.limits.claude = 3;
  await closeTask(w.ctx, 'R-1');
  w.config.hosts.pc!.limits!.claude = 1;
  await assert.rejects(planBatch(w.ctx, [w.spec('R-2'), w.spec('R-3')], { noSwitch: true }), /host pc limit reached/);
});

it('remote missing base identifies the remote default, and never creates a worktree', async () => {
  const w = world(); w.missingBase();
  await assert.rejects(newTasks(w.ctx, [w.spec()]), /default branch is remote-default/);
  assert.equal(w.commands.some(c => c[0] === 'git' && c.includes('add')), false);
});


it('remote board refresh uses cached host windows/screens and Enter prints the SSH attach command', async () => {
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  await collectStatus(w.ctx, { progress: false });
  w.localTmux.add('board', 'board');
  const before = w.sshCalls.length;
  const snapshot = await loadBoard(w.ctx, 'R-1', new ProgressCache());
  assert.equal(snapshot.rows.find(r => r.task === 'R-1')?.host, 'pc');
  assert.equal(w.sshCalls.length, before, 'board refresh does not open the network');
  const notice = await runBoardEffect(w.runner, w.config, { type: 'switch', task: 'R-1', window: 'r-1' }, { insideTmux: true });
  assert.match(notice.text, /ssh -t.*agentctl-pc:@/);
  assert.equal(w.sshCalls.length, before);
});

it('remote restart: new Context rediscovers a renamed window by task ID and updates stale window ID', async () => {
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  w.tmux.windows[0]!.id = '@88'; w.tmux.windows[0]!.name = 'owner renamed window';
  const restarted = new Context(w.runner, w.config, () => {});
  const rows = await collectStatus(restarted, {progress: false});
  assert.equal(rows.find(r => r.task === 'R-1')?.window, 'alive');
  assert.equal(w.record().windowId, '@88');
  assert.equal((await findResumable(restarted)).length, 0, 'running remote window is never launched twice');
  assert.match(remoteAttachHint(w.config, w.record())!, /agentctl-pc:@88/);
});
it('remote adopt: restores missing state from the task ID on the host', async () => {
  const w = world(); const win = w.tmux.add('owner renamed', ready(), '@99'); win.role = 'adopt-1';
  const record = await adoptTask(w.ctx, 'ADOPT-1', {host: 'pc', report: path.join(w.config.cache, 'adopt-1/ADOPT-1.md'), agent: 'claude', model: 'sonnet', effort: 'high'});
  assert.equal(record.host, 'pc'); assert.equal(record.windowId, '@99'); assert.equal(record.session, 'agentctl-pc');
  assert.match(record.remoteReport!, /reports\/adopt-1\/ADOPT-1.md$/);
  assert.equal((await collectStatus(w.ctx, {progress: false})).find(r => r.task === 'ADOPT-1')?.window, 'alive');
});
it('remote resume: recreates only a missing window on its host with remote hooks and report path', async () => {
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  w.tmux.windows.length = 0;
  const plan = await planResume(w.ctx, ['R-1']); assert.equal(plan.items[0]!.host, 'pc');
  w.tmux.newWindowScreen = ready();
  await resumeTasks(w.ctx, plan);
  assert.equal(w.tmux.windows.length, 1); assert.equal(w.localTmux.windows.length, 0);
  assert.ok(w.pastes.at(-1)!.includes(w.record().remoteReport!));
  assert.ok(w.commands.some(c => c[0] === 'sh' && c.join(' ').includes('start.sh')));
});
it('HOST-HOLD-OFFLINE: persisted provider quota evidence never hides SSH unreachability', async () => {
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  w.tmux.windows[0]!.screen = ready();
  await w.ctx.runner.writeFile(path.join(w.config.stateDir, 'r-1/event.json'), JSON.stringify({outcome: 'limited', text: 'API Error: 429 rate limit exceeded', at: new Date(w.runner.now()).toISOString()}));
  await collectStatus(w.ctx, {progress: false});
  w.offline(true);
  await w.ctx.hosts.windowsOf('pc');
  await w.runner.sleep(5001);
  const rows = await collectStatus(w.ctx, {progress: false});
  assert.equal(rows[0]!.state, 'host-unreachable'); assert.equal(rows[0]!.window, 'alive');
  assert.ok((await liveWindows(w.ctx)).some(w => w.host === 'pc' && w.counted !== false));
});

it('HOST-RESUME-HOLD: an explicit remote resume keeps account/host slot checks during a queue hold', async () => {
  const w = world(); await startAtTrust(w); await acceptTrust(w); w.tmux.windows.length = 0;
  await setProviderHolds(w.ctx, {claude: new Date(w.runner.now() + 3600000).toISOString()});
  assert.equal((await planResume(w.ctx, ['R-1'])).items.length, 1);
  seedTask(w.config, 'SLOT', {host: 'pc', agent: 'claude'}); w.tmux.add('slot', ready());
  assert.ok((await planResume(w.ctx, ['R-1'])).skipped.some(s => /host pc limit/.test(s.reason)));
});

it('REL0243-DISK: remote admission probes host work_dir and fails closed before setup', async () => {
  const w = world(); w.config.disk.minFreeStartGb = 1e12;
  await assert.rejects(newTasks(w.ctx, [w.spec()], {waitTrust: false}), /wstrzymane: dysk/);
  const {freshTaskDiskStartHold, taskDiskStartHold} = await import('../src/core/disk.ts');
  const held = await freshTaskDiskStartHold(w.ctx, 'pc', ['/must/not/stat/locally']);
  assert.match(held!, /dysk \[pc\]/);
  assert.ok(w.commands.some(c => c[0] === 'node' && c.at(-1) === w.work));
  assert.match(taskDiskStartHold(w.config, 'pc', [], w.runner.now())!, /świeżego/);
  await assert.rejects(newTasks(w.ctx, [w.spec()], {waitTrust: false}), /wstrzymane: dysk/);
  assert.ok(!w.commands.some(c => c[0] === 'git' && c.includes('add')), 'no worktree mutation');
  w.offline(true);
  assert.match((await freshTaskDiskStartHold(w.ctx, 'pc', []))!, /nie można/);
  const {refreshDiskFreeSpace} = await import('../src/core/disk.ts');
  const disk = await refreshDiskFreeSpace(w.ctx, {volumes: [{host: 'pc', workDir: w.work, device: 'host:pc', paths: [w.work], availableBytes: 99, totalBytes: 100, level: 'ok'}], worktreeBytes: null, measuredAt: new Date(w.runner.now()).toISOString(), level: 'ok'});
  assert.equal(disk.volumes[0]!.availableBytes, null, 'missing host health never becomes local disk free');
  assert.equal(disk.volumes[0]!.host, 'pc');
});
it('REL0244-REMOTE-FIXTURE: remote admission uses fixture disk space independent of the test host', async () => {
  const w = world();
  w.config.disk.minFreeStartGb = 512;
  await assert.rejects(newTasks(w.ctx, [w.spec()], {waitTrust: false}), /dysk \[pc\] 256 GB < 512 GB/);
});
it('REL0243-REMOTE: peak and provider holds stop remote setup; scrolled answers and snapshots retain host identity', async () => {
  const w = world();
  await setProviderHolds(w.ctx, {claude: new Date(w.runner.now() + 60000).toISOString()});
  await assert.rejects(newTasks(w.ctx, [w.spec()], {waitTrust: false}), /provider hold:/);
  assert.equal(w.commands.length, 0);
  await setProviderHolds(w.ctx, {claude: 'off'});
  w.config.providersConfig ??= {}; w.config.providersConfig.claude = {peak: [{days: 'sun-sat', from: '00:00', to: '23:59', tz: 'UTC'}]};
  await assert.rejects(newTasks(w.ctx, [w.spec()], {waitTrust: false}), /szczyt do/);
  w.config.providersConfig ??= {}; w.config.providersConfig.claude = {peak: []};
  await startAtTrust(w); await acceptTrust(w);
  const win = w.tmux.windows.find(x => x.id === w.record().windowId)!;
  win.screen = 'Choose approach?\n❯ 1. Alpha\n  2. Beta\n  3. Gamma\nEnter to select · Esc to cancel\n';
  const preview = await answerMenu(w.ctx, 'r-1', 2);
  assert.equal(preview.outcome, 'ready', preview.message);
  win.screen = 'Choose approach?\n❯ 2. Beta\n  3. Gamma\nEnter to select · Esc to cancel\n';
  const answer = await answerMenu(w.ctx, 'r-1', 2, {token: preview.token!});
  assert.equal(answer.outcome, 'answered', answer.message);
  win.screen = 'API Error: Request rejected (429) · Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-21 03:12:28';
  const rows = await collectStatus(w.ctx, {progress: false});
  assert.equal(rows[0]!.state, 'limited'); assert.equal(rows[0]!.host, 'pc');
  await publishMcpSnapshot(w.ctx, rows);
  const calls = w.sshCalls.length;
  const status = MCP_TOOLS.find(t => t.name === 'status')!;
  const result = await status.run({context: () => w.ctx, notify: async () => {}}, {format: 'json'});
  assert.equal(result.isError, undefined, result.text);
  assert.ok(result.text.includes('"host": "pc"'));
  assert.equal(w.sshCalls.length, calls, 'snapshot read starts no SSH');
});

it('REL0243-PREVIEW: MCP remote queue preview uses host disk, with no SSH or local remote-path stat', async () => {
  const w = world(); w.config.disk.minFreeStartGb = 30; w.config.mcp.allow = ['queue'];
  const tool = MCP_TOOLS.find(t => t.name === 'queue')!;
  const result = await tool.run({context: () => w.ctx, notify: async () => {}}, {spec: `---\ntask: PREVIEW\nhost: pc\nagent: claude\nrepos: [{path: app}]\n---\nFake.`});
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /dysk \[pc\].*świeżego/);
  assert.equal(w.sshCalls.length, 0);
});
it('REL0243-LINKS: remote project defaults reject closed tasks and honor links: []', async () => {
  const w = world();
  seedTask(w.config, 'OLD', {host: 'pc', closed: true, repos: [{path: '/remote/backend', worktree: '/remote/backend-old'}]});
  fs.writeFileSync(path.join(w.clone, '.agentctl.yaml'), 'links: [{from: backend, to: /remote/backend-old}]\n');
  await assert.rejects(newTasks(w.ctx, [w.spec()], {waitTrust: false}), /stale project link/);
  const clean = world();
  seedTask(clean.config, 'OLD', {host: 'pc', closed: true, repos: [{path: '/remote/backend', worktree: '/remote/backend-old'}]});
  fs.writeFileSync(path.join(clean.clone, '.agentctl.yaml'), 'links: [{from: backend, to: /remote/backend-old}]\n');
  await assert.rejects(newTasks(clean.ctx, [clean.spec('R-1', 'links: []')], {waitTrust: false}), /waits for folder trust/);
  assert.ok(!clean.commands.some(c => c[0] === 'ln'));
});

it('NODES0262-PLACEMENT: production shape routes an automatic order to the WSL worker and a pinned order to the dispatcher', async () => {
  const w = world();
  const now = w.runner.now();
  if (w.config.placement) {
    w.config.placement.prefer = ['pc', 'local'];
    w.config.placement.failoverAfterMs = 600_000;
  }
  w.config.hosts.pc!.loadThreshold = 20;
  const macRepo = path.join(w.remoteHome, 'mac-app');
  fs.mkdirSync(macRepo, { recursive: true });
  w.config.localHost = { repos: {app: macRepo} };
  const cli = { id: 'claude' as const, command: 'claude', present: true, loggedIn: 'in' as const };
  const pc = { name: 'pc', state: 'reachable' as const, probedAt: new Date(now).toISOString(), load: 2, cpus: 10, memoryFreeKb: 4 * 1024 ** 2,
    clis: [cli], tmux: {present: true}, disk: {workDir: w.work, freeKb: 80 * 1024 ** 2, totalKb: 256 * 1024 ** 2}, repos: [{name: 'app', path: w.clone, present: true}] };
  const local = { name: 'local', state: 'reachable' as const, probedAt: pc.probedAt, load: 3, cpus: 8, clis: [cli] };
  await writeHostsCache(w.runner, [pc, local]);
  const raws = splitSpecs(`---
task: AUTO-PC
host: auto
agent: claude
repos: [{path: app, branch: remote-feature}]
---
Build on the best worker.
---
task: PIN-MAC
host: local
agent: claude
repos: [{path: app, worktree: "${path.join(w.remoteHome, 'mac-wt')}"}]
---
Use the Mac.
`);
  const entries = await commitQueueAdd(w.ctx, (await planQueueAdd(w.ctx, raws)).items);
  assert.equal(describeQueue(w.config, entries, [], [], now)[0]!.entry.host, 'pc');
  assert.equal(describeQueue(w.config, entries, [], [], now)[1]!.entry.host, undefined);

  await writeHostsCache(w.runner, [{...pc, load: 21}, local]);
  assert.match(describeQueue(w.config, entries, [], [], now)[0]!.condition.text, /\[local\]/);
  await writeHostsCache(w.runner, [{...pc, disk: {...pc.disk, freeKb: 1}}, local]);
  assert.match(describeQueue(w.config, entries, [], [], now)[0]!.condition.text, /\[local\]/);
  await writeHostsCache(w.runner, [{...pc, state: 'unreachable'}, local]);
  assert.match(describeQueue(w.config, entries, [], [], now)[0]!.condition.text, /pc.*local.*failover/);
  const after = now + w.config.placement.failoverAfterMs + 1;
  await writeHostsCache(w.runner, [{...pc, state: 'unreachable', probedAt: new Date(after).toISOString()}, {...local, probedAt: new Date(after).toISOString()}]);
  assert.match(describeQueue(w.config, entries, [], [], after)[0]!.entry.placementReason ?? '', /\[local\]/);

  const { setHostPause } = await import('../src/core/host-availability.ts');
  await writeHostsCache(w.runner, [pc, local]);
  await setHostPause(w.ctx, 'pc', true, '3h');
  assert.match(describeQueue(w.config, entries, [], [], now)[0]!.condition.text, /\[local\]/);
  await setHostPause(w.ctx, 'pc', false);
  w.config.hosts.pc!.maxTotal = 1;
  assert.match(describeQueue(w.config, entries, [{host: 'pc', agent: 'codex'}], [], now)[0]!.condition.text, /\[local\]/);
  w.config.limits.claude = 1;
  assert.match(describeQueue(w.config, entries, [{host: 'pc', agent: 'claude'}], [], now)[0]!.condition.text, /claude 1\/1/);
  await setHostPause(w.ctx, 'local', true);
  w.config.limits.claude = 3;
  const memory = new QueueMemory();
  const started = await queueTick(w.ctx, memory, { notify: async () => {} });
  assert.deepEqual(started, ['AUTO-PC'], JSON.stringify(describeQueue(w.config, readQueue(w.config), [], [], w.runner.now()).map(v => v.condition)));
  await memory.idle();
  const record = readTaskRecord(w.config, 'auto-pc');
  assert.equal(record?.host, 'pc');
  assert.match(record?.placementReason ?? '', /\[pc\]/);
  assert.equal(readQueue(w.config).some(e => e.task === 'PIN-MAC'), true);
});

it('NODES0262-BASE: a Mac-only base is fetched into the worker before its worktree is created', async () => {
  const w = world();
  const raw = splitSpecs('---\ntask: R-1\nhost: pc\nagent: claude\nrepos: [{path: app, base: mac-only, branch: remote-feature}]\n---\nPrepare.')[0]!;
  w.config.hosts.pc!.macSsh = 'owner@fake-mac:2223';
  await newTasks(w.ctx, [resolveSpec(raw, {config: w.config})], {noAgent: true});
  const fetched = w.commands.findIndex(argv => argv.some(arg => arg.includes('owner@fake-mac:2223')));
  const checkout = w.commands.findIndex(argv => argv.includes('worktree') && argv.includes('add'));
  assert.ok(fetched >= 0 && checkout > fetched);
  assert.ok(w.commands[checkout]!.includes('refs/remotes/agentctl-mac/mac-only'));
});
it('REMOTE0278-LOST: a remote window that vanished at a startup dialog is dead, not needs-input', async () => {
  const w = world(); await startAtTrust(w);
  await setHeaderFields(w.ctx.runner, taskFile(w.config, 'r-1'), { prompt_delivery: 'needs-input' });
  assert.equal((await collectStatus(w.ctx, { progress: false }))[0]!.state, 'needs-input');
  w.tmux.windows.length = 0;
  assert.equal((await collectStatus(w.ctx, { progress: false }))[0]!.state, 'dead');
});
it('REMOTE0278-RESUME: remote resume planning checks the worktrees with one SSH command per host', async () => {
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  w.tmux.windows.length = 0;
  const before = w.commands.length;
  const plan = await planResume(w.ctx, ['R-1']); assert.equal(plan.items[0]!.host, 'pc');
  const checks = w.commands.slice(before).filter(c => c[0] === 'test' || (c[0] === 'sh' && c.includes('agentctl-resume')));
  assert.deepEqual(checks.map(c => c[0]), ['sh'], JSON.stringify(checks));
});

/*
 * VANISH0331 (prod 13.12 14:27, ACTL-0330 kept running): when the PC was briefly unreachable the watch alarmed "okno zniknęło bez
 * raportu": a listing that was not the tmux server's own answer (exit 1 while the host woke up, "no server running" from a session
 * that could not see the server yet) emptied the task's windows. And a remote task whose window had really ended stayed "working"
 * from the last sample, so resume refused it ("cannot be resumed") until the watch marked it dead.
 */
it('VANISH0331: an unreachable or not answering host is unknown, never a vanished window; absence needs confirmation', async () => {
  const { sampleRemoteHosts, HOST_ABSENCE_CONFIRM_MS } = await import('../src/core/host-sampler.ts');
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  const watchRow = async () => { await sampleRemoteHosts(w.ctx, [w.record()]); return (await collectStatus(w.ctx, { progress: false, remoteCachedOnly: true }))[0]!; };
  assert.equal((await watchRow()).state, 'working');
  // The host does not answer for a moment, then answers without its tmux server.
  w.offline(true); await w.runner.sleep(13_000);
  assert.notEqual((await watchRow()).state, 'dead');
  w.offline(false); w.listing({ code: 1, stdout: '', stderr: 'no server running on /tmp/tmux-1000/default' });
  await w.runner.sleep(13_000);
  let row = await watchRow();
  assert.notEqual(row.state, 'dead', row.hint ?? '');
  assert.equal(row.window, 'alive');
  assert.match(row.hint ?? '', /stan nieznany, potwierdzam/);
  // A failed listing (not tmux's own answer) in a direct status read keeps the windows too.
  w.listing({ code: 1, stdout: '', stderr: 'lost server' });
  assert.notEqual((await collectStatus(w.ctx, { progress: false }))[0]!.state, 'dead');
  w.listing({ code: 1, stdout: '', stderr: 'no server running on /tmp/tmux-1000/default' });
  // The server comes back with the window: the task keeps working, nothing was lost.
  w.listing(); await w.runner.sleep(13_000);
  row = await watchRow();
  assert.equal(row.state, 'working');
  assert.equal(readJournal(w.config).some(e => e.kind === 'dead'), false);
  // A really missing window is marked gone once the absence is confirmed.
  w.tmux.windows.length = 0;
  await w.runner.sleep(13_000);
  assert.notEqual((await watchRow()).state, 'dead');
  await w.runner.sleep(HOST_ABSENCE_CONFIRM_MS);
  assert.equal((await watchRow()).state, 'dead');
});

it('VANISH0331: resume asks the host live and accepts a remote task whose window is really gone, before the watch marks it', async () => {
  const { withResponseBudget } = await import('../src/core/response-budget.ts');
  const { sampleRemoteHosts } = await import('../src/core/host-sampler.ts');
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  await sampleRemoteHosts(w.ctx, [w.record()]);
  // The window ends; the tmux server still answers with its other windows. The last sample still says working.
  w.tmux.add('other', '$ ');
  w.tmux.windows.splice(w.tmux.windows.findIndex(win => win.name !== 'other'), 1);
  const plan = await withResponseBudget(() => planResume(w.ctx, ['R-1']), () => { throw new Error('response budget'); });
  assert.deepEqual(plan.items.map(item => item.task), ['R-1'], JSON.stringify(plan.skipped));
  // A host that does not answer leaves the task unknown: never resumed on a guess.
  const off = world(); await startAtTrust(off); await acceptTrust(off);
  await sampleRemoteHosts(off.ctx, [off.record()]);
  off.tmux.windows.length = 0; off.listing({ code: 1, stdout: '', stderr: 'lost server' });
  await assert.rejects(withResponseBudget(() => planResume(off.ctx, ['R-1']), () => { throw new Error('response budget'); }), /cannot be resumed/);
});

/*
 * LISTING0333 (0.27.18 review, low): a live listing outside the sampler (status, limits, peek) stored tmux's "no server running" as an
 * empty window list, so limits and cached reads freed the host's slots while the host was only waking up (VANISH0331 keeps them).
 */
it('LISTING0333: a "no server running" listing outside the sampler keeps the stored windows of the host', async () => {
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  const stored = async () => (await w.ctx.hosts.windows(true)).map(info => info.plain);
  await w.ctx.hosts.windows();
  assert.deepEqual(await stored(), ['r-1']);
  w.listing({ code: 1, stdout: '', stderr: 'no server running on /tmp/tmux-1000/default' });
  assert.deepEqual((await w.ctx.hosts.windows()).map(info => info.plain), [], 'the live caller still gets what tmux answered');
  assert.deepEqual(await stored(), ['r-1'], 'an answer that is not the server\'s own list must not empty the stored windows');
  // The server's own list (here: without the window) does replace them.
  w.listing(); w.tmux.windows.length = 0; w.tmux.add('other', '$ ');
  await w.ctx.hosts.windows();
  assert.deepEqual(await stored(), []);
});

/*
 * AMBIGUOUS0333 (0.27.18 review, low): resume's live absence check (VANISH0331) took a task window as gone when the server listed two
 * windows of its name and neither carried the recorded window ID, so resume could start a second agent next to a running one.
 */
it('AMBIGUOUS0333: resume does not take a remote window as gone while the server lists windows of its name it cannot attribute', async () => {
  const { withResponseBudget } = await import('../src/core/response-budget.ts');
  const { sampleRemoteHosts } = await import('../src/core/host-sampler.ts');
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  await sampleRemoteHosts(w.ctx, [w.record()]);
  // The recorded window is replaced by two windows of the same name (a restart next to a leftover): the identity is ambiguous.
  w.tmux.windows.length = 0; w.tmux.add('r-1', '$ '); w.tmux.add('r-1', '$ ');
  await assert.rejects(withResponseBudget(() => planResume(w.ctx, ['R-1']), () => { throw new Error('response budget'); }), /cannot be resumed/);
});

/*
 * REMOTEGONE0341 (WALL agentctl-931/932 on host pc: "okno zniknęło bez raportu" right after REVIEW-CLUTTER-PUSH-1, HEMS-2-PC-WSL-FIX-1,
 * PC-WSL-CLEAN-1 and RC2-GATE-PC-1 started; each agent went on and reported 30–60 min later). VANISH0331 confirmed an absence only for a
 * window an earlier sample had seen; the window of a task that had just started was declared gone on one sample without it: taken while
 * the start opened it (the pc tmux server exits with its last window, so "no server running"), or before its launch, or with a leftover
 * window of the same name that the server listed but could not attribute.
 */
it('REMOTEGONE0341: one sample without a new task\'s window never marks it gone; the absence is confirmed first', async () => {
  const { sampleRemoteHosts, HOST_ABSENCE_CONFIRM_MS } = await import('../src/core/host-sampler.ts');
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  const watchRow = async () => { await sampleRemoteHosts(w.ctx, [w.record()]); return (await collectStatus(w.ctx, { progress: false, remoteCachedOnly: true }))[0]!; };
  // The first sample of the new task: the host's tmux server is not up yet (a new server for the first window of a batch).
  const windows = [...w.tmux.windows];
  w.tmux.windows.length = 0; w.listing({ code: 1, stdout: '', stderr: 'no server running on /tmp/tmux-1000/default' });
  let row = await watchRow();
  assert.notEqual(row.state, 'dead', row.hint ?? '');
  assert.match(row.hint ?? '', /stan nieznany, potwierdzam/);
  // The next sample sees the window: the task works, nothing was declared lost.
  w.tmux.windows.push(...windows); w.listing(); await w.runner.sleep(13_000);
  row = await watchRow();
  assert.equal(row.state, 'working');
  // The same with the server's own answer (it lists other windows): one sample without the window is not enough either.
  w.tmux.add('other', '$ ');
  w.tmux.windows.splice(w.tmux.windows.findIndex(win => win.name === 'r-1'), 1);
  await w.runner.sleep(13_000);
  assert.notEqual((await watchRow()).state, 'dead');
  // A really missing window is marked gone once the absence is confirmed.
  await w.runner.sleep(HOST_ABSENCE_CONFIRM_MS);
  assert.equal((await watchRow()).state, 'dead');
});

it('REMOTEGONE0341: a sample taken before the window was opened says nothing about the window', async () => {
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  const before = w.runner.now();
  // The sample of the start's first moments: the task had started, tmux had not opened its window yet.
  await w.ctx.hosts.markSampled('pc', [w.record()], new Map([['r-1', { at: before, identity: hostSampleIdentity(w.record()) }]]));
  await w.runner.sleep(5_000);
  await setHeaderFields(w.ctx.runner, taskFile(w.config, 'r-1'), { launch_at: new Date(w.runner.now()).toISOString() });
  const row = (await collectStatus(w.ctx, { progress: false, remoteCachedOnly: true }))[0]!;
  assert.notEqual(row.state, 'dead', row.hint ?? '');
  assert.equal(row.window, 'alive');
});

it('REMOTEGONE0341: a window the server lists under the task\'s name but cannot attribute is unknown, never gone', async () => {
  const { sampleRemoteHosts, HOST_ABSENCE_CONFIRM_MS } = await import('../src/core/host-sampler.ts');
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  const watchRow = async () => { await sampleRemoteHosts(w.ctx, [w.record()]); return (await collectStatus(w.ctx, { progress: false, remoteCachedOnly: true }))[0]!; };
  assert.equal((await watchRow()).state, 'working');
  // A dead window of an earlier attempt and the new one share the name; neither carries the recorded window ID yet.
  w.tmux.windows.length = 0; w.tmux.add('r-1', 'Working (esc to interrupt)'); w.tmux.add('r-1', '$ ');
  await w.runner.sleep(13_000);
  assert.notEqual((await watchRow()).state, 'dead');
  await w.runner.sleep(2 * HOST_ABSENCE_CONFIRM_MS);
  const row = await watchRow();
  assert.notEqual(row.state, 'dead', row.hint ?? '');
  assert.match(row.hint ?? '', /stan nieznany/);
});

/*
 * VANISHSPAM0346 (prod 29.12 from 06:48 on 0.27.20, host pc after its tmux server/WSL restarted): DEVELOP-BE-SIMFIX, REVIEW-SIM-FIX-1 and
 * HEMS-2-PC-BAKE-VOIV7-1 got "OKNO ZNIKNĘŁO … okno zniknęło bez raportu" every 1–2 minutes for hours: the sample after a confirmed absence
 * started REMOTEGONE0341's confirmation again (row back to unknown), and 60 s later the watch journalled and notified the window gone again.
 */
it('VANISHSPAM0346: a gone remote window is journalled and notified once per attempt, through absent samples, host flaps and a watch restart', async () => {
  const { HOST_ABSENCE_CONFIRM_MS } = await import('../src/core/host-sampler.ts');
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  const notices: string[] = [], notify = { notify: async (_t: string, text: string) => { notices.push(text); } };
  let ctx = w.ctx, memory = new WatchMemory();
  const tick = async () => { await watchTick(ctx, memory, notify); await w.runner.sleep(13_000); };
  const gone = () => readJournal(w.config).filter(e => e.kind === 'dead' && e.task === 'R-1').length;
  const goneNotices = () => notices.filter(n => n.includes('R-1: okno zniknęło')).length;
  const state = async () => (await collectStatus(ctx, { progress: false, remoteCachedOnly: true }))[0]!.state;
  await tick();
  assert.equal(await state(), 'working');
  // The pc tmux server restarts without the task's window: "no server running", then the server's own list without it.
  const windows = [...w.tmux.windows];
  w.tmux.windows.length = 0; w.listing({ code: 1, stdout: '', stderr: 'no server running on /tmp/tmux-1000/default' });
  await tick();
  // REMOTEGONE0341 still holds: one sample (and anything shorter than the confirmation) is not a gone window.
  assert.notEqual(await state(), 'dead');
  assert.equal(gone(), 0);
  w.listing(); w.tmux.add('other', '$ ');
  for (let t = 0; t * 13_000 < HOST_ABSENCE_CONFIRM_MS + 13_000; t++) await tick();
  assert.equal(await state(), 'dead');
  assert.equal(gone(), 1);
  // Hours of absent samples: still the one entry and the one notification.
  for (let t = 0; t < 40; t++) await tick();
  assert.equal(await state(), 'dead');
  // The host flaps (unreachable, then back) and the watch restarts (new memory, new context): nothing is announced again.
  w.offline(true); await w.ctx.hosts.windowsOf('pc').catch(() => undefined); await w.runner.sleep(5001); await tick(); await tick();
  assert.equal(await state(), 'host-unreachable');
  w.offline(false); await w.runner.sleep(300_001);
  for (let t = 0; t < 10; t++) await tick();
  ctx = new Context(w.runner, w.config, () => {}); memory = new WatchMemory();
  for (let t = 0; t < 10; t++) await tick();
  assert.equal(await state(), 'dead');
  assert.equal(gone(), 1, JSON.stringify(readJournal(w.config).filter(e => e.task === 'R-1').map(e => `${e.kind}: ${e.text}`)));
  assert.equal(goneNotices(), 1, JSON.stringify(notices));
  // A real reappearance (the window is listed again), then a new absence: announced once more, after the confirmation again.
  w.tmux.windows.length = 0; w.tmux.windows.push(...windows);
  await tick(); await tick();
  assert.equal(await state(), 'working');
  w.tmux.windows.length = 0; w.tmux.add('other', '$ ');
  await tick();
  assert.notEqual(await state(), 'dead');
  for (let t = 0; t < 20; t++) await tick();
  assert.equal(await state(), 'dead');
  assert.equal(gone(), 2);
  assert.equal(goneNotices(), 2, JSON.stringify(notices));
});

/*
 * REMOTEENV0279 (agentctl-692): a remote Codex task got CODEX_HOME of the Mac (usage.codex_dir, agents.codex.env, env:) in its launch
 * script, so codex on the host looked for its sessions and config in a Mac directory. The host keeps hosts.<h>.env or the CLI default.
 */
it('REMOTEENV0279: Mac provider homes are never forwarded to a host; hosts.<h>.env homes are; doctor warns on a Mac path in a host env', async () => {
  const mac = '/Users/owner';
  const w = world('codex', `env: {CLAUDE_CONFIG_DIR: ${mac}/.claude}\nagents:\n  codex:\n    env: {CODEX_HOME: ${mac}/.codex, CODEX_MARKER: kept}\n`);
  await startAtTrust(w);
  const script = fs.readFileSync(path.join(w.record().remoteDir!, 'start.sh'), 'utf8');
  assert.doesNotMatch(script, /CODEX_HOME|CLAUDE_CONFIG_DIR/, script);
  assert.match(script, /CODEX_MARKER=/);
  assert.equal(w.record().env.CODEX_HOME, undefined);
  assert.equal(w.record().env.CLAUDE_CONFIG_DIR, undefined);
  const own = world('codex', '');
  own.config.hosts.pc!.env = { ...own.config.hosts.pc!.env, CODEX_HOME: '~/.codex-pc' };
  await startAtTrust(own);
  const ownScript = fs.readFileSync(path.join(own.record().remoteDir!, 'start.sh'), 'utf8');
  assert.match(ownScript, new RegExp(`CODEX_HOME='?${own.remoteHome}/\\.codex-pc`), ownScript);
  own.config.hosts.pc!.env = { CODEX_HOME: `${mac}/.codex` };
  const { runDoctor } = await import('../src/core/doctor.ts');
  const checks = await runDoctor(own.runner, () => own.config, null, undefined, undefined, mac, { AGENTCTL_HOME: path.dirname(own.config.path) }, { cachedOnly: true });
  const warn = checks.find(c => c.name === 'host pc env');
  assert.equal(warn?.status, 'warn', JSON.stringify(checks.filter(c => c.name.startsWith('host'))));
  assert.match(warn!.detail, /CODEX_HOME=\/Users\/owner\/\.codex points at a Mac path/);
});

/*
 * REMOTESTART0279 (agentctl-692): a remote start that failed (readiness timeout, or a host check before TASK.md) left its checkout and its
 * window on the host. A retry or a replacement with another agent and the same task id then failed on "remote worktree … already exists"
 * or "task window already exists". The failed start's window goes, its checkout is taken over or removed.
 */
const claudeSpec = (w: ReturnType<typeof world>) => resolveSpec(splitSpecs(`---\ntask: R-1\nhost: pc\nagent: claude\nmodel: opus\neffort: high\nrepos: [{path: app, base: origin/main, branch: remote-feature}]\n---\nRun a deterministic remote task.`)[0]!, { config: w.config });
it('REMOTESTART0279: after a readiness failure on the host, the same task id starts again with another agent', async () => {
  const w = world('codex', 'providers_config:\n  codex: {ready_timeout_s: 1}\n');
  w.tmux.newWindowScreen = 'Loading codex...\n';
  await assert.rejects(newTasks(w.ctx, [w.spec()], { waitTrust: false }), /did not show its input prompt/);
  assert.equal(w.record().promptDelivery, 'needs-attention');
  assert.match(fs.readFileSync(path.join(w.config.stateDir, 'r-1', 'start-failure-screen.txt'), 'utf8'), /Loading codex/);
  w.tmux.newWindowScreen = TRUST;
  await assert.rejects(newTasks(w.ctx, [claudeSpec(w)], { waitTrust: false }), /waits for folder trust/);
  assert.equal(w.record().agent, 'claude');
  assert.equal(w.tmux.windows.length, 1, 'the failed start window is closed before the new one opens');
  assert.equal((await peekTask(w.ctx, 'R-1')).task, 'R-1');
});
it('REMOTESTART0279: a remote start that fails before TASK.md removes the checkout it created', async () => {
  const w = world('codex');
  const exec = w.runner.exec.bind(w.runner);
  let broken = true;
  w.runner.exec = (cmd, args, opts) => broken && cmd === 'ssh' && /codex'? --version/.test(args.at(-1) ?? '') ? Promise.resolve({ code: 127, stdout: '', stderr: 'codex: not found' }) : exec(cmd, args, opts);
  await assert.rejects(newTasks(w.ctx, [w.spec()], { waitTrust: false }), /codex/);
  const worktree = path.join(w.work, 'app-r-1');
  assert.ok(w.commands.some(c => c[0] === 'git' && c.includes('worktree') && c.includes('remove')), JSON.stringify(w.commands.filter(c => c[0] === 'git')));
  assert.equal(fs.existsSync(path.join(worktree, '.agentctl.yaml')) && !w.commands.some(c => c.includes('remove')), false);
  broken = false;
  w.tmux.newWindowScreen = TRUST;
  await assert.rejects(newTasks(w.ctx, [claudeSpec(w)], { waitTrust: false }), /waits for folder trust/);
  assert.equal(w.record().agent, 'claude');
});

/*
 * REMOTEREPORT0279 (agentctl-698): a host task whose spec said `report: ~/…` (and whose prompt named that path) wrote its report on the host
 * at that path or under <work_dir>/reports/<TASK>/; watch only read <work_dir>/reports/<window>/<TASK>.md, so the task stayed `working`.
 */
it('REMOTEREPORT0279: the agent is told the host report path; a report under <work_dir>/reports/<TASK>/ is mirrored and the task is report-ready', async () => {
  const w = world();
  const spec = w.spec('R-1');
  const mac = spec.report, home = path.dirname(w.config.cache), tilde = `~/${path.relative(home, mac)}`;
  spec.prompt = `Write the report to ${tilde} when done (absolute: ${mac}).`;
  const { remoteReportPrompt } = await import('../src/core/host-task.ts');
  assert.equal(remoteReportPrompt({ ...spec, remoteReport: '/h/work/reports/r-1/R-1.md' }, home).includes(tilde), false);
  const original = spec.prompt;
  spec.prompt = original.replace(tilde, mac);
  await assert.rejects(newTasks(w.ctx, [spec], { waitTrust: false }), /waits for folder trust/);
  await acceptTrust(w);
  const pasted = w.pastes[0]!;
  assert.equal(w.record().report, mac);
  assert.ok(!pasted.includes(mac), pasted);
  assert.match(pasted, new RegExp(`runs on host pc: write the report to ${w.record().remoteReport!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal((await collectStatus(w.ctx, { progress: false }))[0]!.state, 'working');
  const text = `Werdykt: PASS\n<!-- agentctl:attempt ${w.record().attemptId} -->\n\n\`\`\`agentctl-outputs\nversion: 1\nverdict: PASS\ncommits: []\nintegrate: []\ndecisions: []\nactions: []\nchecks: []\nnotes: []\n\`\`\`\n<!-- agentctl:report-end -->\n`;
  const byTask = path.join(w.work, 'reports', 'R-1');
  fs.mkdirSync(byTask, { recursive: true });
  fs.writeFileSync(path.join(byTask, 'R-1.md'), text);
  w.tmux.windows[0]!.screen = ready();
  const rows = await collectStatus(w.ctx, { progress: false });
  assert.equal(rows[0]!.state, 'report-ready');
  assert.equal(fs.readFileSync(mac, 'utf8'), text);
});

/*
 * PERF0279 (agentctl-698, prod 03.12): an exclusive perf task held the PC for 1h38m while it waited for folder trust; 11 PC tasks queued
 * behind it and nothing said who held the host or why. The holder, its age and state are shown; a holder waiting for the owner longer
 * than perf.holder_wait_max is said once; `perf: {exclusive: false}` shares the host; a report frees it.
 */
it('PERF0279: the perf holder is shown with its state, said once after holder_wait_max, freed by its report; exclusive: false shares the host', async () => {
  const { statusBanners } = await import('../src/core/status-banners.ts');
  const { checkHostLimit } = await import('../src/core/host-limits.ts');
  const w = world('claude', 'perf: {holder_wait_max: 10m}\n');
  await assert.rejects(newTasks(w.ctx, [w.spec('R-1', 'class: perf')], { waitTrust: false, trackStart: true }), /waits for folder trust/);
  const rows = await collectStatus(w.ctx, { progress: false });
  assert.equal(rows[0]!.state, 'needs-trust');
  const banner = statusBanners(w.config, rows, w.runner.now()).join('\n');
  assert.match(banner, /perf \[pc\]: R-1 trzyma rezerwację od \d\d:\d\d \(.*\), stan needs-trust – czeka na zaufanie folderu/);
  assert.match(checkHostLimit(w.config, { host: 'pc', agent: 'codex' }, await liveWindows(w.ctx)) ?? '', /exclusive perf reservation/);
  const notices: string[] = [], memory = new WatchMemory(), notify = { notify: async (_t: string, text: string) => { notices.push(text); } };
  await watchTick(w.ctx, memory, notify);
  await w.runner.sleep(600_001);
  await watchTick(w.ctx, memory, notify);
  await w.runner.sleep(60_000);
  await watchTick(w.ctx, memory, notify);
  assert.equal(notices.filter(n => n.includes('perf.holder_wait_max')).length, 1, JSON.stringify(notices));
  assert.equal(readJournal(w.config).filter(e => e.kind === 'perf-holder').length, 1);
  await acceptTrust(w);
  const text = `Werdykt: PASS\n<!-- agentctl:attempt ${w.record().attemptId} -->\n\n\`\`\`agentctl-outputs\nversion: 1\nverdict: PASS\ncommits: []\nintegrate: []\ndecisions: []\nactions: []\nchecks: []\nnotes: []\n\`\`\`\n<!-- agentctl:report-end -->\n`;
  fs.writeFileSync(w.record().remoteReport!, text);
  w.tmux.windows[0]!.screen = ready();
  const done = await collectStatus(w.ctx, { progress: false });
  assert.equal(done[0]!.state, 'report-ready');
  assert.equal(checkHostLimit(w.config, { host: 'pc', agent: 'codex' }, await liveWindows(w.ctx, done)), undefined, 'the report frees the host');
  assert.deepEqual(statusBanners(w.config, done, w.runner.now()), []);
  const shared = world('claude');
  await assert.rejects(newTasks(shared.ctx, [shared.spec('R-1', 'class: perf\nperf: {exclusive: false}')], { waitTrust: false, trackStart: true }), /waits for folder trust/);
  assert.equal(shared.record().perf?.exclusive, false);
  assert.equal(checkHostLimit(shared.config, { host: 'pc', agent: 'codex' }, await liveWindows(shared.ctx)), undefined, 'a shared perf task does not hold the host');
  assert.deepEqual(statusBanners(shared.config, await collectStatus(shared.ctx, { progress: false }), shared.runner.now()), []);
});

/*
 * REMOTEPEEK0279 (prod 03.12: `peek PC-SMOKE-1` → "no tmux window in session agentctl"): a leftover window of an earlier attempt on the host
 * made the window identity ambiguous, and an MCP read trusted a stale cached host listing; peek and send then found no window at all.
 */
it('REMOTEPEEK0279: peek and send reach a host window despite a leftover window of the same name and a stale cached listing', async () => {
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  w.tmux.windows[0]!.screen = ready('claude', '');
  w.tmux.add('r-1', 'leftover of an earlier attempt\n');
  const peek = await peekTask(w.ctx, 'R-1');
  assert.equal(peek.task, 'R-1');
  assert.ok(!peek.lines.join('\n').includes('leftover'), peek.lines.join('\n'));
  const sent = await sendPrompts(w.ctx, [{ task: 'R-1', window: 'r-1', prompt: 'A follow-up on the host.' }]);
  assert.equal(sent[0]!.warning, undefined, sent[0]!.message);
  w.ctx.hosts.connection('pc').windows = [];
  fakeWatcher(w.config);
  const deps = { context: () => w.ctx, notify: async () => {}, budgetClock: { now: () => w.runner.now(), schedule: () => () => {} } };
  const mcp = await MCP_TOOLS.find(tool => tool.name === 'peek')!.run(deps, { task: 'R-1' });
  assert.match(mcp.text, /R-1: last \d+ lines of its window/, mcp.text);
  w.tmux.windows.length = 0;
  await assert.rejects(peekTask(w.ctx, 'R-1'), /no tmux window on host pc \(session "agentctl-pc"\)/);
  // A remote start that fails readiness saves the last screen it saw even when the host pane cannot be read any more.
  const { saveStartFailureScreen } = await import('../src/core/start-failure.ts');
  const file = await saveStartFailureScreen(w.ctx, 'r-1', undefined, 'codex starting...\n');
  assert.equal(fs.readFileSync(file!, 'utf8'), 'codex starting...\n');
});

/*
 * QUEUEHOLD0279 (prod incident 03.12): "perf: przekroczono wait_max (queue retry)" was a dead end. The entry stayed queued with a sticky hold,
 * queue_retry said "is queued, not failed", unblock said "not blocked", queue_up kept it, and the hold stayed for hours with the PC idle.
 */
const freshSample = (w: ReturnType<typeof world>) => writeHostsCache(w.runner, [{ name: 'pc', state: 'reachable', probedAt: new Date(w.runner.now()).toISOString(), load: 0, cpus: 8, clis: [{ id: 'claude', present: true, loggedIn: 'in' }], tmux: { present: true }, repos: [{ name: 'app', present: true }], disk: { workDir: w.work, freeKb: 256 * 1024 ** 2, totalKb: 1024 ** 3 } } as never]);
async function heldPerf() {
  const w = world();
  await startAtTrust(w);
  await freshSample(w);
  const raws = splitSpecs('---\ntask: R-9\nhost: pc\nagent: claude\nclass: perf\nrepos: [{path: app, base: origin/main, branch: remote-perf}]\n---\nMeasure.');
  await commitQueueAdd(w.ctx, (await planQueueAdd(w.ctx, raws)).items);
  const memory = new QueueMemory(), notify = { notify: async () => {} };
  await queueTick(w.ctx, memory, notify);
  assert.ok(readQueue(w.config)[0]!.perfWaitSince, 'the perf entry waits for the running task');
  await w.runner.sleep(w.config.perf.waitMaxMs + 1000);
  await freshSample(w);
  await queueTick(w.ctx, memory, notify);
  const entry = readQueue(w.config)[0]!;
  assert.equal(entry.holdNotified, true);
  const view = describeQueue(w.config, [entry], await liveWindows(w.ctx))[0]!;
  assert.match(view.condition.text, /agentctl queue retry R-9/);
  return { w, memory, notify };
}
it('QUEUEHOLD0279: a perf hold clears by itself when the host becomes free; the entry starts within one tick', async () => {
  const { w, memory, notify } = await heldPerf();
  await closeTask(w.ctx, 'R-1');
  await freshSample(w);
  const began = await queueTick(w.ctx, memory, notify);
  assert.deepEqual(began, ['R-9']);
  await Promise.all([...memory.inflight.values()].map(item => item.promise));
  assert.ok(readJournal(w.config).some(e => e.kind === 'unblocked' && e.task === 'R-9'));
});
it('QUEUEHOLD0279: queue retry (CLI and MCP) accepts a held queued task and clears its hold', async () => {
  const { w } = await heldPerf();
  const tool = MCP_TOOLS.find(t => t.name === 'queue_retry')!;
  fakeWatcher(w.config);
  const deps = { context: () => w.ctx, notify: async () => {}, budgetClock: { now: () => w.runner.now(), schedule: () => () => {} } };
  const preview = await tool.run(deps, { task: 'R-9' });
  assert.doesNotMatch(preview.text, /not failed/, preview.text);
  const { retryEntry } = await import('../src/core/queue.ts');
  const again = await retryEntry(w.ctx, 'R-9');
  assert.equal(again.status, 'queued');
  const entry = readQueue(w.config)[0]!;
  assert.equal(entry.perfWaitSince, undefined);
  assert.equal(entry.holdNotified, undefined);
  assert.equal(entry.holdReason, undefined);
});

/*
 * WATCHHOST0279 (agentctl-698): after `watch --restart` status collection and host sampling were skipped for > 30 min ("brak świeżej próbki
 * hosta"): remote mirrors were read one task after another inside status collection, and a hung host probe kept the sampling guard set.
 */
it('WATCHHOST0279: a hung remote mirror does not hold status collection; a hung host probe does not block the next sample', { timeout: 60_000 }, async () => {
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  const exec = w.runner.exec.bind(w.runner);
  let hang = true;
  w.runner.exec = (cmd, args, opts) => hang && cmd === 'ssh' && /node' -e|node -e/.test(args.at(-1) ?? '') && (args.at(-1) ?? '').includes('remote-transfers') === false && (args.at(-1) ?? '').includes('receipt.json')
    ? new Promise(() => {}) : exec(cmd, args, opts);
  // The fake SSH promise has no handle, so the ceiling keeps the loop alive for the collection budget.
  let ceilingTimer: NodeJS.Timeout | undefined;
  const ceiling = new Promise<never>((_, reject) => {
    ceilingTimer = setTimeout(() => reject(Error('status collection waited on the hung host')), 20_000);
  });
  const rows = await Promise.race([
    collectStatus(w.ctx, { progress: false, remoteSyncBudgetMs: 50 } as Parameters<typeof collectStatus>[1]), ceiling,
  ]).finally(() => clearTimeout(ceilingTimer));
  assert.equal(rows[0]!.task, 'R-1');
  const { refreshHostHealth } = await import('../src/core/disk.ts');
  const { readHostsCache } = await import('../src/core/hosts.ts');
  // The hosts cache is per AGENTCTL_HOME (shared by the tests of this file): start from an old sample.
  await writeHostsCache(w.runner, [{ name: 'pc', state: 'reachable', probedAt: new Date(0).toISOString() } as never, { name: 'local', state: 'reachable', probedAt: new Date(0).toISOString() } as never]);
  let probes = 0;
  w.runner.exec = (cmd, args, opts) => {
    if (cmd === 'ssh' && hang) { probes++; return new Promise(() => {}); }
    return exec(cmd, args, opts);
  };
  void (refreshHostHealth as (ctx: unknown, force: boolean, budget: number) => Promise<void>)(w.ctx, true, 50);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.ok(probes > 0, 'the first sample probes the host and hangs');
  hang = false;
  await w.runner.sleep(31_000);
  await (refreshHostHealth as (ctx: unknown, force: boolean, budget: number) => Promise<void>)(w.ctx, true, 5000);
  const cache = readHostsCache();
  assert.ok(cache?.hosts.some(h => h.name === 'pc' && Date.parse(h.probedAt) > 0), 'a later sample writes the hosts cache although the first probe still hangs');
});

/*
 * WATCHSTALL0318 (prod 09.12 19:46–20:43, v0.27.12): the watch stayed alive but published no fresh snapshot for 57 min while the PC host
 * flapped. Status collection read the host itself (window listing, screens, report/transcript mirrors over SSH) and the snapshot waits for
 * status collection, so every tick ran out of budget and only re-published the old data as degraded. Remote reads now run in their own
 * bounded per-host sampler; status collection reads the last sample and marks it stale.
 */
it('WATCHSTALL0318: a hanging or flapping host never holds snapshot publication; remote rows keep the last sample, marked stale', { timeout: 60_000 }, async () => {
  const { watchSnapshotPath } = await import('../src/core/watch-snapshot.ts');
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  const memory = new WatchMemory(), notify = { notify: async () => {} };
  // Step budgets are cut to 1 s (real time) so a stage that waits for the host shows up as a late tick, not as a slow test.
  const stepClock = { now: () => performance.now(), schedule(expire: () => void, delay: number) { const t = setTimeout(expire, Math.min(delay, 1000)); return () => clearTimeout(t); } };
  const tick = async () => {
    const started = performance.now();
    await watchTick(w.ctx, memory, notify, { backgroundStarts: true, stepClock });
    return performance.now() - started;
  };
  const snapshot = () => JSON.parse(fs.readFileSync(watchSnapshotPath(w.config), 'utf8'));
  await tick();
  await Promise.allSettled(memory.maintenance);
  const exec = w.runner.exec.bind(w.runner);
  let calls = 0;
  const releaseFailures: Array<() => void> = [];
  // Flapping host: every other SSH call is held until recovery, the others are refused at once.
  w.runner.exec = (cmd, args, opts) => {
    if (cmd !== 'ssh') return exec(cmd, args, opts);
    calls++;
    const failed = { code: 255, stdout: '', stderr: 'ssh: connect to host fake-pc port 22: Operation timed out' };
    return calls % 2 ? new Promise(resolve => { releaseFailures.push(() => resolve(failed)); }) : Promise.resolve(failed);
  };
  for (let n = 0; n < 6; n++) {
    await w.runner.sleep(15_000);
    const elapsed = await tick();
    const snap = snapshot();
    assert.equal(snap.at, w.runner.now(), `tick ${n}: a complete snapshot of this tick is published (degraded: ${snap.degraded})`);
    assert.equal(snap.degraded, undefined);
    assert.ok(elapsed < 2000, `tick ${n} took ${Math.round(elapsed)} ms`);
  }
  assert.ok(calls > 0, 'the sampler kept trying the host');
  const row = snapshot().rows.find((r: { task: string }) => r.task === 'R-1');
  assert.ok(row, 'the remote row stays listed');
  if (row.state !== 'host-unreachable') assert.match(row.hint ?? '', /próbka hosta pc sprzed \d+ s/, 'rows from an old host sample are marked stale');
  // Recovery: the next sample is applied when ready and the marker goes away.
  w.runner.exec = exec;
  for (const release of releaseFailures) release();
  await w.runner.sleep(300_001);
  for (let n = 0; n < 3; n++) {
    await tick();
    await Promise.allSettled(memory.maintenance);
    await w.runner.sleep(5_000);
  }
  await tick();
  const recovered = snapshot().rows.find((r: { task: string }) => r.task === 'R-1');
  assert.doesNotMatch(recovered.hint ?? '', /próbka hosta pc/);
});

it('WATCHSAMPLE0319: failed remote capture cannot refresh a sample; recovery mirrors the report', async t => {
  const w = world(); await startAtTrust(w); await acceptTrust(w);
  const memory = new WatchMemory(), notifier = { notify: async () => {} };
  const row = () => memory.rows?.find(item => item.task === 'R-1');
  await watchTick(w.ctx, memory, notifier);
  const pastes = w.pastes.length;
  assert.equal(row()?.window, 'alive');
  assert.doesNotMatch(row()?.hint ?? '', /próbk[ai] hosta/);

  await w.runner.sleep(61_000);
  const exec = w.runner.exec.bind(w.runner);
  const capture = t.mock.method(w.runner, 'exec', (cmd: string, args: string[], opts?: ExecOptions) =>
    cmd === 'ssh' && args.at(-1)?.includes('tmux capture-pane')
      ? Promise.resolve({ code: 1, stdout: '', stderr: 'pane unavailable' })
      : exec(cmd, args, opts));
  await watchTick(w.ctx, memory, notifier);
  assert.equal(row()?.window, 'alive');
  assert.match(row()?.hint ?? '', /próbka hosta pc sprzed \d+ s/);
  assert.equal(w.pastes.length, pastes);

  capture.mock.restore();
  const record = w.record();
  const report = `Werdykt: PASS\n<!-- agentctl:attempt ${record.attemptId} -->\n<!-- agentctl:report-end -->\n`;
  fs.mkdirSync(path.dirname(record.remoteReport!), { recursive: true });
  fs.writeFileSync(record.remoteReport!, report);
  w.tmux.windows[0]!.screen = ready('claude');
  await watchTick(w.ctx, memory, notifier);
  assert.equal(fs.readFileSync(record.report, 'utf8'), report);
  assert.doesNotMatch(row()?.hint ?? '', /próbk[ai] hosta/);
  assert.equal(w.pastes.length, pastes);
});

it('HOSTGCRECOVER0319: GC follows the current probe even with an older offline task connection', async t => {
  const { refreshHostHealth } = await import('../src/core/disk.ts');
  const w = world(); await startAtTrust(w);
  // There are only closed records, so the task sampler will never update this backoff.
  await setHeaderFields(w.runner, taskFile(w.config, w.record().window), { closed: true });
  w.ctx.hosts.connection('pc').unreachable = true;
  const exec = w.runner.exec.bind(w.runner);
  let plans = 0;
  t.mock.method(w.runner, 'exec', (cmd: string, args: string[], opts?: ExecOptions) => {
    if (cmd === 'ssh' && opts?.input && JSON.parse(opts.input).olderThanMs) plans++;
    return exec(cmd, args, opts);
  });
  const refresh = async () => {
    await refreshHostHealth(w.ctx);
    await new Promise(resolve => setImmediate(resolve));
  };
  await writeHostsCache(w.runner, []);
  await w.runner.sleep(31_000);
  w.offline(true);
  await refresh();
  assert.equal(plans, 0);

  await w.runner.sleep(31_000);
  w.offline(false);
  await refresh();
  assert.equal(plans, 1);
  await w.runner.sleep(31_000);
  await refresh();
  assert.equal(plans, 1);
  await w.runner.sleep(10 * 60_000);
  await refresh();
  assert.equal(plans, 2);
});

it('WATCHPEER0319: a failed pane read leaves other tasks on the same host fresh', async t => {
  const w = world();
  const stalled = seedTask(w.config, 'R-1', { host: 'pc' });
  const healthy = seedTask(w.config, 'R-2', { host: 'pc' });
  const stalledPane = w.tmux.add(stalled.window, 'Working (esc to interrupt)\n');
  w.tmux.add(healthy.window, 'Working (esc to interrupt)\n');
  const memory = new WatchMemory(), notifier = { notify: async () => {} };
  await watchTick(w.ctx, memory, notifier);
  await w.runner.sleep(61_000);
  const exec = w.runner.exec.bind(w.runner);
  t.mock.method(w.runner, 'exec', (cmd: string, args: string[], opts?: ExecOptions) =>
    cmd === 'ssh' && args.at(-1)?.includes('tmux capture-pane') && args.at(-1)?.includes(stalledPane.id)
      ? Promise.resolve({ code: 1, stdout: '', stderr: 'pane unavailable' })
      : exec(cmd, args, opts));
  await watchTick(w.ctx, memory, notifier);
  const row = (task: string) => memory.rows?.find(item => item.task === task);
  assert.match(row(stalled.task)?.hint ?? '', /próbka hosta pc sprzed \d+ s/);
  assert.equal(row(healthy.task)?.window, 'alive');
  assert.doesNotMatch(row(healthy.task)?.hint ?? '', /próbk[ai] hosta/);
});

it('ROUTE0329: an automatic order never goes to a host that cannot get a base that exists only in this machine\'s clone; previews warn', async () => {
  const w = world();
  const now = w.runner.now();
  w.config.placement.default = 'auto';
  w.config.placement.prefer = ['pc', 'local'];
  w.config.hosts.pc!.loadThreshold = 20;
  // The Mac clone: a feature branch that was never pushed (refs/heads only).
  const macRepo = path.join(path.dirname(w.remoteHome), 'Users/owner/src/app');
  const git = path.join(macRepo, '.git');
  fs.mkdirSync(path.join(git, 'refs/heads/claude'), { recursive: true });
  fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/master\n');
  fs.writeFileSync(path.join(git, 'refs/heads/claude/ESCORT-INT-14'), `${SHA}\n`);
  w.config.localHost = { repos: { app: macRepo } };
  const cli = { id: 'claude' as const, command: 'claude', present: true, loggedIn: 'in' as const };
  const pc = { name: 'pc', state: 'reachable' as const, probedAt: new Date(now).toISOString(), load: 0, cpus: 10, clis: [cli], tmux: { present: true },
    disk: { workDir: w.work, freeKb: 80 * 1024 ** 2, totalKb: 256 * 1024 ** 2 }, repos: [{ name: 'app', path: w.clone, present: true }] };
  await writeHostsCache(w.runner, [pc, { name: 'local', state: 'reachable' as const, probedAt: pc.probedAt, load: 3, cpus: 8, clis: [cli] }]);
  const text = (host = '') => `---\ntask: ESCORT-FIX-5\n${host}agent: claude\nrepos: [{path: ${macRepo}, base: claude/ESCORT-INT-14, branch: escort-fix-5}]\n---\nFix the escort.`;
  const plan = await planQueueAdd(w.ctx, splitSpecs(text()));
  assert.match(plan.summary.join('\n'), /WARNING: host auto skips \[pc\] baza claude\/ESCORT-INT-14 tylko w klonie .*Users\/owner\/src\/app.* → local only/);
  const entries = await commitQueueAdd(w.ctx, plan.items);
  const view = () => describeQueue(w.config, entries, [], [], now)[0]!;
  assert.equal(view().entry.host, undefined, JSON.stringify(view().condition));
  assert.match(view().entry.placementReason ?? '', /\[local\]/);
  // Pushed (origin/<base> fetched into the Mac clone): the host can fetch it and the policy prefers it again.
  fs.mkdirSync(path.join(git, 'refs/remotes/origin/claude'), { recursive: true });
  fs.writeFileSync(path.join(git, 'refs/remotes/origin/claude/ESCORT-INT-14'), `${SHA}\n`);
  assert.equal(view().entry.host, 'pc');
  fs.rmSync(path.join(git, 'refs/remotes'), { recursive: true });
  // The same from packed-refs; and a host with mac_ssh fetches the Mac-only base itself (NODES0262-BASE).
  fs.writeFileSync(path.join(git, 'packed-refs'), `# pack-refs with: peeled\n${SHA} refs/remotes/origin/claude/ESCORT-INT-14\n`);
  assert.equal(view().entry.host, 'pc');
  fs.rmSync(path.join(git, 'packed-refs'));
  w.config.hosts.pc!.macSsh = 'owner@fake-mac';
  assert.equal(view().entry.host, 'pc');
  delete w.config.hosts.pc!.macSsh;
  // An explicit host keeps its order; its preview says the start will fail and how to fix it.
  const pinned = await planQueueAdd(w.ctx, splitSpecs(text('host: pc\n').replace('ESCORT-FIX-5', 'ESCORT-FIX-6')));
  assert.match(pinned.summary.join('\n'), /WARNING: \[pc\] baza claude\/ESCORT-INT-14 .*the start on pc will fail\. Fix: git -C .*push origin claude\/ESCORT-INT-14/);
});

it('LOGIN0329: an unknown CLI login never holds a start; only a confirmed logged-out CLI does, and the reason says which', async () => {
  const w = world('glm');
  const now = w.runner.now();
  w.config.placement.prefer = ['pc', 'local'];
  w.config.hosts.pc!.loadThreshold = 20;
  const glm = (loggedIn: 'in' | 'out' | 'unknown', present = true) => ({ id: 'glm' as const, command: 'claude-glm', present, loggedIn });
  const sample = (cli: ReturnType<typeof glm>) => ({ name: 'pc', state: 'reachable' as const, probedAt: new Date(now).toISOString(), load: 0, cpus: 8, clis: [cli], tmux: { present: true },
    disk: { workDir: w.work, freeKb: 80 * 1024 ** 2, totalKb: 256 * 1024 ** 2 }, repos: [{ name: 'app', path: w.clone, present: true }] });
  const raws = splitSpecs('---\ntask: GLM-1\nhost: auto\nagent: glm\nmodel: glm-5.3\neffort: high\nrepos: [{path: app, base: origin/main, branch: glm-one}]\n---\nWork.');
  const entries = await commitQueueAdd(w.ctx, (await planQueueAdd(w.ctx, raws)).items);
  const view = () => describeQueue(w.config, entries, [], [], now)[0]!;
  // Only pc can run it (the local host has no sample here, so it is never fresh).
  await writeHostsCache(w.runner, [sample(glm('unknown'))]);
  assert.equal(view().entry.host, 'pc', JSON.stringify(view().condition));
  assert.match(view().entry.placementReason ?? '', /logowanie claude-glm nieznane \(brak sprawdzenia dla glm; start nie jest blokowany\)/);
  await writeHostsCache(w.runner, [sample(glm('out'))]);
  assert.match(view().condition.text, /\[pc\] glm: CLI claude-glm wylogowany/);
  assert.doesNotMatch(view().condition.text, /wymagany CLI i logowanie/);
  await writeHostsCache(w.runner, [sample(glm('in', false))]);
  assert.match(view().condition.text, /\[pc\] glm: brak CLI claude-glm/);
});

const isVersionCheck = (c: string[]) => (c[0] === 'claude' && c[1] === '--version') || (c[0] === 'tmux' && c[1] === '-V');

it('REMOTEIO0337: the remote tmux and CLI checks are asked once per host and reused by later starts until the TTL', async () => {
  const w = world();
  w.config.hosts.pc!.limits!.claude = 3;
  await startAtTrust(w);
  assert.equal(w.commands.filter(isVersionCheck).length, 2, 'the first start on pc asked tmux -V and claude --version');
  await assert.rejects(newTasks(w.ctx, [w.spec('R-2')], { waitTrust: false }), /waits for folder trust/);
  assert.equal(w.commands.filter(isVersionCheck).length, 2, 'the next start on pc asked nothing again over ssh');
  assert.equal(readTaskRecord(w.config, 'r-2')!.agentCliVersion, 'fake-agent 1.0', 'the cached answer is recorded');
  await w.runner.sleep(6 * 60 * 60_000 + 1);
  await assert.rejects(newTasks(w.ctx, [w.spec('R-3')], { waitTrust: false }), /waits for folder trust/);
  assert.equal(w.commands.filter(isVersionCheck).length, 4, 'after the TTL the host is asked again');
});

it('REMOTEIO0337: a remote version check has tool_check_timeout_s and follows the start signal; a cancelled check marks no host down', async () => {
  const w = world('claude', 'tool_check_timeout_s: 7\n');
  const controller = new AbortController();
  const seen: { timeoutMs: number | undefined; signal: boolean }[] = [];
  const base = w.runner.exec.bind(w.runner);
  w.runner.exec = async (cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> => {
    if (cmd !== 'ssh' || !words(args.at(-1)!).includes('--version')) return base(cmd, args, opts);
    seen.push({ timeoutMs: opts.timeoutMs, signal: Boolean(opts.signal) });
    // Without the start's signal the hanging check could only end at its own budget (prod: "ETIMEDOUT after 20000ms").
    if (!opts.signal) return { code: 1, stdout: '', stderr: `ETIMEDOUT after ${opts.timeoutMs}ms` };
    controller.abort();
    await new Promise(resolve => opts.signal!.aborted ? resolve(undefined) : opts.signal!.addEventListener('abort', resolve, { once: true }));
    return { code: 1, stdout: '', stderr: 'interrupted' };
  };
  await assert.rejects(newTasks(w.ctx, [w.spec()], { waitTrust: false, signal: controller.signal }), /CLI version check failed|interrupted/);
  assert.deepEqual(seen, [{ timeoutMs: 7000, signal: true }]);
  assert.equal(w.tmux.windows.length, 0, 'no window was opened on the host');
  assert.ok(!readJournal(w.config, 50).some(e => /unreachable|nieosiągalny/.test(e.text)), 'the cancelled check is no verdict on the host');
});
