import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { Context } from '../src/core/context.ts';
import { refreshHostHealth } from '../src/core/disk.ts';
import { parseHealthOutput } from '../src/core/host-health.ts';
import { readHostsCache, writeHostsCache } from '../src/core/hosts.ts';
import { readJournal } from '../src/core/journal.ts';
import { commitQueueAdd, describeQueue, planQueueAdd } from '../src/core/queue.ts';
import type { ExecOptions } from '../src/core/runner.ts';
import { splitSpecs } from '../src/core/spec.ts';
import { DiskRunner, FakeTmux, makeConfig, useScratch } from './helpers.ts';

const scratch = useScratch();
const DYLD = 'dyld[5512]: Library not loaded: /opt/homebrew/opt/simdjson/lib/libsimdjson.39.dylib';

it('HOSTTOOLS0343: a host whose node/npm cannot load is degraded with the stderr line, holds starts that need setup, and a CLI that disappears is said once', async () => {
  const root = scratch.sub('tools'), clone = path.join(root, 'app');
  fs.mkdirSync(clone, { recursive: true });
  const config = makeConfig(root, `providers: [claude, codex]\nlimits: {claude: 5, codex: 5}\nworktree_root: ${path.join(root, 'wt')}\nhosts:\n  pc:\n    ssh: owner@fake-pc\n    work_dir: /home/pc-owner/work\n    repos: {app: /home/pc-owner/src/app}\n    providers: [claude]\n    load_threshold: 50\n`);
  let broken = false, npmRuns = 0;
  // 22.12: `brew upgrade` left node linked against a removed libsimdjson; node, npm and every node launcher (claude) abort in dyld.
  class BrewRunner extends DiskRunner {
    override async exec(cmd: string, args: string[], opts: ExecOptions = {}) {
      if (cmd === 'npm') npmRuns++;
      if ((cmd === 'node' || cmd === 'npm') && args[0] === '-v') return broken ? { code: 134, stdout: '', stderr: `${DYLD}\n  Referenced from: /opt/homebrew/Cellar/node/25.2.1/bin/node\n` } : { code: 0, stdout: cmd === 'node' ? 'v25.2.1\n' : '11.6.0\n', stderr: '' };
      if (cmd === 'claude' && args[0] === '--version') return broken ? { code: 134, stdout: '', stderr: `${DYLD}\n` } : { code: 0, stdout: '2.1.353 (Claude Code)\n', stderr: '' };
      if (cmd === 'codex') return { code: 0, stdout: args[0] === '--version' ? 'codex-cli 0.166.0\n' : 'Logged in\n', stderr: '' };
      if (cmd === 'claude' && args[0] === 'auth') return { code: 0, stdout: '{"loggedIn": true}', stderr: '' };
      if (cmd === 'ssh') return { code: 255, stdout: '', stderr: 'ssh: connect to host fake-pc: Connection refused' };
      return super.exec(cmd, args, opts);
    }
  }
  const tmux = new FakeTmux(config.session);
  const runner = new BrewRunner({ dryRun: false, respond: tmux.respond.bind(tmux) });
  const ctx = new Context(runner, config, () => {});
  const sample = async () => { await runner.sleep(61_000); await refreshHostHealth(ctx, true); return readHostsCache(process.env, runner.now())!.hosts.find(h => h.name === 'local')!; };
  const events = () => readJournal(config, -1).filter(e => e.kind === 'host-toolchain').map(e => e.text);

  const healthy = await sample();
  assert.equal(healthy.toolchain?.node, 'v25.2.1');
  assert.equal(healthy.toolchain?.npm, '11.6.0');
  // node -v runs with every capability sample; npm -v (a whole node program) is cached for NPM_CHECK_TTL_MS while node is unchanged.
  assert.equal((await sample()).toolchain?.npm, '11.6.0');
  assert.equal(npmRuns, 1);
  assert.equal(healthy.clis?.[0]?.present, true);
  assert.deepEqual(events(), []);

  broken = true;
  const degraded = await sample();
  assert.equal(degraded.toolchain?.problem, `node -v (exit 134): ${DYLD}`);
  assert.equal(degraded.clis?.[0]?.present, false);
  assert.match(degraded.clis?.[0]?.error ?? '', /libsimdjson\.39\.dylib \(exit 134\)/);
  const said = events();
  assert.equal(said.filter(t => /\[local\] claude: CLI zniknął/.test(t)).length, 1, said.join('\n'));
  assert.match(said.find(t => /CLI zniknął/.test(t))!, /libsimdjson\.39\.dylib/);
  assert.equal(said.filter(t => /\[local\] host zdegradowany: node -v \(exit 134\): dyld/.test(t)).length, 1, said.join('\n'));
  // The next samples of the same broken state say nothing again.
  await sample();
  assert.deepEqual(events(), said);

  // New starts that need a setup wait for the host instead of failing their setups one by one; a read-only start does not need node.
  const specs = `---\ntask: SETUP-1\nagent: claude\nrepos: [{path: ${clone}, branch: setup-1, setup: ["npm ci"]}]\n---\nGo.\n---\ntask: READ-1\nagent: claude\nread_only: true\nrepos: [{path: ${clone}}]\n---\nLook.`;
  const entries = await commitQueueAdd(ctx, (await planQueueAdd(ctx, splitSpecs(specs))).items);
  const view = (task: string) => describeQueue(config, entries, [], [], runner.now()).find(v => v.entry.task === task)!;
  assert.equal(view('SETUP-1').condition.kind, 'hold', JSON.stringify(view('SETUP-1').condition));
  assert.match(view('SETUP-1').condition.text, /\[local\] host zdegradowany: node -v \(exit 134\): dyld\[5512\]: Library not loaded: .*libsimdjson\.39\.dylib/);
  assert.equal(view('READ-1').condition.kind, 'ready', JSON.stringify(view('READ-1').condition));

  // A remote sample says the same through its probe script.
  const out = ['==toolchain==', `node 134 ${DYLD}`, `npm 134 ${DYLD}`, '==cli== claude claude', '/opt/homebrew/bin/claude', '', '==auth== claude', 'in', '==clierr== claude', `134 ${DYLD}`].join('\n');
  const parsed = parseHealthOutput('pc', out, 5, new Date(runner.now()).toISOString());
  assert.equal(parsed.toolchain?.problem, `node -v (exit 134): ${DYLD}`);
  assert.deepEqual(parsed.clis?.map(c => [c.present, c.error]), [[false, `${DYLD} (exit 134)`]]);

  broken = false;
  await sample();
  assert.equal(view('SETUP-1').condition.kind, 'ready', JSON.stringify(view('SETUP-1').condition));
  assert.ok(events().some(t => /\[local\] node\/npm znowu działają/.test(t)));

  // The PC sampled degraded: a start ordered there waits with the PC's stderr line (its own project setup runs on the PC).
  const at = new Date(runner.now()).toISOString();
  const local = readHostsCache(process.env, runner.now())!.hosts.filter(h => h.name === 'local');
  await writeHostsCache(runner, [...local, { ...parsed, state: 'reachable', capabilitiesAt: at }]);
  const onPc = await commitQueueAdd(ctx, (await planQueueAdd(ctx, splitSpecs(`---\ntask: PC-SETUP-1\nhost: pc\nagent: claude\nrepos: [{path: ${clone}, branch: pc-setup-1}]\n---\nGo.`))).items);
  const pcView = describeQueue(config, onPc, [], [], runner.now())[0]!;
  assert.equal(pcView.condition.kind, 'hold', JSON.stringify(pcView.condition));
  assert.match(pcView.condition.text, /\[pc\] host zdegradowany: node -v \(exit 134\): dyld/);
});
