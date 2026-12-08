import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { collectStatus } from '../src/core/status.ts';
import { collectCapacity } from '../src/core/capacity.ts';
import { FakeTmux, makeConfig, makeContext, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
const tickTime = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const reportText = 'Werdykt: PASS\n<!-- agentctl:report-end -->\n';

it('HOTSCAN0295: settled panes skip capture and changed panes and reports appear in the next sweep', async () => {
  const config = makeConfig(scratch.sub('panes'), 'watch: {native_state: false}\n');
  const idle = seedTask(config, 'HOT-1', { started: iso(tickTime - 60_000), pulled: iso(tickTime + 1_000) });
  const pending = seedTask(config, 'HOT-2', { started: idle.started });
  const fake = new FakeTmux(config.session);
  fake.windows.push({ id: '@1', name: idle.window, screen: '❯ \n' }, { id: '@2', name: pending.window, screen: '❯ \n' });
  fs.mkdirSync(path.dirname(idle.report), { recursive: true });
  fs.writeFileSync(idle.report, reportText);
  let history = 0, samples = 0;
  const captures: string[] = [];
  const { ctx } = makeContext(config, { startTime: tickTime, respond(cmd, args, opts) {
    if (cmd === 'tmux' && args[0] === 'list-panes' && args[1] === '-a') {
      samples++;
      return { stdout: fake.windows.map((w, index) =>
        [config.session, w.id, 1, `%${index + 1}`, Math.floor(tickTime / 1000) - 2,
          1, 10, 100 + index, index === 0 ? history : 0, 100, 0, 0, 0, 0, 80, 24].join('\t')).join('\n') };
    }
    if (cmd === 'tmux' && args[0] === 'capture-pane') {
      const target = args[args.indexOf('-t') + 1]!;
      captures.push(target);
      return { stdout: fake.windows[Number(target.slice(1)) - 1]?.screen ?? '' };
    }
    return fake.respond(cmd, args, opts);
  } });
  const collect = () => collectStatus(ctx, { watchPanes: true, progress: false, records: { current: [idle, pending], archived: [] } });
  const cold = await collect();
  assert.equal(cold[0]?.state, 'report-ready');
  assert.equal(captures.length, 2);
  captures.length = 0;
  await collect();
  assert.ok(!captures.includes('%1') && !captures.includes('@1'), 'an unchanged pulled pane was captured again');
  assert.equal(samples, 2, 'one pane inventory per tick');

  fs.mkdirSync(path.dirname(pending.report), { recursive: true });
  const alternate = path.join(path.dirname(pending.report), 'HOT-2-notes.md');
  fs.writeFileSync(alternate, reportText);
  assert.equal((await collect())[1]?.reportCandidate, alternate);

  history++;
  fake.windows[0]!.screen = 'Running tests (esc to interrupt)\n';
  fs.writeFileSync(pending.report, reportText);
  const changed = await collect();
  assert.equal(changed[0]?.state, 'working');
  assert.equal(changed[1]?.state, 'report-ready');
  assert.ok(captures.includes('%1'));
});

it('HOTSCAN0295: capacity folds the recent window and sees appended history and a changed plan', async () => {
  const config = makeConfig(scratch.sub('capacity'), 'providers: [claude, codex]\n');
  const { ctx } = makeContext(config, { startTime: tickTime });
  const file = path.join(path.dirname(config.path), 'history.jsonl');
  const order = { agent: 'claude', model: 'opus', effort: 'high' };
  const recent = { v: 1, event: 'report', task: 'HOT-1', at: iso(tickTime), effective: order, observed: order, durationMs: 1000 };
  const old = { ...recent, event: 'cancelled', at: iso(tickTime - 8 * 86_400_000), durationMs: 9000 };
  fs.writeFileSync(file, [old, recent].map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const plan = path.join(path.dirname(config.path), 'usage', 'claude-plan.json');
  fs.mkdirSync(path.dirname(plan), { recursive: true });
  const reading = (usedPercent: number) => JSON.stringify({ at: tickTime, windows: [{ usedPercent, minutes: 300, resetsAt: (tickTime + 1000) / 1000 }] });
  fs.writeFileSync(plan, reading(20));
  const collect = async () => (await collectCapacity(ctx, { cachedOnly: true, save: false, rows: [], live: [] })).providers[0]!;
  assert.equal((await collect()).stats[0]?.tasks, 1);
  fs.appendFileSync(file, JSON.stringify({ ...recent, task: 'HOT-2' }) + '\n');
  fs.writeFileSync(plan, reading(40));
  const next = await collect();
  assert.equal(next.stats[0]?.tasks, 2);
  assert.equal(next.windows[0]?.usedPercent, 40);
});

it('maintenance cache survives job boundaries and misses on file or schema change', async (t) => {
  const { pollJson, withPollCache } = await import('../src/core/poll-cache.ts');
  const root = scratch.sub('maintenance');
  const file = path.join(root, 'reading.json'), cache = path.join(root, 'cache', 'watch.json');
  fs.writeFileSync(file, '{"percent":20}');
  // Use a fixed clock outside the fingerprint's conservative recent-write window.
  t.mock.method(Date, 'now', () => tickTime + 60_000);
  const read = () => withPollCache(cache, async () => pollJson(file));
  assert.deepEqual(await read(), { percent: 20 });
  const saved = JSON.parse(fs.readFileSync(cache, 'utf8'));
  assert.equal(saved.entries.length, 1);
  const nativeRead = fs.readFileSync;
  let sourceReads = 0;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === file) sourceReads++;
    return nativeRead(...args);
  });
  assert.deepEqual(await read(), { percent: 20 });
  assert.equal(sourceReads, 0);
  fs.writeFileSync(file, '{"percent":40}');
  assert.deepEqual(await read(), { percent: 40 });
  assert.equal(sourceReads, 1);
  fs.writeFileSync(cache, JSON.stringify({ ...saved, version: saved.version + 1 }));
  assert.deepEqual(await read(), { percent: 40 });
  assert.equal(sourceReads, 2);
});
