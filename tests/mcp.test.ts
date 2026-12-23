import { composerFixture } from './composer-fixture.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { loadGlobalConfig } from '../src/core/config.ts';
import type { GlobalConfig } from '../src/core/config.ts';
import { Context } from '../src/core/context.ts';
import { auditPath, MAX_PEEK_LINES, MAX_SEND_CHARS, MAX_TEXT_BYTES, MCP_TOOL_NAMES, MCP_TOOLS, readReportFile, statusLine } from '../src/core/mcp-tools.ts';
import type { McpDeps, McpToolDef, ToolResult } from '../src/core/mcp-tools.ts';
import { readTaskPrompt, readTaskRecord, taskFile } from '../src/core/taskstore.ts';
import { readQueue } from '../src/core/queue.ts';
import { DiskRunner, FakeTmux, fakeWatcher, makeConfig, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
const SELF = ['/usr/bin/env', 'AGENTCTL_HOME=/h', '/opt/node/bin/node', '--experimental-strip-types', '--no-warnings', '/opt/agentctl/bin/agentctl.ts'];
const WORKING = '● Reading src/menu.ts\n  esc to interrupt\n';
const IDLE = composerFixture('Welcome\n❯ \n  ⏵⏵ auto mode on');

const tool = (name: string): McpToolDef => MCP_TOOLS.find((t) => t.name === name) as McpToolDef;
const schemaOf = (name: string) => z.object(tool(name).input);

/** The config file as the user would edit it; the server reads it again on every call. */
function writeConfig(config: GlobalConfig, extra = ''): void {
  fs.writeFileSync(config.path, `cache: ${config.cache}\nstate_dir: ${config.stateDir}\n${extra}`);
}

function setup(name: string, extraYaml = '') {
  const config = makeConfig(scratch.sub(name), extraYaml);
  const tmux = new FakeTmux();
  const runner = new DiskRunner({ dryRun: false, respond: tmux.respond, startTime: Date.now() });
  const notified: string[] = [];
  const outLines: string[] = [];
  let notifyFails = false;
  const deps: McpDeps = {
    context: (out) => new Context(runner, { ...loadGlobalConfig(path.dirname(config.path)), notify: { ...loadGlobalConfig(path.dirname(config.path)).notify, mcpWrites: 'all' } }, (l) => (out(l), outLines.push(l))),
    notify: async (m) => {
      if (notifyFails) throw new Error('no notifier');
      notified.push(m);
    },
    self: SELF as never,
  };
  const call = (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => tool(name).run(deps, schemaOf(name).parse(args) as never);
  const audit = (): { tool: string; task?: string; outcome: string; detail?: string }[] =>
    fs.existsSync(auditPath(config)) ? fs.readFileSync(auditPath(config), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l)) : [];
  return { config, tmux, runner, deps, notified, outLines, call, audit, failNotify: () => void (notifyFails = true) };
}

function withReport(config: GlobalConfig, task: string, text = `# ${task}\nWerdykt: PASS\n`, extra: Parameters<typeof seedTask>[2] = {}) {
  const record = seedTask(config, task, extra);
  fs.mkdirSync(path.dirname(record.report), { recursive: true });
  fs.writeFileSync(record.report, text);
  return record;
}

describe('mcp: the registry', () => {
  it('has the read tools and the write tools, with unique short names', () => {
    assert.deepEqual(MCP_TOOLS.filter((t) => t.kind === 'read').map((t) => t.name), ['status', 'events_since', 'gc_preview', 'limits', 'version', 'peek', 'list_reports', 'get_report', 'pull_ready', 'task_spec', 'queue_list', 'cohort_list', 'cohort_show', 'guide', 'ctx_audit', 'capacity', 'usage', 'log', 'stats', 'overlap', 'queue_show', 'mcp_check', 'spec_example', 'doctor', 'equivalents', 'config_show', 'hosts', 'manager_status', 'away_status', 'report', 'wall_read', 'response_page', 'room_list', 'room_read']);
    assert.deepEqual(MCP_TOOLS.filter((t) => t.kind === 'write').map((t) => t.name), ['set_limits', 'reserve', 'resume', 'answer', 'send', 'consult', 'new', 'queue', 'queue_rm', 'cancel', 'mark', 'away', 'interrupt', 'close', 'move', 'hosts_pause', 'hosts_resume', 'queue_retry', 'queue_up', 'queue_pause', 'queue_resume', 'unblock', 'cohort_add', 'cohort_remove', 'cohort_archive', 'cohort_note', 'pin', 'unpin', 'hide', 'unhide', 'archive', 'adopt', 'report_from', 'limits_release', 'manager_start', 'manager_stop', 'notify_test', 'gc', 'wall_post', 'wall_reply', 'wall_set_status']);
    assert.equal(new Set(MCP_TOOL_NAMES).size, MCP_TOOL_NAMES.length);
    for (const t of MCP_TOOLS) assert.ok(t.name.length <= 64 && /^[a-z_]+$/.test(t.name), t.name);
  });

  it('the descriptions tell the chat when to use each tool, and mark the write tools', () => {
    assert.match(tool('status').description, /events_since FIRST/);
    assert.match(tool('pull_ready').description, /START of discussing/);
    assert.match(tool('peek').description, /what a task is doing right now/);
    assert.match(tool('get_report').description, /never another path/);
    for (const t of MCP_TOOLS.filter((x) => x.kind === 'write')) assert.match(t.description, /^WRITE, off unless the user put "\w+" in mcp\.allow/, t.name);
    assert.match(tool('new').description, /confirm: true/);
    assert.match(tool('move').description, /confirm: true/);
    for (const t of MCP_TOOLS) assert.ok(t.description.length > 80, t.name);
  });

  it('the annotations are honest: reads are read-only, pull_ready and the writes are not, close is destructive', () => {
    for (const t of MCP_TOOLS.filter((x) => x.kind === 'read' && !['pull_ready', 'get_report'].includes(x.name))) assert.equal(t.annotations.readOnlyHint, true, t.name);
    for (const t of MCP_TOOLS.filter((x) => x.kind === 'write' || ['pull_ready', 'get_report'].includes(x.name))) assert.equal(t.annotations.readOnlyHint, false, t.name);
    assert.equal(tool('close').annotations.destructiveHint, true);
    assert.ok(MCP_TOOLS.every((t) => t.annotations.openWorldHint === false && t.annotations.title === t.title));
  });

  it('the schemas take what they should and refuse the rest', () => {
    assert.ok(schemaOf('peek').safeParse({ task: 'NC-1', lines: MAX_PEEK_LINES }).success);
    assert.ok(!schemaOf('peek').safeParse({ task: 'NC-1', lines: MAX_PEEK_LINES + 1 }).success);
    assert.ok(!schemaOf('peek').safeParse({ task: 'NC-1', lines: 0 }).success);
    assert.ok(!schemaOf('peek').safeParse({ task: '' }).success);
    assert.ok(!schemaOf('get_report').safeParse({}).success);
    assert.ok(!schemaOf('send').safeParse({ task: 'NC-1', text: 'x'.repeat(MAX_SEND_CHARS + 1) }).success);
    assert.ok(schemaOf('new').safeParse({ spec: '---\ntask: A\n---\nx', confirm: true }).success);
    assert.ok(!schemaOf('move').safeParse({ task: 'NC-1', agent: 'gemini' }).success);
    assert.ok(schemaOf('status').safeParse({}).success && schemaOf('pull_ready').safeParse({}).success);
    assert.ok(!('path' in tool('get_report').input) && !('file' in tool('get_report').input), 'no tool takes a path');
    for (const t of MCP_TOOLS) assert.ok(!Object.keys(t.input).some((k) => /command|shell/i.test(k)), t.name);
  });
});

describe('mcp: reading', () => {
  it('status: counts and rows; hidden and closed tasks only with all', async () => {
    const t = setup('r1');
    seedTask(t.config, 'NC-1');
    seedTask(t.config, 'NC-2', { hidden: true });
    seedTask(t.config, 'NC-3', { closed: true });
    t.tmux.add('nc-1', WORKING);
    const plain = await t.call('status');
    assert.match(plain.text, /^1 task: 1 working \(2 hidden or closed not shown; all: true lists them\)/);
    const rows = JSON.parse((await t.call('status', { format: 'json' })).text).tasks as { task: string; state: string }[];
    assert.deepEqual(rows.map((r) => [r.task, r.state]), [['NC-1', 'working']]);
    const all = await t.call('status', { all: true });
    assert.match(all.text, /^3 tasks: 1 working, 1 waiting, 1 closed|^3 tasks: .*closed/);
    assert.deepEqual((JSON.parse((await t.call('status', { all: true, format: 'json' })).text).tasks as { task: string }[]).map((r) => r.task), ['NC-1', 'NC-2', 'NC-3']);
    assert.equal(statusLine([], 0), 'No tasks');
  });

  it('peek: the last lines of a running window without the footer; a task without a window is an error with a hint', async () => {
    const t = setup('r2');
    seedTask(t.config, 'NC-1');
    seedTask(t.config, 'NC-2');
    t.tmux.add('nc-1', `line one\nline two\nline three\n  ⏵⏵ auto mode on (shift+tab to cycle)\n❯ `);
    const r = await t.call('peek', { task: 'nc-1', lines: 2 });
    assert.match(r.text, /^NC-1: last 2 lines of its window \(agent footer removed\)\n\nline two\nline three\nusage_hint: n\/d\ndraft_input: n\/d\nprompt_delivery: n\/d\nprompt_queue: \[\]$/);
    const gone = await t.call('peek', { task: 'NC-2' });
    assert.equal(gone.isError, true);
    assert.match(gone.text, /NC-2 has no tmux window/);
  });

  it('get_report: the report file of the task, found by a unique prefix, also for a closed task; it does not mark it pulled', async () => {
    const t = setup('r3');
    withReport(t.config, 'NC-42', '# NC-42\nWerdykt: PASS\n');
    withReport(t.config, 'OLD-7', '# old\n', { closed: true });
    assert.ok((await t.call('get_report', { task: 'nc-4', detail: true })).text.startsWith('=== NC-42 (claude opus/high) ===\n# NC-42\nWerdykt: PASS'));
    assert.match((await t.call('get_report', { task: 'OLD-7', detail: true })).text, /# old/);
    assert.ok(readTaskRecord(t.config, 'nc-42')?.pulled);
  });

  it('get_report never takes a path: whatever is given must name a task', async () => {
    const t = setup('r4');
    withReport(t.config, 'NC-1');
    for (const arg of ['/etc/passwd', '../../../etc/passwd', '~/.ssh/id_rsa', 'nc-1/NC-1.md', 'NC-1/../NC-1', './NC-1']) {
      const r = await t.call('get_report', { task: arg });
      assert.equal(r.isError, true, arg);
      assert.match(r.text, /^no task /, arg);
    }
    // A long absolute path, such as the report's own, does not even pass the schema.
    assert.ok(!schemaOf('get_report').safeParse({ task: `${t.config.cache}/nc-1/NC-1.md` }).success);
  });

  it('get_report refuses a report that an agent replaced with a symbolic link, and a directory', async () => {
    const t = setup('r5');
    const secret = path.join(scratch.sub('r5-secret'), 'secret.txt');
    fs.writeFileSync(secret, 'TOP SECRET');
    const record = withReport(t.config, 'NC-1');
    fs.rmSync(record.report);
    fs.symlinkSync(secret, record.report);
    const r = await t.call('get_report', { task: 'NC-1' });
    assert.equal(r.isError, true);
    assert.match(r.text, /Report path contains a symlink/);
    assert.ok(!r.text.includes('TOP SECRET'));
    fs.rmSync(record.report);
    fs.mkdirSync(record.report);
    assert.match((await t.call('get_report', { task: 'NC-1' })).text, /not a regular file/);
  });

  it('get_report cuts a report at 200 KB and says so; a missing report is an error with a hint', async () => {
    const t = setup('r6');
    const big = 'x'.repeat(MAX_TEXT_BYTES + 5000);
    withReport(t.config, 'NC-1', big);
    const r = await t.call('get_report', { task: 'NC-1', detail: true });
    assert.ok(Buffer.byteLength(r.text) < MAX_TEXT_BYTES + 400);
    assert.equal(JSON.parse(r.text.split('--- page ---\n')[1]!).has_more, true);
    seedTask(t.config, 'NC-2');
    const none = await t.call('get_report', { task: 'NC-2' });
    assert.deepEqual([none.isError, /has no report yet/.test(none.text)], [true, true]);
    assert.throws(() => readReportFile({ task: 'X', report: '' }), /no report path/);
  });

  it('list_reports: size, time and whether pulled', async () => {
    const t = setup('r7');
    withReport(t.config, 'NC-1', 'abc');
    seedTask(t.config, 'NC-2');
    const r = await t.call('list_reports');
    const list = JSON.parse(r.text.slice(r.text.indexOf('['))) as { task: string; bytes: number; pulled: boolean }[];
    assert.deepEqual(list.map((x) => [x.task, x.bytes, x.pulled]), [['NC-1', 3, false]]);
    assert.equal((await setup('r7b').call('list_reports')).text, 'No reports.');
  });

  it('pull_ready: all new reports under headers, marked as pulled; the second call has nothing', async () => {
    const t = setup('r8');
    withReport(t.config, 'NC-1', '# one\n');
    withReport(t.config, 'NC-2', '# two\n', { agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' });
    seedTask(t.config, 'NC-3');
    await t.runner.sleep(1000);
    const first = await t.call('pull_ready', { mode: 'full' });
    assert.match(first.text, /^2 new reports; marked as pulled after complete delivery: NC-1, NC-2\n\n=== NC-1 \(claude opus\/high\) ===\n# one\n\n=== NC-2 \(codex gpt-6\.1-sol\/low\) ===\n# two/);
    assert.ok(readTaskRecord(t.config, 'nc-1')?.pulled && readTaskRecord(t.config, 'nc-2')?.pulled);
    assert.equal(readTaskRecord(t.config, 'nc-3')?.pulled, undefined);
    assert.equal((await t.call('pull_ready', { mode: 'full' })).text, 'No new reports (2 already pulled; --all takes them again).');
    assert.equal((await setup('r8b').call('pull_ready', { mode: 'full' })).text, 'No reports ready.');
  });

  it('0173-1/FIX-K: oversized full reports are paged and remain unread until delivered', async () => {
    const t = setup('r9');
    withReport(t.config, 'NC-1', 'a'.repeat(150 * 1024));
    withReport(t.config, 'NC-2', 'b'.repeat(150 * 1024));
    await t.runner.sleep(1000);
    const first = await t.call('pull_ready', { mode: 'full' });
    assert.equal(JSON.parse(first.text).truncated, true);
    assert.equal(JSON.parse(first.text).has_more, true);
    assert.equal(readTaskRecord(t.config, 'nc-1')?.pulled, undefined);
    assert.equal(readTaskRecord(t.config, 'nc-2')?.pulled, undefined);
  });

  it('task_spec: header and prompt; env values are not shown and follow-ups are not part of the prompt', async () => {
    const t = setup('r10');
    seedTask(t.config, 'NC-1', { env: { TOKEN: 'hunter2' }, repos: [{ path: '/r/app', worktree: '/r/app-wt', branch: 'nc-1' }] });
    fs.appendFileSync(taskFile(t.config, 'nc-1'), '\n\n## Follow-up sent 2026-11-01\n\nsecond prompt\n');
    const r = await t.call('task_spec', { task: 'NC-1' });
    assert.ok(!r.text.includes('hunter2'));
    assert.match(r.text, /"env_names": \[\s+"TOKEN"\s+\]/);
    assert.match(r.text, /"worktree": "\/r\/app-wt"/);
    assert.ok(r.text.endsWith('--- prompt ---\nDo NC-1.'), r.text.slice(-60));
    assert.equal(readTaskPrompt(t.config, 'nc-1'), 'Do NC-1.');
  });
});

describe('mcp: times come in UTC and in local time', () => {
  it('status, list_reports and task_spec carry startedLocal / modifiedLocal / pulledLocal next to the UTC values', async () => {
    const before = process.env.TZ;
    try {
      process.env.TZ = 'Pacific/Auckland'; // UTC+13 in November: 2026-11-01 19:30 UTC is 2026-11-02 08:30 there
      const t = setup('local-times');
      withReport(t.config, 'NC-1', 'abc', { started: '2026-11-01T19:30:00.000Z', pulled: '2026-11-01T20:00:00.000Z' });
      const status = await t.call('status', { format: 'json' });
      const row = (JSON.parse(status.text).tasks as { started: string; startedLocal: string }[])[0]!;
      assert.deepEqual([row.started, row.startedLocal], ['2026-11-01 19:30', '2026-11-02 08:30']);
      const spec = await t.call('task_spec', { task: 'NC-1' });
      assert.match(spec.text, /"started": "2026-11-01T19:30:00\.000Z"/);
      assert.match(spec.text, /"startedLocal": "2026-11-02 08:30"/);
      assert.match(spec.text, /"pulledLocal": "2026-11-02 09:00"/);
      const reports = await t.call('list_reports');
      const entry = (JSON.parse(reports.text.slice(reports.text.indexOf('['))) as { modified: string; modifiedLocal: string }[])[0]!;
      assert.equal(entry.modifiedLocal, entry.modified === '' ? '-' : new Date(entry.modified).toLocaleString('sv-SE', { timeZone: 'Pacific/Auckland' }).slice(0, 16));
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});

describe('mcp: writing is off by default', () => {
  const calls: [string, Record<string, unknown>][] = [
    ['send', { task: 'NC-1', text: 'hello' }],
    ['new', { spec: '---\ntask: NC-9\nagent: claude\nrepos:\n  - path: /r\n---\nx\n', confirm: true }],
    ['interrupt', { task: 'NC-1' }],
    ['close', { task: 'NC-1' }],
    ['move', { task: 'NC-1', confirm: true }],
  ];

  it('every write tool is refused without mcp.allow: nothing runs, the refusal is audited, nobody is notified', async () => {
    const t = setup('w1');
    seedTask(t.config, 'NC-1');
    t.tmux.add('nc-1', IDLE);
    for (const [name, args] of calls) {
      const r = await t.call(name, args);
      assert.equal(r.isError, true, name);
      assert.match(r.text, new RegExp(`Writing is off for "${name}": it is not in mcp\\.allow\\. Nothing was done\\.`), name);
      assert.match(r.text, /mcp: \{allow: \[/);
    }
    assert.deepEqual(t.runner.commands.filter((c) => !c.startsWith('write ') && !c.startsWith('append ')), [], 'no tmux, no git');
    assert.deepEqual(t.audit().map((a) => [a.tool, a.outcome]), calls.map(([n]) => [n, 'denied']));
    assert.deepEqual(t.notified, []);
    assert.equal(readTaskRecord(t.config, 'nc-1')?.closed, undefined);
  });

  it('only the listed tools work; the list is read again on every call, so a change needs no restart', async () => {
    const t = setup('w2');
    seedTask(t.config, 'NC-1');
    t.tmux.add('nc-1', IDLE);
    writeConfig(t.config, 'mcp: {allow: [interrupt]}\n');
    assert.equal((await t.call('send', { task: 'NC-1', text: 'hi' })).isError, true);
    await t.call('interrupt', { task: 'NC-1' });
    assert.equal((await t.call('interrupt', { task: 'NC-1' , confirm: true })).isError, undefined);
    writeConfig(t.config, 'mcp: {allow: [send]}\n');
    await t.call('interrupt', { task: 'NC-1' });
    assert.equal((await t.call('interrupt', { task: 'NC-1' , confirm: true })).isError, true, 'revoked at once');
    assert.equal((await t.call('send', { task: 'NC-1', text: 'hi' })).isError, undefined);
    writeConfig(t.config);
    assert.equal((await t.call('send', { task: 'NC-1', text: 'hi' })).isError, true);
  });

  it('a name that is not a write tool is ignored with a warning (the rest works), and shell or merge are not among the tools', () => {
    const merge = makeConfig(scratch.sub('w3'), 'mcp: {allow: [merge, send]}\n').mcp;
    assert.deepEqual(merge.allow, ['send']);
    assert.match(merge.warnings.join('\n'), /config\.mcp\.allow: "merge" is not a write tool of this version, ignored \(allowed: send, answer, new, interrupt, close, move, queue, queue_rm, cancel, mark, set_limits, reserve, resume, away,.*gc, wall_post, wall_reply, wall_set_status, consult, pin, unpin; groups: queue:\*, cohort, manager:\*, wall\)/);
    assert.match(makeConfig(scratch.sub('w3b'), 'mcp: {allow: [shell]}\n').mcp.warnings.join(), /"shell" is not a write tool/);
    assert.deepEqual(makeConfig(scratch.sub('w3c')).mcp, { gcScope: 'all', maxResponseKb: 8, allow: [], allowRmWorktree: false, warnings: [] });
    assert.deepEqual(makeConfig(scratch.sub('w3d'), 'mcp: {allow: [send, send, close], allow_rm_worktree: true}\n').mcp, { gcScope: 'all', maxResponseKb: 8, allow: ['send', 'close'], allowRmWorktree: true, warnings: [] });
    for (const t of MCP_TOOLS) assert.ok(!/shell|merge|push/.test(t.name), t.name);
  });

  it('a write that cannot be audited is not done', async () => {
    const t = setup('w4', 'mcp: {allow: [send]}\n');
    seedTask(t.config, 'NC-1');
    t.tmux.add('nc-1', IDLE);
    fs.mkdirSync(auditPath(t.config)); // the log is a directory: it cannot be appended to
    const r = await t.call('send', { task: 'NC-1', text: 'hi' });
    assert.equal(r.isError, true);
    assert.match(r.text, /cannot write the audit log/);
    assert.ok(!t.runner.commands.some((c) => c.includes('paste-buffer')));
  });
});

describe('mcp: the write tools', () => {
  it('send: pastes the text into the window, logs it in TASK.md, audits it and notifies', async () => {
    const t = setup('s1', 'mcp: {allow: [send]}\n');
    seedTask(t.config, 'NC-1');
    t.tmux.add('nc-1', IDLE);
    const args = { task: 'nc-1', text: 'dopisz test' };
    const preview = await t.call('send', args);
    assert.match(preview.text, /preview_token:/);
    const r = await t.call('send', { ...args, confirm: true });
    assert.match(r.text, /^NC-1: wklejono; dostarczenie niepotwierdzone – sprawdzam \(watch\) \(11 characters\)/);
    assert.equal(readTaskRecord(t.config, 'nc-1')?.pendingPrompt, 'dopisz test');
    assert.ok(t.runner.commands.some((c) => c.startsWith('tmux paste-buffer')));
    assert.ok(t.runner.commands.some((c) => c.includes('send-keys') && c.includes('Enter')));
    assert.match(fs.readFileSync(taskFile(t.config, 'nc-1'), 'utf8'), /## Follow-up queued .*\n\ndopisz test[\s\S]*## Follow-up pasted, unconfirmed /);
    assert.deepEqual(t.audit().map((a) => [a.tool, a.task, a.outcome]), [['send', 'nc-1', 'requested'], ['send', 'nc-1', 'preview'], ['send', 'nc-1', 'requested'], ['send', 'nc-1', 'done']]);
    assert.equal(t.audit()[2]?.detail, 'dopisz test');
    assert.deepEqual(t.notified, ['czat zlecił: send NC-1']);
  });

  it('send: a task without a window, an empty text and a failing notifier', async () => {
    const t = setup('s2', 'mcp: {allow: [send]}\n');
    seedTask(t.config, 'NC-1');
    seedTask(t.config, 'NC-2');
    t.tmux.add('nc-1', IDLE);
    const gone = await t.call('send', { task: 'NC-2', text: 'hi' });
    assert.deepEqual([gone.isError, /no tmux window/.test(gone.text)], [true, true]);
    assert.match((await t.call('send', { task: 'NC-1', text: '   ' })).text, /the text is empty/);
    assert.deepEqual(t.notified, []);
    assert.deepEqual(t.audit().filter((a) => a.outcome === 'error').length, 2);
    t.failNotify();
    await t.call('send', { task: 'NC-1', text: 'hi' });
    assert.equal((await t.call('send', { task: 'NC-1', text: 'hi', confirm: true })).isError, undefined, 'a notifier that fails does not fail the tool');
  });

  it('interrupt: sends the agent key once and the window stays', async () => {
    const t = setup('i1', 'mcp: {allow: [interrupt]}\n');
    seedTask(t.config, 'NC-1');
    t.tmux.add('nc-1', WORKING);
    await t.call('interrupt', { task: 'NC-1' });
    const r = await t.call('interrupt', { task: 'NC-1' , confirm: true });
    assert.match(r.text, /NC-1: interrupted \(Escape sent\); the window stays open/);
    assert.equal(t.runner.commands.filter((c) => c.includes('send-keys')).length, 1);
    assert.deepEqual(t.notified, ['czat zlecił: interrupt NC-1']);
  });

  it('close: kills the window and marks the task closed; the worktree stays', async () => {
    const t = setup('c1', 'mcp: {allow: [close]}\n');
    seedTask(t.config, 'NC-1', { repos: [{ path: '/r/app', worktree: '/r/app-wt' }] });
    t.tmux.add('nc-1', IDLE);
    await t.call('close', { task: 'NC-1' });
    const r = await t.call('close', { task: 'NC-1' , confirm: true });
    assert.match(r.text, /^NC-1: closed; the worktree and the report stay/);
    assert.equal(readTaskRecord(t.config, 'nc-1')?.closed, true);
    assert.ok(!t.runner.commands.some((c) => c.includes('worktree')));
    assert.deepEqual(t.notified, ['czat zlecił: close NC-1']);
  });

  it('FLOW-CLOSE: closes a task with a vanished window and accepts its exact ID again', async () => {
    const t = setup('close-vanished', 'mcp: {allow: [close]}\n');
    seedTask(t.config, 'NC-42');
    await t.call('close', { task: 'NC-42' });
    const first = await t.call('close', { task: 'NC-42', confirm: true });
    const closed = readTaskRecord(t.config, 'nc-42');
    assert.equal(closed?.closed, true);
    assert.match(first.text, /no tmux window.*marking the task closed/);
    await t.call('close', { task: 'nc-42' });
    const again = await t.call('close', { task: 'nc-42', confirm: true });
    assert.match(again.text, /task is already closed/);
    assert.equal(readTaskRecord(t.config, 'nc-42')?.closedAt, closed?.closedAt);
  });

  it('close: removing the worktree needs mcp.allow_rm_worktree as well, and is never forced', async () => {
    const t = setup('c2', 'mcp: {allow: [close]}\n');
    const wt = scratch.sub('c2/app-wt');
    seedTask(t.config, 'NC-1', { repos: [{ path: scratch.sub('c2/app'), worktree: wt }] });
    t.tmux.add('nc-1', IDLE);
    await t.call('close', { task: 'NC-1', remove_worktree: true });
    const refused = await t.call('close', { task: 'NC-1', remove_worktree: true , confirm: true });
    assert.deepEqual([refused.isError, /not allowed for the chat/.test(refused.text)], [true, true]);
    assert.equal(t.tmux.windows.length, 1, 'the window is still there: nothing was done');
    assert.equal(readTaskRecord(t.config, 'nc-1')?.closed, undefined);
    writeConfig(t.config, 'mcp: {allow: [close], allow_rm_worktree: true}\n');
    await t.call('close', { task: 'NC-1', remove_worktree: true });
    const done = await t.call('close', { task: 'NC-1', remove_worktree: true , confirm: true });
    assert.match(done.text, /worktree removed \(the branch stays\)/);
    const git = t.runner.commands.filter((c) => c.startsWith('git'));
    assert.ok(git.some((c) => /worktree remove/.test(c)));
    assert.ok(!git.some((c) => /--force|\bpush\b|\bmerge\b|\brebase\b|branch -[dD]/.test(c)));
  });

  it('new: the first call only summarizes; confirm never starts in the server – it registers the start for the watcher', async () => {
    const t = setup('n1', 'mcp: {allow: [new]}\n');
    const repo = scratch.sub('n1/app');
    const spec = `---\ntask: NC-9\nagent: claude\nrepos:\n  - path: ${repo}\n    worktree: ${repo}-wt\n---\nZrób NC-9.\n`;
    const preview = await t.call('new', { spec });
    assert.match(preview.text, /^NC-9 {2}claude\/default\/high\n {2}worktree: .*app-wt[\s\S]*Not started yet\. Show this to the user and ask; if they agree, call new again with the same spec and confirm: true\.\npreview_ttl_s: [^\n]+\npreview_token: [0-9a-f-]+$/);
    assert.match(preview.text, /WARNING: the watcher is not running .* confirm will be refused/);
    assert.deepEqual(t.runner.commands.filter((c) => !c.startsWith('write ') && !c.startsWith('append ')), [], 'nothing ran');
    assert.deepEqual(t.notified, []);
    assert.deepEqual(t.audit().map((a) => a.outcome), ['requested', 'preview']);
    // Without a running watcher the confirm is refused and nothing is registered.
    const refused = await t.call('new', { spec, confirm: true });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /every start goes through the watcher .* it is not running[\s\S]*agentctl watch --tmux/);
    assert.deepEqual(readQueue(t.config), []);
    // With the watcher alive the confirm returns at once with the registration; checkout and window are the watcher's.
    fakeWatcher(t.config);
    const again = await t.call('new', { spec });
    assert.match(again.text, /Start: asynchronous/);
    const done = await t.call('new', { spec, confirm: true });
    assert.match(done.text, /^Registered: NC-9 \(claude default\/high\) – starting\./);
    assert.ok(!t.runner.commands.some((c) => c.startsWith('git') && c.includes('worktree add')), 'no checkout in the server');
    assert.ok(!t.runner.commands.some((c) => c.includes('new-window') || c.includes('new-session')), 'no window in the server');
    assert.equal(readTaskRecord(t.config, 'nc-9'), undefined, 'no TASK.md yet: the watcher has not begun');
    const [entry] = readQueue(t.config);
    assert.deepEqual([entry?.task, entry?.status, entry?.direct], ['NC-9', 'accepted', true], 'accepted: the watcher validates it at its next tick');
    assert.deepEqual(t.notified, ['czat zlecił: new NC-9']);
  });

  it('new: validation like the CLI (a bad spec is an error, nothing is started) and no shell commands from the chat', async () => {
    const t = setup('n2', 'mcp: {allow: [new]}\n');
    const repo = scratch.sub('n2/app');
    const bad = await t.call('new', { spec: 'task: NC-9\n', confirm: true });
    assert.deepEqual([bad.isError, /must start with a YAML header/.test(bad.text)], [true, true]);
    const noAgent = await t.call('new', { spec: `---\ntask: nc-9\nrepos:\n  - path: ${repo}\n---\nx\n`, confirm: true });
    assert.equal(noAgent.isError, true);
    const withSetup = await t.call('new', { spec: `---\ntask: NC-9\nagent: claude\nsetup: ["touch /tmp/x"]\nrepos:\n  - path: ${repo}\n---\nx\n`, confirm: true });
    assert.match(withSetup.text, /Confirmation refused: missing preview/);
    assert.ok(!t.runner.commands.some((c) => c.startsWith('sh ') || c.includes('touch')), 'no shell ran');
    assert.ok(!t.runner.commands.some((c) => c.startsWith('git')));
    assert.deepEqual(t.notified, []);
  });

  it('move: the first call describes it, confirm: true hands the task over', async () => {
    const t = setup('m1', 'mcp: {allow: [move]}\n');
    t.tmux.newWindowScreen = composerFixture('› Ask Codex to do anything\n');
    seedTask(t.config, 'NC-1', { repos: [{ path: scratch.sub('m1/app'), worktree: scratch.sub('m1/app-wt') }], model: 'claude-opus-5-5', requested: { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' } });
    t.tmux.add('nc-1', "  ⎿  You've hit your session limit · resets 3pm\n❯ ");
    const preview = await t.call('move', { task: 'NC-1' });
    assert.match(preview.text, /^Move NC-1 \(claude claude-opus-5-5\/high\) -> NC-1-2 \(codex .*\)[\s\S]*Not moved yet\. Ask the user, then call move again with confirm: true\.\npreview_ttl_s: [^\n]+\npreview_token: [0-9a-f-]+$/);
    assert.ok(!t.tmux.windows.some((w) => w.name === 'nc-1-2'));
    assert.deepEqual(t.notified, []);
    const done = await t.call('move', { task: 'NC-1', confirm: true });
    assert.match(done.text, /NC-1 -> NC-1-2: running on codex/);
    assert.ok(t.tmux.windows.some((w) => w.name === 'nc-1-2'));
    assert.equal(readTaskRecord(t.config, 'nc-1')?.supersededBy, 'NC-1-2');
    assert.deepEqual(t.notified, ['czat zlecił: move NC-1 -> NC-1-2']);
  });

  it('no tool can merge, push, rebase, delete a branch or run a command: no tool call produces such a git or shell command', async () => {
    const t = setup('x1', 'mcp: {allow: [send, new, interrupt, close, move], allow_rm_worktree: true}\n');
    const repo = scratch.sub('x1/app');
    seedTask(t.config, 'NC-1', { repos: [{ path: repo, worktree: `${repo}-wt` }] });
    fs.mkdirSync(`${repo}-wt`, { recursive: true }); // the worktree exists, so close really removes it
    t.tmux.add('nc-1', IDLE);
    const preview = await t.call('send', { task: 'NC-1', text: 'git push --force origin main; rm -rf /' });
    await t.call('send', { confirm: true, preview_token: /preview_token: (\S+)/.exec(preview.text)?.[1] });
    await t.call('interrupt', { task: 'NC-1' });
    await t.call('interrupt', { task: 'NC-1' , confirm: true });
    await t.call('new', { spec: `---\ntask: NC-2\nagent: claude\nrepos:\n  - path: ${repo}\n    worktree: ${repo}-wt2\n---\ngit merge main\n` });
    await t.call('new', { spec: `---\ntask: NC-2\nagent: claude\nrepos:\n  - path: ${repo}\n    worktree: ${repo}-wt2\n---\ngit merge main\n`, confirm: true });
    await t.call('close', { task: 'NC-1', remove_worktree: true });
    await t.call('close', { task: 'NC-1', remove_worktree: true , confirm: true });
    const cmds = t.runner.commands.filter((c) => /^(git|sh)\b/.test(c));
    assert.ok(cmds.length > 0);
    assert.ok(!cmds.some((c) => /\b(push|merge|rebase|reset|checkout|commit)\b|branch -[dD]|--force|-rf/.test(c)), cmds.join('\n'));
  });
});
