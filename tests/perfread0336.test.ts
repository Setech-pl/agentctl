import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { BoardSource } from '../src/board/snapshot-source.ts';
import { ProgressCache } from '../src/core/board.ts';
import type { BoardRow } from '../src/core/board.ts';
import { perfHolders } from '../src/core/perf-holder.ts';
import { renderTaskMd, taskFile } from '../src/core/taskstore.ts';
import type { TaskRecord } from '../src/core/taskstore.ts';
import { makeConfig, makeContext, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
const TASKS = 30;

function row(record: TaskRecord): BoardRow {
  return {
    task: record.task, agent: 'claude', model: 'opus', effort: 'high', requested: 'claude opus/high', effective: 'claude opus/high', switchedBy: null,
    state: 'working', window: 'alive', windowName: record.window, windowId: '@1', started: '2026-12-16 08:00', startedLocal: '2026-12-16 09:00',
    duration: '10m', report: 'missing', reportPath: record.report, pulled: null, lastLine: '', progress: null, hint: null, question: null, pin: false,
    finished: false, hidden: false, hiddenBy: null, closed: false, closedAt: null, archived: false, cancelled: false, cancelledAt: null, cancelReason: null,
    cohort: null, supersededBy: null, continues: null, worktrees: [], collide: [],
  };
}

/** TASKS live local tasks in a fresh watch snapshot; counts which TASK.md files are opened (sync and async). */
function fixture(t: { mock: { method: typeof test.mock.method } }, name: string) {
  const config = makeConfig(scratch.sub(name), 'board: {window_title: false}\n');
  const records = Array.from({ length: TASKS }, (_, i) => seedTask(config, `PR-${i}`));
  const rows = records.map(row);
  fs.writeFileSync(path.join(config.stateDir, 'mcp-state-snapshot.json'), JSON.stringify({ version: 1, at: Date.now(), rows, live: [] }));
  const opened: string[] = [];
  const note = (file: unknown) => { if (String(file).endsWith('TASK.md')) opened.push(String(file)); };
  const openSync = fs.openSync, readFileSync = fs.readFileSync, open = fs.promises.open;
  t.mock.method(fs, 'openSync', (...args: unknown[]) => { note(args[0]); return Reflect.apply(openSync, fs, args); });
  t.mock.method(fs, 'readFileSync', (...args: unknown[]) => { note(args[0]); return Reflect.apply(readFileSync, fs, args); });
  t.mock.method(fs.promises, 'open', (...args: unknown[]) => { note(args[0]); return Reflect.apply(open, fs.promises, args); });
  return { config, records, rows, opened };
}

test('PERFREAD0336: a warm board refresh reopens no task header for the perf banner', async t => {
  const f = fixture(t, 'board');
  const { ctx } = makeContext(f.config, { dryRun: true });
  const source = new BoardSource();
  const cache = new ProgressCache();
  await source.load(ctx, cache, { selected: 'PR-0' });
  f.opened.length = 0;
  const warm = await source.load(ctx, cache, { selected: 'PR-0' });
  assert.equal(warm.source, 'watch');
  const others = f.opened.filter(file => file !== taskFile(f.config, 'pr-0'));
  assert.deepEqual(others, [], `unchanged headers reopened on a warm refresh: ${others.length} of ${TASKS}`);
  // A task that becomes an exclusive perf holder on a host is still shown at once.
  const holder = { ...f.records[5]!, host: 'pc', perf: { exclusive: true } as never } as TaskRecord;
  fs.writeFileSync(taskFile(f.config, holder.window), renderTaskMd(holder, 'Do the thing.'));
  const changed = await source.load(ctx, cache, { selected: 'PR-0' });
  assert.ok(changed.snap.banners?.some(line => /^perf \[pc\]: PR-5 trzyma rezerwację/.test(line)), JSON.stringify(changed.snap.banners));
});

test('PERFREAD0336: status banners parse a task header again only when its file changed', async t => {
  const f = fixture(t, 'status');
  perfHolders(f.config, f.rows);
  f.opened.length = 0;
  assert.deepEqual(perfHolders(f.config, f.rows), []);
  assert.deepEqual(f.opened, [], 'a repeated status reads no unchanged header');
  const holder = { ...f.records[7]!, host: 'pc', perf: { exclusive: true } as never } as TaskRecord;
  fs.writeFileSync(taskFile(f.config, holder.window), renderTaskMd(holder, 'Do the thing.'));
  assert.deepEqual(perfHolders(f.config, f.rows).map(h => `${h.host} ${h.task}`), ['pc PR-7']);
  assert.deepEqual(f.opened, [taskFile(f.config, 'pr-7')], 'only the changed header is read again');
});
