import assert from 'node:assert/strict';
import { it } from 'node:test';
import { closeTask } from '../src/core/close.ts';
import { readJournal } from '../src/core/journal.ts';
import { deliverPendingPrompt, queuePrompt } from '../src/core/prompt-delivery.ts';
import { drainPromptQueue, enqueuePrompt, readPromptQueue } from '../src/core/prompt-queue.ts';
import { readTaskRecord, setHeaderFields, taskFile } from '../src/core/taskstore.ts';
import { composerFixture } from './composer-fixture.ts';
import { world } from './hotfix-0194-fixture.ts';
import { seedTask } from './helpers.ts';

/*
 * CODEXFLUSH0342 (prod 21–22.12, chat:nc, HUD-FPP-CLASSIC-1, CLUTTER-PUSH-1): `send` to a working Codex answered queued_until_turn_end, and the
 * message stayed `queued` 14 and 42 minutes after the turn ended. Codex proves a follow-up only by its turn-end notify or its transcript, so the
 * message it was working on read "Prompt delivery not confirmed" mid-turn; that needs-attention row then held every queued message waiting
 * for turn end, although the FIFO had already released the unconfirmed delivery. Fake tmux screens and task headers only; no agent runs.
 */
const idle = () => composerFixture('› \n');
const working = (composer = '› ') => composerFixture(`• Working (12s • esc to interrupt)\n${composer}\n`);
const ago = (w: ReturnType<typeof world>, minutes: number) => new Date(w.runner.now() - minutes * 60_000).toISOString();

async function pastedFollowup(w: ReturnType<typeof world>, task: string, text: string, fields: Record<string, unknown>) {
  const record = seedTask(w.config, task, { agent: 'codex' });
  await queuePrompt(w.ctx, record, text, 'pending', { kind: 'followup' });
  await setHeaderFields(w.runner, taskFile(w.config, record.window), { delivery_started_at: ago(w, 10), delivery_enters: 1, delivery_enter_at: ago(w, 10), ...fields });
  return record;
}

it('CODEXFLUSH0342: a message waiting for turn end goes out once the turn ended, past the released unconfirmed delivery', async () => {
  const w = world('codexflush-fifo');
  const record = await pastedFollowup(w, 'HUD', 'Fix the HUD layout.', {
    prompt_delivery: 'needs-attention', prompt_error: 'Prompt delivery not confirmed: no acknowledgement (hook, transcript) before delivery_confirm_s elapsed. Inspect HUD with peek/attach.',
  });
  const pane = w.tmux.add(record.window, working());
  const queued = await enqueuePrompt(w.ctx, record.window, 'Then push the clutter fix.', { waitForTurnEnd: true });
  const pastes = () => w.tmux.seen.filter(cmd => cmd.startsWith('paste-buffer')).length;

  await drainPromptQueue(w.ctx, record.window, 'working');
  assert.equal(pastes(), 0, 'nothing is pasted while the turn runs');
  // The turn ended: an idle Codex with an empty input. The row still reads needs-attention (the old delivery was never proven).
  pane.screen = idle();
  for (let tick = 0; tick < w.config.watch.idleConfirmTicks; tick++) await drainPromptQueue(w.ctx, record.window, 'needs-attention');
  assert.equal(pastes(), 1, 'the queued message is pasted after the idle confirmation');
  assert.deepEqual(readPromptQueue(w.ctx, record.window), []);
  assert.equal(readTaskRecord(w.config, record.window)!.deliveryId, queued.id);
  assert.ok(readJournal(w.config).some(e => e.task === 'HUD' && /niepotwierdzone .*kolejka idzie dalej/.test(e.text)));
});

it('CODEXFLUSH0342: a follow-up the Codex turn is visibly working on is not "not confirmed" nor "in the input field"', async () => {
  const w = world('codexflush-working');
  const record = await pastedFollowup(w, 'CLUTTER', 'Push the clutter fix.', { prompt_delivery: 'confirming' });
  const pane = w.tmux.add(record.window, working());
  assert.equal(await deliverPendingPrompt(w.ctx, record.window), 'confirming');
  let row = readTaskRecord(w.config, record.window)!;
  assert.equal(row.promptDelivery, 'confirming');
  assert.match(row.promptError ?? '', /agent pracuje po naszym Enter/);

  // An older pass already said so: taken back while the turn runs.
  await setHeaderFields(w.runner, taskFile(w.config, record.window), { prompt_delivery: 'needs-attention', prompt_error: 'Prompt delivery not confirmed: no acknowledgement (hook, transcript) before delivery_confirm_s elapsed.' });
  assert.equal(await deliverPendingPrompt(w.ctx, record.window), 'confirming');

  // Codex redrew its composer with the human's next draft mid-turn: our paste is not "in the input".
  await setHeaderFields(w.runner, taskFile(w.config, record.window), { prompt_delivery: 'needs-attention', delivery_result: 'not-delivered-in-field', delivery_field: '› Push the clutter fix.', prompt_error: 'nie dostarczono – tekst w polu wpisywania: the input changed since our paste.' });
  pane.screen = working('› and the next idea');
  assert.equal(await deliverPendingPrompt(w.ctx, record.window), 'confirming');
  row = readTaskRecord(w.config, record.window)!;
  assert.equal(row.deliveryResult, undefined);
  assert.doesNotMatch(row.promptError ?? '', /nie dostarczono/);

  // A turn that ended without any proof is still reported.
  pane.screen = idle();
  assert.equal(await deliverPendingPrompt(w.ctx, record.window), 'needs-attention');
});

it('CODEXFLUSH0342: close names a queued message as not sent and an entered one as possibly taken, never both as "undelivered"', async () => {
  const w = world('codexflush-close');
  const record = await pastedFollowup(w, 'CLOSE', 'Entered, unproven.', { prompt_delivery: 'confirming' });
  const queued = await enqueuePrompt(w.ctx, record.window, 'Still queued.', { waitForTurnEnd: true });
  await closeTask(w.ctx, 'CLOSE');
  const texts = readJournal(w.config).filter(e => e.kind === 'delivery' && e.task === 'CLOSE').map(e => e.text);
  assert.ok(texts.some(t => t.includes(queued.id.slice(0, 8)) && /nie została wysłana/.test(t)), texts.join('\n'));
  assert.ok(texts.some(t => /zatwierdzonej Enterem .* agent mógł ją przyjąć/.test(t)), texts.join('\n'));
  assert.equal(texts.filter(t => /odrzucił niedostarczoną/.test(t)).length, 0);
});
