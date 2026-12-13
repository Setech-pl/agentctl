import assert from 'node:assert/strict';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

/*
 * LOADBUDGET0330 (release gate, live-production-0174): with `watch.interval: 1` the publication sweep gets interval * 750 ms. A sweep
 * that needed a little longer was cut every tick, each cut counted as a stage timeout, and after six of them the watch declared itself
 * overloaded and held every new local start indefinitely on an idle host. Only a budget of at least OVERLOAD_MIN_BUDGET_MS is a load signal.
 */
const scratch = useScratch();

it('LOADBUDGET0330: steps cut by a short interval-derived budget never make the watch overloaded; timeouts of a real budget still do', async () => {
  const { WatchMemory } = await import('../src/core/watch.ts');
  const { OVERLOAD_TIMEOUTS } = await import('../src/core/watch-load.ts');
  const config = makeConfig(scratch.sub('loadbudget0330'), 'watch: {interval: 1}\n');
  const runner = new DiskRunner({ dryRun: false, respond: new FakeTmux().respond });
  const ctx = new Context(runner, config, () => {});
  const log = path.join(config.stateDir, 'agentctl-watch.log');
  // The budget expires at once: the step itself never settles, like a sweep that is still running when its budget ends.
  const stepClock = { now: () => runner.now(), schedule(fn: () => void) { queueMicrotask(fn); return () => {}; } };
  const cut = async (memory: InstanceType<typeof WatchMemory>, name: string, budget: number) => {
    let settle = () => {};
    const result = await memory.steps.run(ctx, log, name, () => new Promise<void>(resolve => { settle = resolve; }), stepClock, budget);
    settle();
    await new Promise(resolve => setImmediate(resolve));
    return result;
  };

  const short = new WatchMemory();
  for (let i = 0; i < OVERLOAD_TIMEOUTS * 3; i++) {
    await cut(short, 'snapshot publication cycle', config.watch.interval * 750);
    await cut(short, 'snapshot write', config.watch.interval * 250);
  }
  assert.equal(short.load.beginTick(runner.now()), undefined);
  assert.equal(short.load.summary(runner.now()), undefined);

  const real = new WatchMemory();
  for (let i = 0; i < OVERLOAD_TIMEOUTS; i++) await cut(real, 'snapshot publication cycle', 11_250);
  assert.equal(real.load.beginTick(runner.now()), 'entered');
});
