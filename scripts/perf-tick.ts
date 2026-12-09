/**
 * PERF0306: profile one cold and N warm watch ticks on a production-shaped fixture: ≈120 current task records, 2500 archived ones,
 * 25 tmux windows of which 20 are idle. No inference, no network.
 *
 * --real (default): a private tmux server (-L socket in the task cache) with real windows, a real Git repository with one worktree per
 * live task and the RealRunner, so watch takes its production path (maintenance children for status, reports, snapshot and disk).
 * --fake: CanaryRunner's in-memory tmux and Git in one process (the in-process tick path).
 *
 * Every Node process (watch and its maintenance children) is instrumented by scripts/perf-preload.mjs: file reads with their identity
 * (inode, mtime, size), child processes and sync fs calls. A "re-read" is a read of a file whose identity this run has already read.
 *
 *   AGENTCTL_LIVE_CACHE=/abs/dir node --experimental-strip-types scripts/perf-tick.ts [--fake] [--ticks 6] [--json out.json]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCanaryWorld, seedCanaryRecord, type CanaryWorld } from '../src/core/canary.ts';
import { Context } from '../src/core/context.ts';
import { RealRunner } from '../src/core/runner.ts';
import type { TaskRecord } from '../src/core/taskstore.ts';
import { runWatch } from '../src/core/watch.ts';
import { liveCacheRoot } from './live-cache.ts';

export interface TickProfile {
  tick: number;
  wallMs: number;
  stages: Record<string, number>;
  children: number;
  commands: Record<string, number>;
  fileReads: number;
  headerReads: number;
  rereads: number;
  rereadFiles: Record<string, number>;
  sync: number;
  syncCalls: Record<string, number>;
}

export const PERF_FIXTURE = {current: 120, archived: 2500, windows: 25, idle: 20};
const PRELOAD = fileURLToPath(new URL('./perf-preload.mjs', import.meta.url));
type Event = {t: 'read'; f: string; id: string; s?: string} | {t: 'child'; c: string; a: string; s?: string} | {t: 'sync'; m: string; s?: string};

const quiet = <T>(work: () => T): T => {
  const hook = (globalThis as {__perfQuiet?: (work: () => T) => T}).__perfQuiet;
  return hook ? hook(work) : work();
};

function fixtureRecord(world: CanaryWorld, i: number, prefix: string): TaskRecord {
  const task = `${prefix}-${i}`, window = task.toLowerCase();
  return {task, window, session: world.config.session, agent: 'claude', model: 'opus', effort: 'high',
    started: new Date(Date.UTC(2026, 10, 25, 12)).toISOString(), requested: {agent: 'claude', model: 'opus', effort: 'high'},
    env: {}, links: [], repos: [], report: path.join(world.config.cache, window, 'report.md')};
}

/** Seed task records; `live(record, i, idle)` creates the window and the worktree of a live task. */
export function seedPerfFixture(world: CanaryWorld, live: (record: TaskRecord, idle: boolean) => void, shape = PERF_FIXTURE): void {
  for (let i = 0; i < shape.current; i++) {
    const record = fixtureRecord(world, i, 'PERF');
    if (i < shape.windows) live(record, i < shape.idle);
    else if (i % 3 === 0) record.cancelled = true;
    else record.closed = true;
    seedCanaryRecord(world, record, false, i >= shape.windows && i % 2 === 0 ? 'PASS' : undefined);
  }
  for (let i = 0; i < shape.archived; i++) {
    const record = fixtureRecord(world, i, 'HIST');
    record.closed = true;
    seedCanaryRecord(world, record, true, i % 4 === 0 ? 'PASS' : undefined);
  }
}

function realWorld(world: CanaryWorld, root: string): {ctx: Context; stop: () => void} {
  const socket = `perf306-${process.pid}`;
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], {encoding: 'utf8'}).trim();
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']});
  world.config.tmux = {socket};
  fs.rmSync(path.join(world.repo, '.git'), {recursive: true, force: true});
  git(world.repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(world.repo, 'README'), 'perf fixture\n');
  git(world.repo, 'add', '.');
  git(world.repo, '-c', 'user.name=perf', '-c', 'user.email=perf@invalid', 'commit', '-qm', 'fixture');
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', world.config.session, '-n', 'watch', '-x', '200', '-y', '50');
  seedPerfFixture(world, (record, idle) => {
    const worktree = path.join(world.volume, record.window);
    git(world.repo, 'worktree', 'add', '-q', '--detach', worktree);
    record.repos.push({path: world.repo, worktree, worktreeMount: world.volume});
    const screen = idle ? '❯ ' : 'Working (esc to interrupt)';
    record.windowId = tmux('new-window', '-d', '-P', '-F', '#{window_id}', '-t', `=${world.config.session}:`, '-n', record.window,
      `printf '%s' '${screen}'; exec sleep 86400`);
  });
  const runner = new RealRunner();
  const exec = runner.exec.bind(runner);
  // Name each maintenance child by its job kind.
  runner.exec = (cmd, args, opts) => {
    if (cmd === process.execPath && opts?.input) {
      try { (globalThis as {__perfFake?: (cmd: string, args: string[]) => void}).__perfFake?.('job', [JSON.parse(String(opts.input)).job.kind]); } catch { /* not a job */ }
    }
    return exec(cmd, args, opts);
  };
  const ctx = new Context(runner, world.config, () => {});
  ctx.fetch = world.ctx.fetch;
  return {ctx, stop: () => { spawnSync('tmux', ['-L', socket, 'kill-server'], {stdio: 'ignore'}); }};
}

function fakeWorld(world: CanaryWorld): Context {
  quiet(() => seedPerfFixture(world, (record, idle) => {
    record.windowId = world.runner.addPane(record.window, 'claude', idle ? '❯ ' : 'Working (esc to interrupt)').id;
    const worktree = path.join(world.runner.root, `wt-${record.window}`);
    world.runner.addWorktree(world.repo, worktree);
    record.repos.push({path: world.repo, worktree});
  }));
  const source = world.runner;
  // CanaryRunner is a RealRunner: a plain runner keeps watch in this process, where the in-memory panes live.
  const ctx = new Context({
    dryRun: false, exec: (cmd: string, args: string[], opts?: object) => {
      (globalThis as {__perfFake?: (cmd: string, args: string[]) => void}).__perfFake?.(cmd, args);
      return source.exec(cmd, args, opts);
    },
    mkdir: source.mkdir.bind(source), writeFile: source.writeFile.bind(source), appendFile: source.appendFile.bind(source),
    copyFile: source.copyFile.bind(source), rename: source.rename.bind(source), remove: source.remove.bind(source),
    symlink: source.symlink.bind(source), sleep: source.sleep.bind(source), now: source.now.bind(source), note: source.note.bind(source),
  } as never, world.config, () => {});
  ctx.fetch = world.ctx.fetch;
  return ctx;
}

export async function profileTicks(root: string, opts: {ticks?: number; real?: boolean} = {}): Promise<TickProfile[]> {
  const events = process.env.AGENTCTL_PERF_DIR;
  if (!events) throw Error('perf-tick runs with scripts/perf-preload.mjs and AGENTCTL_PERF_DIR');
  fs.mkdirSync(root, {recursive: true});
  const world = createCanaryWorld(root, () => {});
  world.config.watch.interval = 1;
  const fake: Record<string, number> = {};
  (globalThis as {__perfFake?: (cmd: string, args: string[]) => void}).__perfFake = (cmd, args) => {
    const key = `${cmd} ${args.find(a => !a.startsWith('-') && !a.startsWith('perf306')) ?? ''}`;
    fake[key] = (fake[key] ?? 0) + 1;
  };
  let stop = () => {};
  let ctx: Context;
  if (opts.real === false) ctx = fakeWorld(world);
  else ({ctx, stop} = quiet(() => realWorld(world, root)));
  const seen = new Map<string, string>();
  const collect = (): Event[] => {
    (globalThis as {__perfFlush?: () => void}).__perfFlush?.();
    const all: Event[] = [];
    for (const name of fs.readdirSync(events)) {
      const file = path.join(events, name);
      const text = fs.readFileSync(file, 'utf8');
      fs.truncateSync(file, 0);
      for (const line of text.split('\n')) if (line) all.push(JSON.parse(line));
    }
    return all;
  };
  quiet(() => collect());
  const stages: Record<string, number> = {};
  const profiles: TickProfile[] = [];
  try {
    await runWatch(ctx, {notify: async () => {}}, {
      insideTmux: false, backgroundStarts: true, maxTicks: opts.ticks ?? 6,
      observeStep: async (stage, work) => {
        const start = performance.now();
        try { return await work(); } finally { stages[stage] = (stages[stage] ?? 0) + Math.round(performance.now() - start); }
      },
      async onTick(tick, _memory, elapsedMs) {
        if (process.env.PERF_CPU) fs.appendFileSync(path.join(process.env.PERF_CPU, 'ticks.txt'), `${tick} ${process.hrtime.bigint() / 1000n}\n`);
        const profile: TickProfile = {tick, wallMs: Math.round(elapsedMs), stages: {...stages}, children: 0, commands: {...fake},
          fileReads: 0, headerReads: 0, rereads: 0, rereadFiles: {}, sync: 0, syncCalls: {}};
        for (const key of Object.keys(stages)) delete stages[key];
        for (const key of Object.keys(fake)) delete fake[key];
        profile.children += Object.entries(profile.commands).filter(([key]) => !key.startsWith('job ')).reduce((a, [, b]) => a + b, 0);
        quiet(() => {
          for (const event of collect()) {
            if (event.t === 'child') {
              profile.children++;
              const key = `${event.c} ${event.a.startsWith('perf306') ? '' : event.a}${event.s ? ` @${event.s}` : ''}`.trim();
              profile.commands[key] = (profile.commands[key] ?? 0) + 1;
            } else if (event.t === 'sync') {
              profile.sync++;
              const key = `${event.m}${event.s ? ` @${event.s}` : ''}`;
              profile.syncCalls[key] = (profile.syncCalls[key] ?? 0) + 1;
            } else {
              profile.fileReads++;
              if (path.basename(event.f) === 'TASK.md') profile.headerReads++;
              if (event.id && seen.get(event.f) === event.id) {
                profile.rereads++;
                const key = `${path.basename(event.f)}${event.s ? ` @${event.s}` : ''}`;
                profile.rereadFiles[key] = (profile.rereadFiles[key] ?? 0) + 1;
              }
              if (event.id) seen.set(event.f, event.id);
            }
          }
        });
        profiles.push(profile);
      },
    });
    return profiles;
  } finally { stop(); }
}

export function formatProfiles(profiles: TickProfile[], detail = 8): string[] {
  const lines: string[] = [];
  const top = (record: Record<string, number>, n = detail) => Object.entries(record).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k}=${v}`).join(', ');
  for (const p of profiles) {
    lines.push(`tick ${p.tick} ${p.tick === 1 ? 'cold' : 'warm'} wall=${p.wallMs}ms children=${p.children} reads=${p.fileReads} headers=${p.headerReads} rereads=${p.rereads} sync=${p.sync}`);
    lines.push(`  stages: ${top(p.stages, 6)}`);
    lines.push(`  commands: ${top(p.commands)}`);
    if (p.rereads) lines.push(`  rereads: ${top(p.rereadFiles)}`);
    lines.push(`  sync: ${top(p.syncCalls, process.env.PERF_STACKS ? 20 : 6)}`);
  }
  return lines;
}

async function main() {
  const root = liveCacheRoot(process.env.AGENTCTL_LIVE_CACHE);
  const args = process.argv.slice(2);
  if (!process.env.AGENTCTL_PERF_DIR) {
    const dir = fs.mkdtempSync(path.join(root, 'perf-events-'));
    const cpu = process.env.PERF_CPU ? ['--cpu-prof', '--cpu-prof-dir', process.env.PERF_CPU] : [];
    const result = spawnSync(process.execPath, [...cpu, '--experimental-strip-types', '--no-warnings', '--import', pathToFileURL(PRELOAD).href, process.argv[1]!, ...args], {
      stdio: 'inherit',
      env: {...process.env, AGENTCTL_PERF_DIR: dir, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(PRELOAD).href}${process.env.PERF_CPU_CHILD ? ` --cpu-prof --cpu-prof-dir=${process.env.PERF_CPU_CHILD}` : ''}`.trim()},
    });
    process.exitCode = result.status ?? 1;
    return;
  }
  const ticks = Number(args[args.indexOf('--ticks') + 1]) || 6;
  const work = fs.mkdtempSync(path.join(root, 'perf-'));
  const profiles = await profileTicks(work, {ticks, real: !args.includes('--fake')});
  for (const line of formatProfiles(profiles, process.env.PERF_STACKS ? 25 : 8)) console.log(line);
  const json = args.indexOf('--json');
  if (json >= 0) fs.writeFileSync(args[json + 1]!, JSON.stringify({fixture: PERF_FIXTURE, mode: args.includes('--fake') ? 'fake' : 'real', profiles}, null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
