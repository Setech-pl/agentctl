import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { readJournal } from '../src/core/journal.ts';
import { deliverPendingPrompt, queuePrompt, submitDraft } from '../src/core/prompt-delivery.ts';
import { drainPromptQueue, enqueuePrompt, readPromptQueue, withdrawPrompt } from '../src/core/prompt-queue.ts';
import { readTaskRecord, setHeaderFields, taskFile } from '../src/core/taskstore.ts';
import { composerFixture } from './composer-fixture.ts';
import { DiskRunner, makeConfig, seedTask, useScratch } from './helpers.ts';
import type { ExecOptions, ExecResult } from '../src/core/runner.ts';

/*
 * ACTL-0321, production reports from chat:hems.
 * agentctl-825: `send "/clear"` to Claude was executed (a fresh banner) but stayed "confirming" forever: a slash command fires no
 * UserPromptSubmit hook and writes no transcript line. The next message waited behind it; withdrawing only marked it stale.
 */
const scratch = useScratch();
const BANNER = ' ▐▛███▜▌   Claude Code v2.1.311\n▝▜█████▛▘  Opus 5.5 with high effort\n  ▘▘ ▝▝    ~/work\n\n';
const idle = composerFixture('● Done earlier.\n\n❯ \n');
const typed = (text: string) => composerFixture(`● Done earlier.\n\n❯ ${text}\n`);
const cleared = composerFixture(`${BANNER}❯ \n`);

function world(name: string, afterEnter: (text: string) => string, options: { before?: string; afterPaste?: (text: string) => string; failedEnter?: boolean } = {}) {
  const config = makeConfig(scratch.sub(name), 'capacity: {snapshot: false, codex_refresh: false}\n');
  let screen = options.before ?? idle, payload = '';
  const seen = { pastes: [] as string[], enters: 0 };
  const respond = (cmd: string, args: string[], opts?: ExecOptions): Partial<ExecResult> | undefined => {
    if (cmd !== 'tmux') return undefined;
    if (args[0] === 'list-windows') return { stdout: '@1\tt1\ttask' };
    if (args[0] === 'load-buffer') { payload = opts?.input ?? ''; return {}; }
    if (args[0] === 'paste-buffer') { seen.pastes.push(payload); screen = (options.afterPaste ?? typed)(payload.trim()); return {}; }
    if (args[0] === 'send-keys' && args.at(-1) === 'Enter') { seen.enters++; screen = afterEnter(payload.trim()); return options.failedEnter ? { code: 1 } : {}; }
    if (args[0] === 'capture-pane') return { stdout: screen };
    return {};
  };
  const runner = new DiskRunner({ dryRun: false, startTime: Date.now() + 1000, respond });
  const ctx = new Context(runner, config, () => {});
  seedTask(config, 'T1', { agent: 'claude', windowId: '@1' });
  const record = () => readTaskRecord(config, 't1')!;
  return { config, runner, ctx, seen, record, show: (text: string) => { screen = text; } };
}

/** An earlier follow-up whose Enter went in long ago and that nothing confirmed: the state that held the FIFO. */
async function unconfirmed(w: ReturnType<typeof world>, text: string) {
  await queuePrompt(w.ctx, w.record(), text, 'pending', { kind: 'followup' });
  const old = new Date(w.runner.now() - 3_600_000 * 2).toISOString();
  await setHeaderFields(w.runner, taskFile(w.config, 't1'), { prompt_delivery: 'confirming', delivery_started_at: old, delivery_enters: 1, delivery_enter_at: old, delivery_was_busy: false });
}

describe('SENDCLEAR0321: agentctl-825, a slash command and the FIFO behind an unconfirmed message', () => {
  it('a multi-line message that only starts with a slash command is not confirmed by the screen', async () => {
    const w = world('slash-prose', () => cleared);
    await queuePrompt(w.ctx, w.record(), '/clear\nthen rerun the tests', 'pending', { kind: 'followup' });
    assert.equal(await deliverPendingPrompt(w.ctx, 't1'), 'confirming');
  });

  it('/clear is confirmed by the screen: Enter went in, a fresh banner and an empty input', async () => {
    const w = world('slash-clear', () => cleared);
    await queuePrompt(w.ctx, w.record(), '/clear', 'pending', { kind: 'followup' });
    assert.equal(await deliverPendingPrompt(w.ctx, 't1'), 'sent');
    assert.deepEqual([w.seen.pastes.length, w.seen.enters], [1, 1]);
    assert.equal(w.record().deliverySource, 'slash-screen');
    assert.equal(w.record().pendingPrompt, undefined);
    assert.ok(readJournal(w.config).some(e => e.kind === 'delivery' && /polecenie \/ wykonane/.test(e.text)));
  });

  it('an ordinary message on the same screens is still not confirmed by the screen', async () => {
    const w = world('plain-text', () => cleared);
    await queuePrompt(w.ctx, w.record(), 'please continue', 'pending', { kind: 'followup' });
    assert.equal(await deliverPendingPrompt(w.ctx, 't1'), 'confirming');
    assert.equal(w.record().pendingPrompt, 'please continue');
  });

  it('the FIFO moves on after delivery_confirm_s with a visible event; the old message is not pasted again', async () => {
    const w = world('fifo-release', () => idle);
    await unconfirmed(w, 'first message');
    await enqueuePrompt(w.ctx, 't1', 'second message');
    await drainPromptQueue(w.ctx, 't1');
    assert.deepEqual(w.seen.pastes.map(p => p.trim()), ['second message']);
    assert.equal(w.record().pendingPrompt, 'second message');
    assert.deepEqual(readPromptQueue(w.ctx, 't1'), []);
    assert.ok(readJournal(w.config).some(e => e.kind === 'delivery' && /kolejka idzie dalej/.test(e.text)));
    assert.match(fs.readFileSync(taskFile(w.config, 't1'), 'utf8'), /## Follow-up unconfirmed, released/);
  });

  it('a withdrawn confirming message leaves the FIFO at once and is never pasted again', async () => {
    const w = world('withdraw', () => idle);
    await unconfirmed(w, 'first message');
    await setHeaderFields(w.runner, taskFile(w.config, 't1'), { delivery_enter_at: new Date(w.runner.now()).toISOString() });
    await enqueuePrompt(w.ctx, 't1', 'second message');
    assert.equal((await withdrawPrompt(w.ctx, 't1', w.record().deliveryId!)).outcome, 'stale');
    assert.equal(await deliverPendingPrompt(w.ctx, 't1'), 'confirming');
    assert.deepEqual([w.seen.pastes.length, w.seen.enters], [0, 0], 'a stale message gets no paste and no Enter');
    await drainPromptQueue(w.ctx, 't1');
    assert.deepEqual(w.seen.pastes.map(p => p.trim()), ['second message']);
    assert.ok(readJournal(w.config).some(e => e.kind === 'delivery' && /nie blokuje już kolejki/.test(e.text)));
  });

  it('a recent unconfirmed message still holds the FIFO', async () => {
    const w = world('fifo-hold', () => idle);
    await unconfirmed(w, 'first message');
    await setHeaderFields(w.runner, taskFile(w.config, 't1'), { delivery_enter_at: new Date(w.runner.now()).toISOString() });
    await enqueuePrompt(w.ctx, 't1', 'second message');
    await drainPromptQueue(w.ctx, 't1');
    assert.deepEqual(w.seen.pastes, []);
    assert.equal(readPromptQueue(w.ctx, 't1').length, 1);
  });
});

it('SLASHPROOF0326: a slash command needs an owned draft, a successful Enter and fresh output', async () => {
  const oldBanner = world('old-banner', () => cleared, { before: cleared, afterPaste: text => composerFixture(`${BANNER}❯ ${text}\n`) });
  await queuePrompt(oldBanner.ctx, oldBanner.record(), '/clear', 'pending', { kind: 'followup' });
  assert.equal(await deliverPendingPrompt(oldBanner.ctx, 't1'), 'confirming');
  assert.equal(await deliverPendingPrompt(oldBanner.ctx, 't1'), 'confirming');

  const empty = world('empty-before-enter', () => cleared, { afterPaste: () => idle });
  await queuePrompt(empty.ctx, empty.record(), '/clear', 'pending', { kind: 'followup' });
  await deliverPendingPrompt(empty.ctx, 't1');
  assert.equal(empty.seen.enters, 0);
  assert.notEqual(empty.record().promptDelivery, 'sent');

  const failed = world('failed-enter', () => cleared, { failedEnter: true });
  await queuePrompt(failed.ctx, failed.record(), '/clear', 'pending', { kind: 'followup' });
  await deliverPendingPrompt(failed.ctx, 't1');
  assert.equal(await deliverPendingPrompt(failed.ctx, 't1'), 'confirming');

  for (const [command, screen] of [['/clear', cleared], ['/cost', composerFixture('❯ /cost\n  ⎿  Total cost: $0.01\n\n❯ \n')]] as const) {
    const w = world(`fresh-${command.slice(1)}`, () => screen);
    await queuePrompt(w.ctx, w.record(), command, 'pending', { kind: 'followup' });
    assert.equal(await deliverPendingPrompt(w.ctx, 't1'), 'sent');
    assert.equal(w.record().deliverySource, 'slash-screen');
  }
});

it('FIFOHANDOFF0326: a withdrawn draft gets no manual Enter and holds the FIFO until the composer is safely empty', async () => {
  const w = world('withdraw-draft', text => typed(text));
  await queuePrompt(w.ctx, w.record(), 'first message', 'pending', { kind: 'followup' });
  assert.equal(await deliverPendingPrompt(w.ctx, 't1'), 'confirming');
  const preview = await submitDraft(w.ctx, 't1');
  assert.equal(preview.outcome, 'ready');
  await enqueuePrompt(w.ctx, 't1', 'second message');
  await enqueuePrompt(w.ctx, 't1', 'third message');
  assert.equal((await withdrawPrompt(w.ctx, 't1', w.record().deliveryId!)).outcome, 'stale');

  const enters = w.seen.enters;
  assert.equal((await submitDraft(w.ctx, 't1', { token: preview.token })).outcome, 'refused');
  await drainPromptQueue(w.ctx, 't1');
  assert.equal(w.seen.enters, enters);
  assert.deepEqual(readPromptQueue(w.ctx, 't1').map(item => item.text), ['second message', 'third message']);

  w.show('unreadable composer');
  await drainPromptQueue(w.ctx, 't1');
  assert.equal(w.record().pendingPrompt, 'first message');
  w.show(idle);
  await drainPromptQueue(w.ctx, 't1');
  assert.deepEqual(w.seen.pastes.map(text => text.trim()), ['first message', 'second message']);
  assert.deepEqual(readPromptQueue(w.ctx, 't1').map(item => item.text), ['third message']);
});

it('FIFOHANDOFF0326: an exact enqueue holds the next message until injection or withdrawal', async () => {
  const w = world('exact-enqueue', () => idle);
  await unconfirmed(w, 'first message');
  await setHeaderFields(w.runner, taskFile(w.config, 't1'), { delivery_result: 'queued-in-agent-confirmed' });
  await enqueuePrompt(w.ctx, 't1', 'second message');
  await drainPromptQueue(w.ctx, 't1');
  assert.equal(w.record().pendingPrompt, 'first message');
  assert.deepEqual(w.seen.pastes, []);
});
