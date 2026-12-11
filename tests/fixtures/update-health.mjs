import fs from 'node:fs';
import path from 'node:path';

const dir = import.meta.dirname;
const options = JSON.parse(fs.readFileSync(path.join(dir, 'health-options.json'), 'utf8'));
const log = (line) => fs.appendFileSync(path.join(dir, 'calls.log'), line + '\n');

let elapsed = 0;
const launch = fs.statSync(path.join(dir, 'watch-launched')).mtimeMs;
const started = Math.ceil(launch) + (options.slowRestart ? 200_000 : 0);

export function loadGlobalConfig() {
  log('agentctl upgrade-health fixture');
  if (options.mutateConfig) fs.writeFileSync(path.join(dir, 'home/.agentctl/config.yaml'), 'changed by candidate\n');
  return {};
}
export class Context {
  constructor(runner, config) { Object.assign(this, {runner, config}); }
}
export class RealRunner {
  now() { return started + elapsed; }
  async sleep(ms) { elapsed += ms; }
}

export const packageVersion = () => '0.27.2';
export const watchSnapshotPath = () => path.join(dir, 'watch-snapshot.json');
export const watchHealth = () => ({restart: options.watchVerdict === 'dead'});

export function readWatchProgress() {
  const age = options.advancing ? Math.floor(elapsed / 30_000) * 30_000 : 0;
  const healthy = !options.healthRc && (!options.advancing || elapsed >= 210_000);
  fs.writeFileSync(watchSnapshotPath(), JSON.stringify({
    version: 1, at: options.watchVerdict === 'stale' ? Math.ceil(launch) : started + elapsed, rows: [], capacity: {disk: {}},
    ...(healthy ? {} : {degraded: 'watch snapshot stale'}),
  }));
  fs.writeFileSync(path.join(dir, 'health-elapsed'), String(elapsed));
  return {version: packageVersion(), pid: process.pid, tick: 2 + age / 30_000,
    startedAt: Math.ceil(launch), at: started + age};
}

export const canaryCacheDir = () => dir;
export const MCP_HEALTH_READS = [['status', {}], ['queue_list', {}]];
export async function canaryRead(_deps, tool) { log('canary ' + tool); return {text: '[]', ms: 1}; }
export async function renderCanaryHeader() { log('canary board'); }
export async function runIsolatedCanary(_root, _out, check) {
  await check({ctx: {}, order: () => '', runner: {now: () => started + elapsed, launches: new Set(['upgrade-noop'])}});
  log('canary admission');
}
export async function saveEntry() {}
export async function queueViews() { return [{condition: {kind: 'ready'}}]; }
export async function queueTick() {}
export class QueueMemory { async idle() {} }
