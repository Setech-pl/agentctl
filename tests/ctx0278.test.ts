import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { composerFixture } from './composer-fixture.ts';
import { auditContext, claudeImports, ctxBudgetLine, mustReadRefs } from '../src/core/ctx-audit.ts';
import { newTasks } from '../src/core/new.ts';
import { promptSizeLine, taskPreamble } from '../src/core/prompt-extras.ts';
import { resolveSpec, splitSpecs } from '../src/core/spec.ts';
import { summarizeSpecs } from '../src/core/summary.ts';
import { readTaskRecord } from '../src/core/taskstore.ts';
import { makeConfig, makeContext, useScratch } from './helpers.ts';

const scratch = useScratch();
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

describe('CTX0278: context audit, preview budget, cohort/chat preambles', () => {
  it('ctx audit: CLAUDE.md with @ imports, parent CLAUDE.md, AGENTS.md and must-read docs, with warnings', () => {
    const top = scratch.sub('ctx-a');
    const repo = path.join(top, 'work', 'repo');
    write(path.join(top, 'work', 'CLAUDE.md'), 'parent rules\n');
    write(path.join(repo, 'CLAUDE.md'), '@AGENTS.md\n@docs/style.md\n`@not-an-import.md`\n');
    write(path.join(repo, 'AGENTS.md'), '# Rules\n- Read `docs/arch.md` before any change.\n- Przeczytaj [przewodnik](docs/guide.md) przed startem.\n- See docs/other.md for history.\n');
    write(path.join(repo, 'docs', 'style.md'), 'x'.repeat(13 * 1024));
    write(path.join(repo, 'docs', 'arch.md'), 'y'.repeat(31 * 1024));
    write(path.join(repo, 'docs', 'guide.md'), 'z'.repeat(1024));
    write(path.join(repo, 'docs', 'other.md'), 'o');
    assert.deepEqual(claudeImports('@AGENTS.md\n`@x.md`\n```\n@y.md\n```\nmail a@b.c\n'), ['AGENTS.md']);
    assert.deepEqual(mustReadRefs('- Read `docs/arch.md` before any change.\n- docs/x.md\n'), ['docs/arch.md']);
    const a = auditContext(repo, { stopAt: top });
    const rel = (k: string) => a.files.filter((f) => f.kind === k).map((f) => path.relative(top, f.path)).sort();
    assert.deepEqual(rel('always'), ['work/CLAUDE.md', 'work/repo/AGENTS.md', 'work/repo/CLAUDE.md', 'work/repo/docs/style.md']);
    assert.deepEqual(rel('must-read'), ['work/repo/docs/arch.md', 'work/repo/docs/guide.md']);
    assert.equal(a.mustReadTokens, Math.ceil(32 * 1024 / 4));
    assert.ok(a.warnings.some((w) => /^always-loaded .* > 12 KB$/.test(w)), a.warnings.join());
    assert.ok(a.warnings.some((w) => /^must-read 32\.0 KB > 20 KB$/.test(w)), a.warnings.join());
    assert.ok(a.warnings.some((w) => /^docs\/arch\.md 31\.0 KB > 30 KB$/.test(w)), a.warnings.join());
    assert.match(ctxBudgetLine(a), /^context budget: always 13\.\d KB, must-read 32\.0 KB ⚠ /);
  });

  it('CTX0278-PREAMBLE: provider, chat and cohort preambles stack above the Model header; the cohort report template precedes the protocol', async () => {
    const root = scratch.sub('ctx-p');
    const repo = scratch.sub('ctx-p/app');
    write(path.join(repo, 'AGENTS.md'), 'rules\n');
    const config = makeConfig(root, 'providers: [claude, codex]\nwall:\n  chats:\n    nc: {channels: [nc, agentctl], preamble: "Chat NC rules."}\ncohorts:\n  rel: {preamble: "Cohort REL rules.", report_template: "## Wynik\\n## Ryzyka"}\n');
    assert.equal(taskPreamble(config, { agent: 'claude', owner: 'chat:nc', cohort: 'rel' }), 'Chat NC rules.\n\nCohort REL rules.');
    const { ctx, runner } = makeContext(config, {
      respond: (cmd, args) => {
        if (cmd === 'tmux' && (args[0] === 'has-session' || args[0] === 'list-windows')) return { code: 1 };
        if (cmd === 'git' && args.includes('--quiet')) return { code: 1 };
        if (cmd === 'git' && args.includes('--verify')) return { code: 0, stdout: 'base-oid' };
        if (cmd === 'tmux' && args[0] === 'capture-pane') return { stdout: composerFixture('❯ \n') };
        return undefined;
      },
    });
    const text = `---\ntask: CP-1\nagent: claude\nowner: chat:nc\ncohort: rel\nrepos:\n  - {path: ${repo}, worktree: ${repo}-wt}\n---\nDo the work.\n`;
    const specs = splitSpecs(text).map((raw) => resolveSpec(raw, { config, loadProject: () => undefined }));
    const preview = summarizeSpecs(specs, [], config);
    assert.ok(preview.includes('  prompt:   0.0 KB spec (12 characters) + 0.0 KB preamble/template from the configuration'), preview.join('\n'));
    assert.ok(preview.some((l) => /^  context budget: always \d+\.\d KB, must-read 0\.0 KB$/.test(l)), preview.join('\n'));
    assert.match(promptSizeLine(config, { agent: 'claude', prompt: 'x'.repeat(2048) }), /2\.0 KB spec/);
    await newTasks(ctx, specs);
    const prompt = runner.calls.find((c) => c.line.startsWith('tmux load-buffer'))?.input ?? readTaskRecord(config, 'cp-1')?.pendingPrompt ?? '';
    assert.ok(prompt.startsWith('Chat NC rules.\n\nCohort REL rules.\n\nModel: '), JSON.stringify(prompt.slice(0, 120)));
    assert.match(prompt, /Do the work\.\n\nReport template:\n## Wynik\n## Ryzyka\n\nReport protocol:/);
  });
});
