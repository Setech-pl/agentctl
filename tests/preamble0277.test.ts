import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { composerFixture } from './composer-fixture.ts';
import { newTasks } from '../src/core/new.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { readTaskRecord } from '../src/core/taskstore.ts';
import { makeConfig, makeContext, useScratch } from './helpers.ts';

/*
 * PREAMBLE0277-CODEX (owner decision 2026-11-29 07:46): every Codex task prompt starts with the Standard-speed gate, so an agent that
 * finds Fast or Ultrafast active stops and reports BLOCKED. In 0.27.6 the prompt started with the "Model: …" header. Only APIs that
 * exist in 0.27.6 are imported, so the proof fails on the assertions.
 */
const scratch = useScratch();
const GATE = 'Run on the default Codex service tier only. If the Codex footer shows another tier, stop and report `Werdykt: BLOCKED – speed <tier>`.';
let n = 0;

async function startedPrompt(agent: 'codex' | 'claude', yaml = ''): Promise<string> {
  const id = n++;
  const root = scratch.sub(`pre-${id}`);
  const repo = scratch.sub(`pre-${id}/app`);
  const config = makeConfig(root, `providers: [claude, codex]\n${yaml}`);
  const ready = agent === 'codex' ? '› Ask Codex to do anything\n' : '❯ \n';
  const { ctx, runner } = makeContext(config, {
    respond: (cmd, args) => {
      if (cmd === 'tmux' && (args[0] === 'has-session' || args[0] === 'list-windows')) return { code: 1 };
      if (cmd === 'git' && args.includes('--quiet')) return { code: 1 };
      if (cmd === 'git' && args.includes('--verify')) return { code: 0, stdout: 'base-oid' };
      if (cmd === 'tmux' && args[0] === 'capture-pane') return { stdout: composerFixture(ready) };
      return undefined;
    },
  });
  const task = `PR-${id}`;
  const text = `---\ntask: ${task}\nagent: ${agent}\nrepos:\n  - {path: ${repo}, worktree: ${repo}-wt}\n---\nDo the work.\n`;
  await newTasks(ctx, splitSpecs(text).map((raw) => resolveSpec(raw, { config, loadProject: () => undefined })));
  const pasted = runner.calls.find((c) => c.line.startsWith('tmux load-buffer'))?.input;
  return pasted ?? readTaskRecord(config, task.toLowerCase())?.pendingPrompt ?? '';
}

describe('PREAMBLE0277-CODEX: the Standard-speed gate opens every Codex prompt', () => {
  it('PREAMBLE0277-CODEX: a Codex task prompt starts with the gate, before the Model header', async () => {
    const prompt = await startedPrompt('codex');
    assert.ok(prompt.startsWith(`${GATE}\n\nModel: `), JSON.stringify(prompt.slice(0, 200)));
    assert.match(prompt, /Do the work\./);
  });

  it('PREAMBLE0277-CODEX: Claude gets no preamble; prompt_preamble switches it off or sets one per provider', async () => {
    assert.ok((await startedPrompt('claude')).startsWith('Model: '));
    assert.ok((await startedPrompt('codex', 'providers_config:\n  codex: {prompt_preamble: ""}\n')).startsWith('Model: '));
    assert.ok((await startedPrompt('claude', 'providers_config:\n  claude: {prompt_preamble: "Stay on Standard."}\n')).startsWith('Stay on Standard.\n\nModel: '));
  });
});
