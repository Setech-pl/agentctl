import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { provider } from '../src/core/providers/registry.ts';
import { resolveSpec } from '../src/core/spec.ts';
import { classifyScreen } from '../src/core/state.ts';
import { inspectField, pasteImage } from '../src/core/input-field.ts';
import { screenMetadata } from '../src/core/tmux.ts';
import { queueSignShown } from '../src/core/prompt-delivery.ts';
import { buildAgentArgv, buildResumeArgv } from '../src/core/agents.ts';
import { launchEnvironment } from '../src/core/safety.ts';
import { agy, agyModelProblem, parseAgyModels, readAgyModels, agyEvents, agyLaunchArgs } from '../src/core/providers/agy.ts';
import { agyUserMessages, agyLogConversations, agySessions, agyTranscript, feedAgyLine, parseAgyLog, parseAgyUsage, agyModelsFile, readAgySnapshot, agyUsage } from '../src/core/providers/agy-usage.ts';
import { emptyStats } from '../src/core/usage-parse.ts';
import { modelLabel } from '../src/core/providers/model-label.ts';
import { RecordingRunner } from '../src/core/runner.ts';
import { readTaskSessions } from '../src/core/usage.ts';
import { makeConfig, makeContext, seedTask, useScratch } from './helpers.ts';

const scratch = useScratch();
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'agy');
/** Real agy 1.5.24 output, one file per capture: `<name>.1.5.24.<ext>` (the CLI version is part of every fixture name). */
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, fs.readdirSync(FIXTURES).find(f => f.startsWith(`${name}.1.5.24.`))!), 'utf8');
const YAML_AGY = 'providers: [claude, codex, agy]\ncapacity: {snapshot: false, codex_refresh: false}\n';

function world(name: string, extra = '') {
  const root = scratch.sub(name);
  const config = makeConfig(root, `${YAML_AGY}${extra}`);
  return { root, config };
}
function spec(config: ReturnType<typeof makeConfig>, root: string, header: Record<string, unknown>) {
  return resolveSpec({ index: 1, header: { agent: 'agy', repos: [{ path: root, worktree: `${root}/wt` }], ...header }, prompt: 'Do it.' }, { config });
}
function cacheModels(config: ReturnType<typeof makeConfig>, ids: string[]) {
  fs.mkdirSync(path.dirname(agyModelsFile(config)), { recursive: true });
  fs.writeFileSync(agyModelsFile(config), JSON.stringify({ at: Date.now(), version: '1.5.24', models: ids.map(id => ({ id, name: id })) }));
}

describe('agy screens (real agy 1.5.24 captures)', () => {
  const settings = agy.defaultSettings();
  it('classifies trust, idle, working, approval and a queued busy prompt', () => {
    assert.equal(classifyScreen(fixture('trust'), settings), 'needs-trust');
    assert.equal(classifyScreen(fixture('ready-first'), settings), 'idle');
    assert.equal(classifyScreen(fixture('idle-after-turn'), settings), 'idle');
    assert.equal(classifyScreen(fixture('resumed'), settings), 'idle');
    for (const name of ['working-generating', 'working-editing', 'working-plain', 'busy-queued']) assert.equal(classifyScreen(fixture(name), settings), 'working', name);
    assert.equal(classifyScreen(fixture('approval-shell'), settings), 'needs-input');
    assert.equal(classifyScreen(fixture('interrupted'), settings), 'idle');
    // The spinner line may carry the elapsed time (live 2026-12-04: "⣽  Automated pipelines and multi-agent systems leverage isolated worktree... 19s").
    const spinner = new RegExp(settings.workingPattern, 'im');
    assert.ok(spinner.test('⣽  Automated pipelines and multi-agent systems leverage isolated worktree... 19s'));
    assert.ok(!spinner.test('  Automated pipelines and multi-agent systems leverage isolated worktrees to...'));
  });
  it('reads the ready line and the delivery evidence', () => {
    const ready = new RegExp(settings.readyPattern, 'im'), delivered = new RegExp(settings.deliveryPattern, 'im');
    assert.ok(ready.test(fixture('ready-first')));
    assert.ok(!ready.test(fixture('trust')));
    assert.ok(!ready.test(fixture('approval-shell')));
    assert.ok(delivered.test(fixture('working-generating')));
    assert.ok(delivered.test(fixture('idle-after-turn')));
    assert.ok(!delivered.test(fixture('ready-first')));
  });
  it('reads the composer: the accept-edits placeholder is no draft, a returned queued message is', () => {
    assert.deepEqual(inspectField(fixture('ready-first'), 'agy').area, []);
    assert.equal(screenMetadata(fixture('ready-first')).draft_input, null);
    assert.equal(screenMetadata(fixture('interrupted')).draft_input, 'also add a title');
    assert.deepEqual(inspectField(fixture('idle-after-turn'), 'agy').area, []);
  });
  it('recognises its own long paste in the scrolled composer ("> ↑ 21 more lines" + the wrapped tail), and nothing else', () => {
    const screen = fixture('paste-long'), prompt = fs.readFileSync(path.join(FIXTURES, 'paste-long.prompt.txt'), 'utf8');
    const field = inspectField(screen, 'agy');
    assert.equal(field.readable, true);
    assert.match(field.area[0] ?? '', /^> ↑ 21 more lines$/);
    assert.equal(pasteImage(field.area, prompt, 'agy'), true);
    assert.equal(pasteImage(field.area, prompt.replace('never executes actions', 'executes actions'), 'agy'), false, 'a changed tail is not our paste');
    assert.equal(pasteImage(field.area, `${prompt}\nOne more line.`, 'agy'), false, 'the shown rows must be the end of the paste');
  });
  it('sees the queue sign of a prompt sent while agy works', () => {
    assert.equal(queueSignShown('agy', fixture('busy-queued')), true);
    assert.equal(queueSignShown('agy', fixture('working-plain')), false);
  });
  it('keeps the agy chrome out of the last line', () => {
    const footer = settings.footerPatterns.map(p => new RegExp(p, 'im'));
    for (const line of ['? for shortcuts', 'esc to cancel', '  Press up to edit queued messages', '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)']) assert.ok(footer.some(f => f.test(line)), line);
  });
  it('limit and overload texts from the agy changelog', () => {
    assert.equal(classifyScreen('  ⎿  You have exhausted your quota on this model.\n? for shortcuts', settings), 'limited');
    assert.equal(classifyScreen('● Model unavailable (attempt 2/10), retrying in 12s\n? for shortcuts', settings), 'overloaded');
  });
});

describe('agy launch', () => {
  it('starts in accept-edits with the effort in the model ID, never bypass or auto', () => {
    const settings = agy.defaultSettings();
    assert.deepEqual(buildAgentArgv({ agent: 'agy', model: 'gemini-4-hydrogen', effort: 'high' }, settings), ['agy', '--mode=accept-edits', '--model', 'gemini-4-hydrogen-high']);
    assert.deepEqual(buildResumeArgv({ agent: 'agy', model: 'gemini-4-hydrogen', effort: 'medium' }, settings, [], '127bc252-503a-4ee2-bca9-37913df0771f'), ['agy', '--conversation=127bc252-503a-4ee2-bca9-37913df0771f', '--mode=accept-edits', '--model', 'gemini-4-hydrogen-medium']);
    assert.deepEqual(buildResumeArgv({ agent: 'agy', model: 'gemini-4-hydrogen', effort: 'low' }, settings).slice(0, 2), ['agy', '--continue']);
    for (const flags of [['--dangerously-skip-permissions'], ['--mode=auto'], ['--mode', 'auto'], ['-p'], ['update'], ['--settings', '{}']]) {
      assert.throws(() => buildAgentArgv({ agent: 'agy', model: 'gemini-4-hydrogen', effort: 'high' }, { ...settings, flags }), /agy/, flags.join(' '));
    }
  });
  it('adds the report folder to the agy workspace (no "outside workspace" approval for the report)', () => {
    assert.deepEqual(agyLaunchArgs('agy', '/cache/agy-smoke-2/AGY-SMOKE-2.md'), ['--add-dir', '/cache/agy-smoke-2']);
    assert.deepEqual(agyLaunchArgs('codex', '/cache/x/X.md'), []);
    const settings = agy.defaultSettings();
    assert.equal(classifyScreen(fixture('approval-outside-workspace'), settings), 'needs-input');
  });
  it('blocks the self-update in the task window and refuses remote hosts', () => {
    const { config } = world('launch-env');
    const env = launchEnvironment(config, { agent: 'agy', task: 'AGY-1', model: 'gemini-4-hydrogen', effort: 'high' }, {});
    assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, '1');
    assert.throws(() => launchEnvironment(config, { agent: 'agy', task: 'AGY-2', model: 'gemini-4-hydrogen', effort: 'high', host: 'box' } as never, {}), /local host/);
    assert.throws(() => makeConfig(scratch.sub('remote-agy'), `${YAML_AGY}hosts:\n  box:\n    ssh: me@box\n    work_dir: /w\n    repos: {r: /w/r}\n    providers: [codex, agy]\n`), /agy runs only on the local host/);
  });
  it('labels Hydrogen like the other providers', () => {
    assert.equal(modelLabel('gemini-4-hydrogen', 'high'), 'H 4 HI');
    assert.equal(provider('agy').resumeLabel('abc'), '--conversation=abc');
  });
  it('counts only interactive agy runs as external sessions', () => {
    assert.equal(agy.isExternalSession(['/Users/x/.local/bin/agy', '--model', 'gemini-4-hydrogen-low']), true);
    for (const t of [['agy', 'usage', '--json'], ['agy', 'models'], ['agy', '-p', 'x']]) assert.equal(agy.isExternalSession(t), false, t.join(' '));
  });
});

describe('agy model matrix', () => {
  it('runs Gemini 4 Hydrogen by class and enforces the matrix', () => {
    const { root, config } = world('matrix');
    const cell = (cls: string) => { const s = spec(config, root, { task: `AGY-${cls.toUpperCase()}`, class: cls }); return `${s.model}/${s.effort}`; };
    for (const cls of ['report', 'simple', 'smoke', 'gate']) assert.equal(cell(cls), 'gemini-4-hydrogen/medium', cls);
    for (const cls of ['feature', 'bugfix', 'merge', 'creative', 'review', 'hard', 'sim', 'visual', 'design', 'visual-compare', 'escalate']) assert.equal(cell(cls), 'gemini-4-hydrogen/high', cls);
    const rewritten = spec(config, root, { task: 'AGY-R', class: 'feature', model: 'gemini-4-hydrogen', effort: 'low' });
    assert.equal(`${rewritten.model}/${rewritten.effort}`, 'gemini-4-hydrogen/high');
  });
  it('runs xhigh only with effort_pin and its reason', () => {
    const { root, config } = world('xhigh');
    const capped = spec(config, root, { task: 'AGY-X1', class: 'escalate', effort: 'xhigh', model_pin: true, pin_reason: 'owner test' });
    assert.equal(capped.effort, 'high');
    const pinned = spec(config, root, { task: 'AGY-X2', class: 'escalate', effort: 'xhigh', model_pin: true, pin_reason: 'owner test', effort_pin: true, effort_pin_reason: 'escalation needs xhigh' });
    assert.equal(pinned.effort, 'xhigh');
  });
  it('refuses a model the CLI does not list, with no fallback', () => {
    const { root, config } = world('unavailable');
    assert.throws(() => spec(config, root, { task: 'AGY-N', model: 'gemini-4-neon', effort: 'high', model_pin: true, pin_reason: 'try' }), /gemini-4-neon-high is not confirmed/);
    cacheModels(config, parseAgyModels(fixture('models')).map(m => m.id));
    assert.throws(() => spec(config, root, { task: 'AGY-N2', model: 'gemini-4-neon', effort: 'high', model_pin: true, pin_reason: 'try' }), /not available in this agy CLI.*no fallback/);
    assert.throws(() => spec(config, root, { task: 'AGY-S', model: 'gemini-4-hydrogen-high', model_pin: true, pin_reason: 'x' }), /without the effort suffix/);
    assert.equal(agyModelProblem(config, 'gemini-4-hydrogen', 'max'), 'agy has no effort "max" (use low, medium, high, xhigh)');
  });
  it('Neon cells take over only when switched on and listed by the CLI', () => {
    const off = world('neon-off', 'providers_config:\n  agy:\n    models: {neon: false}\n');
    cacheModels(off.config, ['gemini-4-hydrogen-high', 'gemini-4-neon-medium', 'gemini-4-neon-high']);
    assert.equal(spec(off.config, off.root, { task: 'AGY-F', class: 'feature' }).model, 'gemini-4-hydrogen');
    const unseen = world('neon-unseen', 'providers_config:\n  agy:\n    models: {neon: true}\n');
    cacheModels(unseen.config, ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high']);
    const kept = spec(unseen.config, unseen.root, { task: 'AGY-F', class: 'feature' });
    assert.equal(kept.model, 'gemini-4-hydrogen');
    assert.ok(kept.warnings?.some(w => /has not seen Gemini 4 Neon/.test(w)) ?? JSON.stringify(kept).includes('has not seen Gemini 4 Neon'));
    const on = world('neon-on', 'providers_config:\n  agy:\n    models: {neon: true}\n');
    cacheModels(on.config, ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-neon-medium', 'gemini-4-neon-high']);
    const cell = (cls: string) => { const s = spec(on.config, on.root, { task: `AGY-${cls.toUpperCase()}`, class: cls }); return `${s.model}/${s.effort}`; };
    assert.equal(cell('feature'), 'gemini-4-neon/medium');
    assert.equal(cell('review'), 'gemini-4-neon/medium');
    assert.equal(cell('hard'), 'gemini-4-neon/high');
    assert.equal(cell('escalate'), 'gemini-4-neon/high');
    assert.equal(cell('bugfix'), 'gemini-4-hydrogen/high');
  });
});

describe('agy config', () => {
  it('limits.agy defaults to 2 and providers_config.agy accepts models.neon', () => {
    const { config } = world('config', 'providers_config:\n  agy:\n    ready_timeout_s: 90\n    models: {neon: true}\nusage:\n  queue_hold: {agy: 85}\n');
    assert.equal(config.limits.agy, 2);
    assert.equal(config.providersConfig?.agy?.models?.neon, true);
    assert.equal(config.providersConfig?.agy?.readyTimeoutS, 90);
    assert.throws(() => makeConfig(scratch.sub('bad'), `${YAML_AGY}providers_config:\n  agy:\n    models: {neon: yes-please}\n`), /models.neon must be true or false/);
    assert.throws(() => makeConfig(scratch.sub('bad2'), `${YAML_AGY}providers_config:\n  agy:\n    command: other\n`), /command/);
  });
});

describe('agy usage and sessions', () => {
  it('parses agy models, agy usage --json and a process log', () => {
    assert.deepEqual(parseAgyModels(fixture('models')).map(m => m.id), ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low']);
    const plan = parseAgyUsage(fixture('usage'), 1_000);
    assert.equal(plan?.windows.length, 1);
    assert.equal(plan?.windows[0]?.kind, 'week');
    assert.ok(plan!.windows[0]!.usedPercent >= 0 && plan!.windows[0]!.usedPercent <= 100);
    assert.equal(parseAgyUsage(fixture('usage-not-signed-in'), 1_000), undefined);
    const log = parseAgyLog(fixture('cli-log'));
    assert.deepEqual(log.workspaces, ['/Users/owner/Projects/cache-dev/scratch']);
    assert.deepEqual(log.conversations, ['127bc252-503a-4ee2-bca9-37913df0771f']);
    assert.ok(log.models.includes('gemini-4-hydrogen-medium'));
  });
  it('reads the user messages of an agy transcript (follow-up delivery is confirmed by them)', () => {
    const rows = agyUserMessages(fixture('transcript'));
    assert.deepEqual(rows.map(r => r.text), ['Create a file hello.txt containing the word hi. Then run the shell command: ls -la', 'Write a 600-word essay about tmux into essay.md']);
    assert.equal(rows[0]!.at, Date.parse('2026-12-04T13:00:44Z'));
  });
  it('counts transcript tokens per model and observes the model and effort', () => {
    const stats = emptyStats('agy');
    for (const line of fixture('transcript').split('\n')) feedAgyLine(stats, line);
    const total = Object.values(stats.buckets).reduce((a, t) => ({ input: a.input + t.input, output: a.output + t.output, cacheRead: a.cacheRead + t.cacheRead }), { input: 0, output: 0, cacheRead: 0 });
    assert.deepEqual(total, { input: 9894 + 2256 + 2292, output: 184 + 48 + 249, cacheRead: 7845 + 8052 });
    assert.deepEqual(Object.keys(stats.buckets).map(k => k.split('|')[1]), ['gemini-4-hydrogen']);
    assert.equal(stats.observed?.model, 'gemini-4-hydrogen');
    assert.equal(stats.observed?.effort, 'low');
  });
  it('binds the conversation of a task window from the agy process log and records it for resume', async () => {
    const { root, config } = world('sessions', `usage:\n  agy_dir: ${path.join(scratch.dir, 'sessions', 'agy-home')}\n`);
    const home = path.join(root, 'agy-home'), worktree = `${root}/wt`;
    fs.mkdirSync(path.join(home, 'log'), { recursive: true });
    fs.writeFileSync(path.join(home, 'log', 'cli-20261204_140026.log'), fixture('cli-log').replaceAll('/Users/owner/Projects/cache-dev/scratch', worktree));
    fs.writeFileSync(path.join(home, 'log', 'cli-20261204_140100.log'), 'I1204 server.go:315] Creating CLI server backend: product=antigravity workspaceDirs=[/elsewhere]\nI1204 Created conversation 99999999-0000-0000-0000-000000000000\n');
    const id = '127bc252-503a-4ee2-bca9-37913df0771f';
    fs.mkdirSync(path.dirname(agyTranscript(home, id)), { recursive: true });
    fs.writeFileSync(agyTranscript(home, id), fixture('transcript'));
    const since = Date.now() - 3_600_000;
    assert.deepEqual(agyLogConversations(home, [worktree], since).map(c => c.id), [id]);
    assert.deepEqual(agyLogConversations(home, [worktree], Date.now() + 3_600_000), [], 'logs older than the task are not read');
    assert.deepEqual(agySessions(home, { started: new Date(since).toISOString() }, [worktree], []).map(c => c.file), [agyTranscript(home, id)]);
    assert.equal(agyUsage.home(config), home);
    const record = seedTask(config, 'AGY-S1', { agent: 'agy', started: new Date(since).toISOString(), repos: [{ path: root, worktree }] } as never);
    const { ctx } = makeContext(config, { dryRun: false });
    await agyEvents.poll!(ctx, record);
    assert.deepEqual(readTaskSessions(config, record.window).agy, [{ id }]);
  });
  it('doctor reads agy models and usage (no model turn), caches the list and checks the matrix cells', async () => {
    const { config } = world('doctor');
    const runner = new RecordingRunner({
      dryRun: false,
      respond: (cmd, args) => {
        if (cmd !== 'agy') return undefined;
        if (args[0] === '--version') return { code: 0, stdout: '1.5.24\n' };
        if (args[0] === 'models') return { code: 0, stdout: `Fetching available models...\n${fixture('models')}` };
        if (args[0] === 'usage') return { code: 0, stdout: fixture('usage') };
        return { code: 2, stderr: `unexpected agy ${args.join(' ')}` };
      },
    });
    const d = await agy.detect(runner, config);
    assert.deepEqual(runner.queries.filter(l => l.startsWith('agy')), ['agy --version', 'agy models', 'agy usage --json']);
    assert.equal(d.version, '1.5.24');
    assert.equal(d.features.loggedIn, true);
    assert.equal(readAgyModels(config)?.models.length, 4);
    assert.ok(readAgySnapshot(config));
    const lines = agy.doctor(d, {}, config);
    const level = (name: string) => lines.find(l => l.name === name)?.level;
    assert.equal(level('agy login'), 'ok');
    assert.equal(level('agy matrix'), 'ok');
    assert.match(lines.find(l => l.name === 'agy neon')?.text ?? '', /off/);
    const signedOut = new RecordingRunner({ dryRun: false, respond: (cmd, args) => cmd === 'agy' ? (args[0] === 'usage' ? { code: 1, stdout: fixture('usage-not-signed-in') } : args[0] === 'models' ? { code: 0, stdout: fixture('models') } : { code: 0, stdout: '1.5.24\n' }) : undefined });
    assert.equal(agy.doctor(await agy.detect(signedOut, config), {}, config).find(l => l.name === 'agy login')?.level, 'warn');
  });
});
