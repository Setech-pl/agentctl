import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { areaKey, fieldText, inspectField, pasteImage } from '../src/core/input-field.ts';
import { deliverPendingPrompt, queuePrompt, submitDraft } from '../src/core/prompt-delivery.ts';
import { readTaskRecord, setHeaderFields, taskFile } from '../src/core/taskstore.ts';
import { DiskRunner, makeConfig, seedTask, useScratch } from './helpers.ts';
import type { AgentName } from '../src/core/config.ts';
import type { ExecOptions, ExecResult } from '../src/core/runner.ts';

/*
 * SENDREMOTE0309 (prod 09.12 10:46, WALL agentctl-822, HEMS-2-PC-BAKE-MAL-1): a 611-character follow-up to an idle Claude on host pc (a detached
 * remote window, 80x24) ended as "nie dostarczono – tekst w polu wpisywania (… brak pełnej ramki lub stopki Codexa)" and `send --enter-only`
 * was refused with the same reason: Claude Code scrolls a composer taller than its window and draws "─── ↑ 2 more ───" in the top border with
 * the ❯ row above it. inspectField knew only the unscrolled frame, fell through to the Codex footer rules and refused in Codex's name.
 * The panes below have the shape of that capture (tmux capture-pane -p -J of agentctl-pc:@2); the text is synthetic.
 * Tests named "SENDREMOTE0309:" fail on 0.27.12; "SENDREMOTE0309 safety:" pin what must never happen.
 */
const scratch = useScratch();

const MESSAGE = [
  'Status check after the host outage: keep the smoke run going without asking (report only on a stage or state change, a real error or',
  '30 min without progress) and continue the plan unchanged: smoke PASS → full `--mode all --jobs 4`, at most 3 repairs per stage, fixes as',
  'bundles on the share, no second runner. The host was unreachable for ~7 min (10:10–10:17); if the background shell died then, make the',
  'watcher survive that (for example run it in its own tmux window or under nohup) and keep going. Reply in 3 lines: current smoke stage and',
  'progress, and whether the watcher is up.',
  'Keep the run log for review',
].join(' ');

/** Word wrap as Claude Code draws its composer: rows of at most `width` characters, a word longer than the row is split. */
function wrap(text: string, width: number): string[] {
  const rows: string[] = [];
  let row = '';
  for (const word of text.split(' ')) {
    if (!row) row = word;
    else if (row.length + 1 + word.length <= width) row += ` ${word}`;
    else { rows.push(row); row = word; }
    while (row.length > width) { rows.push(row.slice(0, width)); row = row.slice(width); }
  }
  return [...rows, row];
}

/** An idle Claude Code pane `width` columns wide with `text` in its composer; more than `visible` rows scroll ("↑ N more"). */
function claudePane(text: string, width = 80, visible = 7): string {
  const rows = text ? wrap(text, width - 4) : [''];
  const border = '─'.repeat(width);
  const hidden = Math.max(0, rows.length - visible);
  const top = hidden ? `─── ↑ ${hidden} more ${'─'.repeat(width - 12 - String(hidden).length)}` : border;
  const shown = rows.slice(hidden).map((row, i) => (hidden === 0 && i === 0 ? `❯ ${row}` : `  ${row}`).padEnd(width));
  return [
    '❯ Earlier follow-up: start the smoke run and watch it.',
    '',
    '● Smoke run started; the watcher polls every 60 s.'.padEnd(width),
    '',
    '✻ Churned for 5m 34s · done 9:29 AM'.padEnd(width),
    '',
    top,
    ...shown,
    border,
    '  ⏵⏵ auto mode on (shift+tab to cycle)'.padEnd(width),
    '',
  ].join('\n');
}

/** Codex 0.167 composer (no box) with `text` wrapped at `width` columns: "› " then rows indented by two. */
function codexPane(rows: string[]): string {
  return ['• Ran npm test', '', ...rows.map((row, i) => `${i ? '  ' : '› '}${row}`), '', '  GPT-6.1-Sol medium · ~/work/sandbox', '  ? for shortcuts', ''].join('\n');
}

interface Pane { screen: string; keys: string[]; pastes: number; captures: number; onPaste?: () => void; onKey?: (key: string) => void }

function harness(name: string, agent: AgentName, host?: 'pc') {
  const root = scratch.sub(name);
  const hosts = host ? `hosts:\n  pc:\n    ssh: owner@fake-pc\n    work_dir: ${root}/remote-work\n    repos: {app: ${root}/remote-app}\n    providers: [claude, codex]\n` : '';
  const config = makeConfig(root, `providers: [claude, codex]\ncapacity: {snapshot: false, codex_refresh: false}\n${hosts}`);
  const pane: Pane = { screen: '', keys: [], pastes: 0, captures: 0 };
  const tmux = (args: string[]): Partial<ExecResult> => {
    if (args[0] === 'list-windows') return { stdout: '@2\tt1\ttask' };
    if (args[0] === 'paste-buffer') { pane.pastes++; pane.onPaste?.(); return {}; }
    if (args[0] === 'send-keys' && ['Enter', 'C-m', 'Tab'].includes(args.at(-1)!)) { pane.keys.push(args.at(-1)!); pane.onKey?.(args.at(-1)!); return {}; }
    if (args[0] === 'capture-pane') { if (!args.includes('-e')) pane.captures++; return { stdout: pane.screen }; }
    return {};
  };
  const ssh: string[] = [];
  const respond = (cmd: string, args: string[], _opts?: ExecOptions): Partial<ExecResult> | undefined => {
    if (cmd === 'tmux') { assert.equal(host, undefined, 'a remote task never reaches the local tmux'); return tmux(args); }
    if (cmd !== 'ssh') return undefined;
    const line = args.at(-1)!;
    ssh.push(line);
    // HostRunner quotes every argument; the remote tmux sees the same argv.
    const argv = line.slice(line.indexOf('tmux ') + 5).split(' ').map(word => word.replace(/^'|'$/g, ''));
    return line.includes('tmux ') ? { code: 0, ...tmux(argv) } : { code: 0, stdout: '' };
  };
  const runner = new DiskRunner({ dryRun: false, startTime: Date.UTC(2026, 11, 9, 10, 46), respond });
  const ctx = new Context(runner, config, () => {});
  seedTask(config, 'T1', { agent, windowId: '@2', ...(host ? { host, session: 'agentctl-pc' } : {}) });
  const record = () => readTaskRecord(config, 't1')!;
  /** The record of the incident: the paste stands in the field, no image of it was recorded (the field was unreadable then). */
  const incident = async (text: string) => {
    await queuePrompt(ctx, record(), text, 'pending', { kind: 'followup' });
    await setHeaderFields(runner, taskFile(config, 't1'), { prompt_delivery: 'needs-attention', delivery_result: 'not-delivered-in-field', delivery_started_at: new Date(runner.now()).toISOString(), delivery_enters: 3, prompt_error: 'nie dostarczono – tekst w polu wpisywania: nie można jednoznacznie ustalić strukturalnych granic composera; brak pełnej ramki lub stopki Codexa' });
  };
  return { config, runner, ctx, pane, ssh, record, incident };
}

describe('SENDREMOTE0309: a Claude window is read by Claude rules, also when its composer scrolls on a narrow remote pane', () => {
  for (const width of [80, 60]) {
    it(`SENDREMOTE0309: the scrolled Claude composer at ${width} columns is a readable field that shows exactly our message`, () => {
      const screen = claudePane(MESSAGE, width);
      assert.match(screen, /^─── ↑ \d+ more ─+$/m, 'the pane scrolls');
      const field = inspectField(screen, 'claude');
      assert.equal(field.readable, true, field.reason ?? '');
      assert.match(fieldText(field.area), /^↑ \d+ more\n/);
      assert.ok(pasteImage(field.area, MESSAGE, 'claude'), 'the visible rows are the end of our message');
      // The same pane with ANSI colours and CRLF, as a styled or relayed remote capture shows it.
      const styled = screen.split('\n').map(line => line.startsWith('─') ? `\x1b[38;5;244m${line}\x1b[39m\r` : line).join('\n');
      assert.equal(areaKey(inspectField(styled, 'claude').area), areaKey(field.area));
    });
  }

  it('SENDREMOTE0309: an unreadable Claude composer is refused in Claude\'s name, never by the Codex footer rules', () => {
    const torn = claudePane(MESSAGE).split('\n').filter(line => !/^─{80}$/.test(line)).join('\n');
    const field = inspectField(torn, 'claude');
    assert.equal(field.readable, false);
    assert.match(field.reason!, /Claude/);
    assert.doesNotMatch(field.reason!, /Codex/);
    assert.match(inspectField('no composer here\n', 'codex').reason!, /Codex/);
  });

  for (const host of [undefined, 'pc'] as const) {
    const where = host ? 'remote host pc over ssh' : 'local window';
    it(`SENDREMOTE0309: send of the 611-character follow-up to an idle Claude (${where}, 80 columns) records our paste and presses Enter`, async () => {
      assert.equal(MESSAGE.length, 611);
      const h = harness(`send-${host ?? 'local'}`, 'claude', host);
      h.pane.screen = claudePane('');
      h.pane.onPaste = () => { h.pane.screen = claudePane(MESSAGE); };
      h.pane.onKey = () => { h.pane.screen = claudePane('').replace('✻ Churned for 5m 34s · done 9:29 AM', '✻ Clauding… (esc to interrupt)'); };
      await queuePrompt(h.ctx, h.record(), MESSAGE, 'pending', { kind: 'followup' });
      await deliverPendingPrompt(h.ctx, 't1');
      assert.equal(h.pane.pastes, 1);
      assert.equal(h.pane.keys.length, 1, h.record().promptError ?? '');
      assert.ok(h.record().deliveryField, 'the image of our paste is recorded');
      assert.doesNotMatch(h.record().promptError ?? '', /Codex/);
      if (host) assert.ok(h.ssh.some(line => line.includes('paste-buffer')) && h.ssh.some(line => line.includes('send-keys')), 'paste and Enter went to the host');
    });

    it(`SENDREMOTE0309: send --enter-only for the incident record (${where}): our exact text stands in the scrolled field, Enter is pressed`, async () => {
      const h = harness(`enter-${host ?? 'local'}`, 'claude', host);
      await h.incident(MESSAGE);
      h.pane.screen = claudePane(MESSAGE);
      h.pane.onKey = () => { h.pane.screen = claudePane('').replace('✻ Churned for 5m 34s · done 9:29 AM', '✻ Clauding… (esc to interrupt)'); };
      const preview = await submitDraft(h.ctx, 't1');
      assert.equal(preview.outcome, 'ready', preview.message);
      assert.deepEqual(h.pane.keys, [], 'the preview presses nothing');
      const done = await submitDraft(h.ctx, 't1', { token: preview.token! });
      assert.equal(done.keySent, true, done.message);
      assert.deepEqual(h.pane.keys, ['Enter']);
      assert.equal(h.pane.pastes, 0, 'never a second paste');
    });
  }

  it('SENDREMOTE0309: send --enter-only on a 60-column pane taken right after the host came back (styled, CRLF capture)', async () => {
    const h = harness('enter-narrow', 'claude', 'pc');
    await h.incident(MESSAGE);
    h.pane.screen = claudePane(MESSAGE, 60).split('\n').map(line => line.startsWith('─') ? `\x1b[38;5;244m${line}\x1b[39m\r` : line).join('\n');
    const preview = await submitDraft(h.ctx, 't1');
    assert.equal(preview.outcome, 'ready', preview.message);
    assert.equal((await submitDraft(h.ctx, 't1', { token: preview.token! })).keySent, true);
    assert.deepEqual(h.pane.keys, ['Enter']);
  });

  it('SENDREMOTE0309: Codex re-wrapped at another width (a line of the message ends in spaces, a mid-word wrap): watch still retries Enter for our paste', async () => {
    const text = 'FOLLOWUP-CX-0309 checklist:   \nrerun the smoke stage with the repaired bundle, then reply with ACK-CX-0309 and the stage you reached.';
    const h = harness('codex-rewrap', 'codex');
    h.pane.screen = codexPane(['Ask Codex to do anything']);
    h.pane.onPaste = () => { h.pane.screen = codexPane(['FOLLOWUP-CX-0309 checklist:', ...wrap(text.split('\n')[1]!, 76)]); };
    await queuePrompt(h.ctx, h.record(), text, 'pending', { kind: 'followup' });
    await deliverPendingPrompt(h.ctx, 't1');
    assert.equal(h.record().deliveryResult, 'not-delivered-in-field', h.record().promptError ?? '');
    assert.ok(h.record().deliveryField, 'the paste was recognised as ours');
    const keys = h.pane.keys.length;
    // The window was resized: Codex draws the same message at 40 columns, one wrap swallows its space, one falls inside a word.
    h.pane.screen = codexPane(['FOLLOWUP-CX-0309 checklist:', 'rerun the smoke stage with the repaired', 'bundle, then reply with ACK-CX-0309 and t', 'he stage you reached.']);
    h.pane.onKey = () => { h.pane.screen = codexPane(['Ask Codex to do anything']); };
    await h.runner.sleep(10_000);
    await deliverPendingPrompt(h.ctx, 't1');
    assert.equal(h.pane.keys.length, keys + 1, h.record().promptError ?? '');
    assert.equal(h.pane.pastes, 1);
  });
});

describe('SENDREMOTE0309 safety: no Enter for a field that is not exactly our message', () => {
  it('SENDREMOTE0309 safety: foreign text in the scrolled Claude field, or a placeholder without a recorded image: refused, no key', async () => {
    const h = harness('enter-foreign', 'claude', 'pc');
    await h.incident(MESSAGE);
    h.pane.screen = claudePane(MESSAGE.replace('whether the watcher is up', 'whether the watcher is down'));
    const foreign = await submitDraft(h.ctx, 't1');
    assert.equal(foreign.outcome, 'refused');
    assert.match(foreign.message, /różni się/);
    h.pane.screen = claudePane('[Pasted text #1 +7 lines]');
    assert.equal((await submitDraft(h.ctx, 't1')).outcome, 'refused');
    h.pane.screen = claudePane(MESSAGE.slice(0, 300));
    assert.equal((await submitDraft(h.ctx, 't1')).outcome, 'refused', 'a part of our message alone is not our message');
    assert.deepEqual(h.pane.keys, []);
  });

  it('SENDREMOTE0309 safety: a stale token after the field changed presses nothing', async () => {
    const h = harness('enter-stale', 'claude');
    await h.incident(MESSAGE);
    h.pane.screen = claudePane(MESSAGE);
    const preview = await submitDraft(h.ctx, 't1');
    h.pane.screen = claudePane(`${MESSAGE} Also: stop.`);
    assert.equal((await submitDraft(h.ctx, 't1', { token: preview.token! })).outcome, 'refused');
    assert.deepEqual(h.pane.keys, []);
  });

  it('SENDREMOTE0309 safety: Codex normalisation never matches foreign text or other interior spacing', async () => {
    const text = 'FOLLOWUP-CX-0309 checklist:   \nrerun the smoke stage with the repaired bundle, then reply with ACK-CX-0309.';
    const pane = (rows: string[]) => inspectField(codexPane(rows), 'codex').area;
    assert.equal(pasteImage(pane(['FOLLOWUP-CX-0309 checklist:', 'rerun the smoke stage with the', 'repaired bundle, then reply with ACK-CX-0309.']), text, 'codex'), true, 'control');
    assert.equal(pasteImage(pane(['FOLLOWUP-CX-0309 checklist:', 'rerun the smoke stage with the', 'broken bundle, then reply with ACK-CX-0309.']), text, 'codex'), false);
    assert.equal(pasteImage(pane(['FOLLOWUP-CX-0309 checklist:', 'rerun the smoke  stage with the', 'repaired bundle, then reply with ACK-CX-0309.']), text, 'codex'), false);
    assert.equal(pasteImage(pane(['rerun the smoke stage with the', 'broken bundle, then reply with ACK-CX-0309.']), text, 'codex'), false, 'a foreign scrolled window');
  });
});
