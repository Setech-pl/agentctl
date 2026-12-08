import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { renderTaskMd, taskFile, TaskRecordIndex, type TaskRecord } from '../src/core/taskstore.ts';
import { makeConfig, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

it('PRODSHAPE0303: without a native recursive watch the task index never asks for a recursive watch and still sees TASK.md written by another process', async () => {
  const config = makeConfig(scratch.sub('index'));
  const first = seedTask(config, 'IDX-1');
  seedTask(config, 'IDX-2');
  const requested: Array<{ file: string; recursive: boolean }> = [];
  const original = fs.watch;
  // Node on Linux emulates `recursive: true` with a synchronous readdirSync walk and one inotify watch per entry (55 s blocked in prodshape).
  fs.watch = ((file: fs.PathLike, options: fs.WatchOptions, listener: fs.WatchListener<string>) => {
    requested.push({ file: String(file), recursive: options?.recursive === true });
    return Reflect.apply(original, fs, [file, options, listener]);
  }) as typeof fs.watch;
  const index = new (TaskRecordIndex as new (recursiveWatch?: boolean) => TaskRecordIndex)(false);
  // Watch events arrive on a later turn of the event loop: read again until the index reflects them (bounded).
  const settle = async (now: number, done: (records: TaskRecord[]) => boolean) => {
    let records = await index.current(config, now);
    for (let i = 0; i < 100 && !done(records); i++) { await pause(20); records = await index.current(config, now); }
    return records;
  };
  try {
    const now = Date.now();
    assert.deepEqual((await index.current(config, now)).map(record => record.task).sort(), ['IDX-1', 'IDX-2']);
    assert.ok(requested.length > 0 && requested.every(request => !request.recursive), `no recursive watch: ${JSON.stringify(requested)}`);
    assert.ok(requested.some(request => request.file === config.stateDir), 'the state root is watched');
    // Another process rewrites a header: no in-process change mark, inside the 60 s reconcile window.
    fs.writeFileSync(taskFile(config, first.window), renderTaskMd({ ...first, model: 'changed-by-another-process' }, 'Prompt'));
    const changed = await settle(now + 1_000, records => records.find(record => record.task === 'IDX-1')?.model === 'changed-by-another-process');
    assert.equal(changed.find(record => record.task === 'IDX-1')?.model, 'changed-by-another-process');
    // `new` creates the folder first and writes its header after the index has seen the folder.
    fs.mkdirSync(path.join(config.stateDir, 'idx-3'));
    await settle(now + 2_000, () => requested.some(request => request.file === path.join(config.stateDir, 'idx-3')));
    const third = seedTask(config, 'IDX-3');
    const later = await settle(now + 3_000, records => records.some(record => record.task === third.task));
    assert.deepEqual(later.map(record => record.task).sort(), ['IDX-1', 'IDX-2', 'IDX-3']);
    assert.ok(requested.every(request => !request.recursive));
  } finally {
    fs.watch = original;
    index.close();
  }
});
