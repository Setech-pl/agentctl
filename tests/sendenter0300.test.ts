import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Alerts } from '../src/core/alert.ts';
import { Context } from '../src/core/context.ts';
import { handleEvent } from '../src/core/event-command.ts';
import { inspectField, fieldText } from '../src/core/input-field.ts';
import { readJournal } from '../src/core/journal.ts';
import { deliverPendingPrompt, deliveryNote, NOT_DELIVERED, queuePrompt, QUEUED_IN_AGENT } from '../src/core/prompt-delivery.ts';
import { readTaskRecord } from '../src/core/taskstore.ts';
import { watchTick, WatchMemory } from '../src/core/watch.ts';
import { DiskRunner, makeConfig, seedTask, useScratch } from './helpers.ts';
import type { AgentName } from '../src/core/config.ts';
import type { ExecOptions, ExecResult } from '../src/core/runner.ts';

/*
 * SENDENTER0300 (prod 08.12, INTEGRATION-86 ~12:00, CONVOY-INT-3 ~13:45, FOREIGN-ARENAS-1): `send` pasted a follow-up, the TUI swallowed the Enter
 * (busy agent, redraw, loaded machine) and the delivery ended as "nie dostarczono – tekst w polu wpisywania: no acknowledgement (hook, transcript)
 * before delivery_confirm_s elapsed" until a human attached. The fake panes below replay real Claude Code 2.1.311 captures (tests/fixtures) and the
 * recorded Codex 0.167 layout. Every key is checked at the moment it is sent: the field must hold exactly our paste and the frame the delivery
 * looked at last must have been whole. Tests named "SENDENTER0300:" fail on 0.27.10; "SENDENTER0300 safety:" pin what must never happen.
 */
const scratch = useScratch();
const fx = (name: string) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const busyPaste = fx('screen-claude-busy-paste.txt'), busyQueued = fx('screen-claude-busy-queued.txt'), busyQueuedAnsi = fx('screen-claude-busy-queued-ansi.txt');
const PLACEHOLDER = /^❯\s\[Pasted text #\d+(?: \+\d+ lines)?\]$/m;
const OURS = '[Pasted text #1 +7 lines]';
/** The busy Claude screen with `text` in its input field. */
const busy = (text: string) => busyPaste.replace(PLACEHOLDER, `❯ ${text}`);
/** The same screen idle: no spinner line, no running command. */
const idle = (text: string) => busy(text).replace(/^· Clauding….*$/m, '').replace(/^ {2}Sleeping 20 seconds.*$/m, '');
/** A frame caught mid-redraw: the lower border of the composer is not drawn yet. */
const torn = (screen: string) => { const lines = screen.split('\n'); return lines.slice(0, lines.findLastIndex(line => /^❯\s/.test(line)) + 1).join('\n') + '\n'; };
const FILLER = Array.from({ length: 7 }, (_, i) => `Line ${i + 1}: padding so that the terminal UI folds this follow-up into one pasted text placeholder.`);
const LONG = ['FOLLOWUP-0300: when your current work is finished, reply with ACK-0300.', ...FILLER].join('\n');
const CODEX_TEXT = 'FOLLOWUP-CX-0300: when your current work is finished, reply with ACK-CX-0300.';
const codex = (state: 'idle' | 'working' | 'queued', field: string) => [
  state === 'idle' ? '• Ran npm test' : '• Working (3s • esc to interrupt)',
  ...(state === 'queued' ? [`↳ ${CODEX_TEXT}`] : []),
  `› ${field || 'Ask Codex to do anything'}`,
  '  GPT-6.1-Sol medium · ~/work/sandbox',
  state === 'idle' ? '  ? for shortcuts' : '  tab to queue message',
].join('\n') + '\n';

interface Model {
  screen: () => string;
  styled?: () => string | undefined;
  /** What the field holds now (the model's truth, not a capture). */
  field: () => string;
  /** Our paste as the field shows it. */
  ours: string;
  paste?: () => void;
  key?: (key: string, n: number) => void;
  /** Turns the next capture into a torn frame. */
  tear?: (n: number) => boolean;
}

function fixture(name: string, agent: AgentName, model: Model) {
  const root = scratch.sub(name), config = makeConfig(root, 'capacity: {snapshot: false, codex_refresh: false}\nmcp: {allow: [send, send_enter]}\n');
  const seen = { pastes: 0, keys: 0, foreignKeys: 0, keysAfterTorn: 0, captures: 0 };
  let lastTorn = false;
  const respond = (cmd: string, args: string[], _opts?: ExecOptions): Partial<ExecResult> | undefined => {
    if (cmd !== 'tmux') return undefined;
    if (args[0] === 'list-windows') return { stdout: '@1\tt1\ttask' };
    if (args[0] === 'paste-buffer') { seen.pastes++; model.paste?.(); return {}; }
    if (args[0] === 'send-keys' && ['Enter', 'Tab', 'C-m'].includes(args.at(-1)!)) {
      seen.keys++;
      if (model.field() !== model.ours) seen.foreignKeys++;
      if (lastTorn) seen.keysAfterTorn++;
      model.key?.(args.at(-1)!, seen.keys);
      return {};
    }
    if (args[0] === 'capture-pane') {
      if (args.includes('-e')) return { stdout: model.styled?.() ?? (lastTorn ? torn(model.screen()) : model.screen()) };
      seen.captures++;
      lastTorn = model.tear?.(seen.captures) ?? false;
      return { stdout: lastTorn ? torn(model.screen()) : model.screen() };
    }
    return {};
  };
  const runner = new DiskRunner({ dryRun: false, startTime: Date.UTC(2026, 11, 8, 12), respond });
  const ctx = new Context(runner, config, () => {});
  seedTask(config, 'T1', { agent, windowId: '@1' });
  const record = () => readTaskRecord(config, 't1')!;
  const send = (text: string) => queuePrompt(ctx, record(), text, 'pending', { kind: 'followup' }).then(() => deliverPendingPrompt(ctx, 't1'));
  const pass = () => deliverPendingPrompt(ctx, 't1');
  const claudeHook = (prompt: string) => handleEvent(ctx, new Alerts(ctx, { notify: async () => {} }), { task: 'T1', agent: 'claude', kind: 'user-prompt-submit', payload: { prompt } });
  const evidence = () => fs.writeFileSync(path.join(config.stateDir, 't1', 'delivery-evidence.json'), JSON.stringify({ deliveryId: record().deliveryId, accepted: true, at: new Date(runner.now()).toISOString() }));
  return { config, runner, ctx, seen, record, send, pass, claudeHook, evidence };
}

/** Watch passes `ms` apart until `done` or `max` passes. */
async function passes(f: ReturnType<typeof fixture>, ms: number, max: number, done: () => boolean) {
  for (let i = 0; i < max && !done(); i++) { await f.runner.sleep(ms); await f.pass(); }
}

describe('SENDENTER0300: an Enter swallowed by a busy, redrawing or loaded TUI is retried for the exact paste and delivered within the bound', () => {
  it('SENDENTER0300: busy Claude swallows four Enters during redraws: watch retries the exact paste, Claude queues it, the hook confirms; one paste, no key on foreign or torn frames', async () => {
    let field = '', queued = false;
    const f = fixture('busy-redraw', 'claude', {
      ours: OURS, field: () => field,
      screen: () => queued ? busyQueued : busy(field), styled: () => queued ? busyQueuedAnsi : undefined,
      paste: () => { field = OURS; },
      key: (_key, n) => { if (n > 4) { field = ''; queued = true; } },
      tear: n => !queued && n % 3 === 0,
    });
    assert.equal(await f.send(LONG), 'confirming');
    assert.equal(f.record().deliveryResult, 'not-delivered-in-field');
    assert.match(deliveryNote(f.record())!, /watch ponowi Enter tylko dla dokładnie tej wklejki/);
    await passes(f, 5100, 8, () => f.record().deliveryResult === 'queued-in-agent');
    assert.equal(f.record().deliveryResult, 'queued-in-agent');
    assert.equal(f.record().promptDelivery, 'confirming');
    assert.match(f.record().promptError!, new RegExp(QUEUED_IN_AGENT));
    assert.equal(f.seen.keys, 5); assert.equal(f.seen.pastes, 1);
    assert.equal(f.seen.foreignKeys, 0); assert.equal(f.seen.keysAfterTorn, 0);
    await f.claudeHook(LONG);
    assert.equal(await f.pass(), 'sent');
    assert.equal(f.record().deliverySource, 'hook');
    assert.ok(f.runner.now() - Date.parse(f.record().deliveryStartedAt!) < 60_000, 'delivered within delivery_confirm_s');
  });

  it('SENDENTER0300: Codex starts a turn under the paste and swallows three Tabs: watch queues it with Tab (↳), the notify confirms; one paste', async () => {
    let field = '', state: 'idle' | 'working' | 'queued' = 'idle';
    const f = fixture('codex-midturn', 'codex', {
      ours: CODEX_TEXT, field: () => field, screen: () => codex(state, field),
      paste: () => { field = CODEX_TEXT; state = 'working'; },
      key: (key, n) => { if (n > 3 && key === 'Tab') { field = ''; state = 'queued'; } },
    });
    assert.equal(await f.send(CODEX_TEXT), 'confirming');
    assert.equal(f.seen.keys, 3);
    await passes(f, 5100, 6, () => state === 'queued');
    assert.equal(f.record().deliveryResult, 'queued-in-agent', f.record().promptError ?? '');
    assert.equal(f.seen.keys, 4); assert.equal(f.seen.pastes, 1); assert.equal(f.seen.foreignKeys, 0);
    assert.ok(f.runner.calls.some(c => c.line.includes('send-keys') && c.line.endsWith('Tab')), 'the busy Codex gets Tab (queue), as its footer says');
    assert.equal(fieldText(inspectField(codex(state, field), 'codex').area), '', 'not left in the field');
    f.evidence();
    assert.equal(await f.pass(), 'sent');
  });

  it('SENDENTER0300: slow machine, idle Claude: the Enter is taken after the call gave up; the record stops saying "in the field", no further key, the late hook confirms', async () => {
    let field = '', takeAt = Infinity;
    const f = fixture('slow-idle', 'claude', {
      ours: OURS, field: () => field,
      screen: () => { if (f.runner.now() >= takeAt) field = ''; return field ? idle(field) : busy(''); },
      paste: () => { field = OURS; },
      key: () => { if (takeAt === Infinity) takeAt = f.runner.now() + 6000; },
    });
    assert.equal(await f.send(LONG), 'confirming');
    assert.equal(f.record().deliveryResult, 'not-delivered-in-field');
    await f.runner.sleep(8100);
    assert.equal(await f.pass(), 'confirming');
    assert.notEqual(f.record().deliveryResult, 'not-delivered-in-field', 'the field is empty: the record must not say the text stands in it');
    assert.doesNotMatch(f.record().promptError ?? '', new RegExp(NOT_DELIVERED));
    const keys = f.seen.keys;
    await f.runner.sleep(30_000);
    await f.claudeHook(LONG);
    assert.equal(await f.pass(), 'sent');
    assert.equal(f.seen.keys, keys, 'no key into an empty field'); assert.equal(f.seen.pastes, 1);
  });

  it('SENDENTER0300: slow machine, busy Claude takes the message late with no queue sign; the hook only after delivery_confirm_s: queued-in-agent, never the prod "nie dostarczono … no acknowledgement"', async () => {
    let field = '', takeAt = Infinity;
    const f = fixture('slow-busy', 'claude', {
      ours: OURS, field: () => field,
      screen: () => { if (f.runner.now() >= takeAt) field = ''; return busy(field); },
      paste: () => { field = OURS; },
      key: () => { if (takeAt === Infinity) takeAt = f.runner.now() + 6000; },
    });
    assert.equal(await f.send(LONG), 'confirming');
    assert.equal(f.record().deliveryResult, 'not-delivered-in-field');
    for (let i = 0; i < 4; i++) { await f.runner.sleep(25_000); await f.pass(); }
    assert.notEqual(f.record().promptDelivery, 'needs-attention', f.record().promptError ?? '');
    assert.equal(f.record().deliveryResult, 'queued-in-agent');
    assert.doesNotMatch(f.record().promptError ?? '', /no acknowledgement/);
    assert.equal(f.seen.keys, 3, 'no key into the emptied field');
    await f.claudeHook(LONG);
    assert.equal(await f.pass(), 'sent');
    assert.equal(f.seen.pastes, 1); assert.equal(f.seen.foreignKeys, 0);
  });

  it('SENDENTER0300: an Enter that never takes: 7 keys in all with backoff, then one needs-attention naming send --enter-only, one journal line', async () => {
    let field = '';
    const f = fixture('never', 'claude', { ours: OURS, field: () => field, screen: () => busy(field), paste: () => { field = OURS; } });
    assert.equal(await f.send(LONG), 'confirming');
    for (let i = 0; i < 12 && f.record().promptDelivery !== 'needs-attention'; i++) { await f.runner.sleep(45_000); await watchTick(f.ctx, new WatchMemory(), { notify: async () => {} }); }
    assert.equal(f.record().promptDelivery, 'needs-attention');
    assert.equal(f.seen.keys, 7); assert.equal(f.seen.pastes, 1); assert.equal(f.seen.foreignKeys, 0);
    assert.match(f.record().promptError!, /Enter was pressed 7 times/); assert.match(f.record().promptError!, /agentctl send --enter-only T1/);
    assert.equal(readJournal(f.config).filter(e => e.kind === 'delivery' && e.text.includes('nie dostarczono')).length, 1);
    await f.runner.sleep(300_000); await f.pass();
    assert.equal(f.seen.keys, 7, 'after the bound no key at all');
  });
});

describe('SENDENTER0300 safety: no Enter on a text that is not exactly ours, no second paste', () => {
  it('SENDENTER0300 safety: the human edits the field after the call: no key, needs-attention "input changed"', async () => {
    let field = '';
    const f = fixture('edited', 'claude', { ours: OURS, field: () => field, screen: () => busy(field), paste: () => { field = OURS; } });
    await f.send(LONG);
    field = `${OURS} and one word of the human`;
    await f.runner.sleep(8100);
    assert.equal(await f.pass(), 'needs-attention');
    assert.match(f.record().promptError!, /input changed/);
    await passes(f, 45_000, 4, () => false);
    assert.equal(f.seen.keys, 3); assert.equal(f.seen.foreignKeys, 0); assert.equal(f.seen.pastes, 1);
  });

  it('SENDENTER0300 safety: the human types between the two looks of a watch pass: no key on that pass, then needs-attention', async () => {
    let field = '';
    const f = fixture('edit-race', 'claude', { ours: OURS, field: () => field, screen: () => busy(field), paste: () => { field = OURS; } });
    await f.send(LONG);
    await f.runner.sleep(8100);
    const before = f.seen.captures;
    const orig = f.runner.exec.bind(f.runner);
    f.runner.exec = (async (cmd: string, args: string[], opts?: ExecOptions) => {
      if (cmd === 'tmux' && args[0] === 'capture-pane' && !args.includes('-e') && f.seen.captures >= before + 1) field = `${OURS}x`;
      return orig(cmd, args, opts);
    }) as typeof f.runner.exec;
    await f.pass();
    assert.equal(f.seen.keys, 3, 'no key into the edited field');
    assert.equal(await f.pass(), 'needs-attention');
    assert.equal(f.seen.foreignKeys, 0);
  });

  it('SENDENTER0300 safety: a torn frame is not a human edit and gets no key; the next whole frame does', async () => {
    let field = '', tearAll = false;
    const f = fixture('torn', 'claude', { ours: OURS, field: () => field, screen: () => busy(field), paste: () => { field = OURS; }, tear: () => tearAll });
    await f.send(LONG);
    tearAll = true;
    await f.runner.sleep(8100);
    assert.equal(await f.pass(), 'confirming');
    assert.equal(f.seen.keys, 3);
    tearAll = false;
    assert.equal(await f.pass(), 'confirming');
    assert.equal(f.seen.keys, 4); assert.equal(f.seen.keysAfterTorn, 0); assert.equal(f.seen.pastes, 1);
  });
});
