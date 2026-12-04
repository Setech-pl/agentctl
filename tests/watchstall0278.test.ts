import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { readJournal } from '../src/core/journal.ts';
import { runWatch } from '../src/core/watch.ts';
import { channelMessages } from '../src/core/wall.ts';
import { DiskRunner, FakeTmux, makeConfig, seedTask, useScratch } from './helpers.ts';

/*
 * WATCHSTALL0278 (prod 0.27.6, 29.11–01.12): a consultation whose post_to channel was gone made stage "consultations" fail on every
 * tick. A stage that fails for 10 minutes counted as stalled, so watch restarted its stage loop every ~10 min and posted the WALL info
 * "Watch wznowił pętlę etapów" at every restart. Only APIs that exist in 0.27.6 are used, so the proof fails on the assertions.
 */
const scratch = useScratch();
const notifier = { notify: async () => {} };
const restarted = (config: ReturnType<typeof makeConfig>) => ({
  journal: readJournal(config).filter(event => event.kind === 'watch-stage-restarted').length,
  wall: channelMessages(config, 'agentctl').filter(item => item.subject.includes('wznowił pętlę')).length,
});

function world(name: string) {
  const root = scratch.sub(name);
  const config = makeConfig(root, 'capacity: {snapshot: false, codex_refresh: false}\n');
  const tmux = new FakeTmux(config.session);
  const runner = new DiskRunner({ dryRun: false, respond: tmux.respond });
  const ctx = new Context(runner, config, () => {});
  return { root, config, tmux, runner, ctx };
}

/** Ten minutes pass after tick `at`: the stall check then sees every stage that has not completed since its first try. */
const tenMinutes = (runner: DiskRunner, at = 1) => (tick: number) => tick === at ? runner.sleep(600_001) : undefined;

describe('WATCHSTALL0278: a held consultation is not a stalled stage; one notice per stall incident', () => {
  it('WATCHSTALL0278: a consultation that cannot post finishes the stage, is said once and does not restart the loop', async () => {
    const { root, config, runner, ctx } = world('held');
    const order = { agent: 'claude', model: 'opus', effort: 'high' };
    const report = path.join(root, 'consult', 'NC-GONE.md');
    const state = {
      version: 1, seed: 's', labels: ['A'], context: '', phase: 'done', round: 1, rounds: [{ tasks: ['CONSULT-NC-GONE-R1-A'] }],
      findings: [], synthesisTask: 'CONSULT-NC-GONE-SYN', summary: 'GO',
      spec: { id: 'NC-GONE', question: 'Q?', context: [], panel: [order], rounds: 1, synthesis: order, cohort: 'consult-nc-gone', report, repos: [], postTo: 'shared:gone' },
    };
    const dir = path.join(path.dirname(config.path), 'consult');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'NC-GONE.json'), JSON.stringify(state));
    await runWatch(ctx, notifier, {
      maxTicks: 3, insideTmux: false, onTick: tenMinutes(runner, 2),
      onStall: () => { throw Error('supervisor restart requested'); },
    });
    assert.deepEqual(restarted(config), { journal: 0, wall: 0 });
    const held = readJournal(config).filter(event => event.kind === 'consult' && event.text.startsWith('CONSULT held: '));
    assert.equal(held.length, 1, JSON.stringify(readJournal(config)));
    assert.match(held[0]!.text, /shared:gone/);
  });

  it('WATCHSTALL0278: a stall that outlives the supervisor restart tells the owner once; a new incident after recovery tells again', async () => {
    const { config, tmux, runner, ctx } = world('incident');
    const pane = tmux.add('stalled-pane', 'Working (esc to interrupt)');
    seedTask(config, 'STALLED-PANE', { windowId: pane.id });
    const execute = runner.exec.bind(runner);
    let broken = true;
    runner.exec = (cmd, args, opts) => broken && cmd === 'tmux' && args.includes('capture-pane') && args.includes(pane.id)
      ? Promise.reject(Error('fixture tmux IPC unavailable')) : execute(cmd, args, opts);
    // Each run is one watcher process: the supervisor starts a new one after the restart request.
    const stalledRun = () => assert.rejects(runWatch(ctx, notifier, {
      maxTicks: 2, insideTmux: false, onTick: tenMinutes(runner),
      onStall: () => { throw Error('supervisor restart requested'); },
    }), /supervisor restart requested/);
    await stalledRun();
    await stalledRun();
    await stalledRun();
    assert.deepEqual(restarted(config), { journal: 1, wall: 1 });
    broken = false;
    await runWatch(ctx, notifier, { maxTicks: 1, insideTmux: false });
    broken = true;
    await stalledRun();
    // WALLNOISE0279: the new incident is journaled; the same stalled stage again within a day is not posted to WALL again.
    assert.deepEqual(restarted(config), { journal: 2, wall: 1 });
  });

  it('WALLNOISE0279: a stage that stalls, recovers and stalls again is an event each time but one WALL note a day', async () => {
    const { config, tmux, runner, ctx } = world('noise');
    const pane = tmux.add('noisy-pane', 'Working (esc to interrupt)');
    seedTask(config, 'NOISY-PANE', { windowId: pane.id });
    const execute = runner.exec.bind(runner);
    let broken = true;
    runner.exec = (cmd, args, opts) => broken && cmd === 'tmux' && args.includes('capture-pane') && args.includes(pane.id)
      ? Promise.reject(Error('fixture tmux IPC unavailable')) : execute(cmd, args, opts);
    const cycle = async () => {
      broken = true;
      await assert.rejects(runWatch(ctx, notifier, { maxTicks: 2, insideTmux: false, onTick: tenMinutes(runner), onStall: () => { throw Error('supervisor restart requested'); } }), /supervisor restart requested/);
      broken = false;
      await runWatch(ctx, notifier, { maxTicks: 1, insideTmux: false });
    };
    for (let i = 0; i < 4; i++) await cycle();
    assert.deepEqual(restarted(config), { journal: 4, wall: 1 }, 'four incidents of the same stage: four events, one WALL note');
    await runner.sleep(24 * 3600_000);
    await cycle();
    assert.deepEqual(restarted(config), { journal: 5, wall: 2 }, 'a day later the same incident is posted again');
  });
});
