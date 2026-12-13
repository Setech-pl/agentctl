import path from 'node:path';
import { missingLinkTargets } from './links.ts';
import type { ResolvedSpec } from './spec.ts';
import { matrixPreviewLines, promptSizeLines } from './matrix.ts';
import type { GlobalConfig } from './config.ts';
import { contextBudgetLines, promptSizeLine } from './prompt-extras.ts';
import { baseRouteLines } from './base-reach.ts';

/** Human-readable summary of what `new` is about to start (shown before the y/N question). */
export function summarizeSpecs(specs: ResolvedSpec[], extra: string[] = [], config?: Pick<GlobalConfig, 'providersConfig' | 'wall' | 'cohorts'>): string[] {
  const lines: string[] = [];
  for (const spec of specs) {
    const primary = spec.repos[0];
    lines.push(`${spec.task}  ${spec.agent}/${spec.model}/${spec.effort}${spec.switchedBy ? ` (ordered ${spec.requested.agent} ${spec.requested.model}/${spec.requested.effort})` : ''}`);
    if (spec.owner) lines.push(`  owner:    ${spec.owner}`);
    lines.push(...matrixPreviewLines({ ...spec, class: spec.modelClass }), ...promptSizeLines(spec));
    if (spec.reviewMode) lines.push(`  worktree: borrow from ${spec.reviewOf} (readonly-on-author)`);
    for (const repo of spec.reviewMode ? [] : spec.repos) {
      lines.push(`  worktree: ${repo.worktree}${repo === primary ? '' : '  (extra repo)'}`);
      lines.push(`  branch:   ${repo.branch ?? '(none, detached HEAD)'}${repo.base ? `  from ${repo.base}${repo.baseTask ? ` (${repo.baseTask})` : ''}` : ''}`);
    }
    if (spec.review) lines.push(`  review:   auto -> ${spec.task}-REV after the confirmed author report; another provider, else another configured model; rerun=${Boolean(spec.review.rerun)}`);
    if (spec.mergeBaseCheck) lines.push(`  base check: ${spec.mergeBaseCheck} against local main/master`);
    const withSetup = spec.repos.filter((r) => (r.setup?.length ?? 0) > 0);
    lines.push(`  setup:    ${withSetup.length === 0 ? '-' : withSetup.length === 1 && spec.repos.length === 1 ? withSetup[0]!.setup!.join(' && ') : withSetup.map((r) => `${path.basename(r.path)} ${r.setup!.length}/${r.setup!.length} (${r.setup!.join(' && ')})`).join(', ')}`);
    if (spec.setupFromTask) lines.push(`  dependencies: try a copy-on-write clone from ${spec.setupFromTask}`);
    lines.push(`  links:    ${spec.links.length ? spec.links.map((l) => `${spec.repos[0] ? path.join(spec.repos[0].worktree, l.from) : l.from} -> ${l.to}`).join(', ') : '-'}`);
    lines.push(...(spec.linkWarnings ?? []).map(w => `  WARNING: ${w}`));
    lines.push(...(spec.warnings ?? []).map(w => `  WARNING: ${w}`));
    if (config && 'hosts' in config) lines.push(...baseRouteLines(config as GlobalConfig, spec));
    lines.push(...missingLinkTargets(spec.links, primary?.worktree).map(w => `  WARNING: ${w}`));
    lines.push(config ? promptSizeLine(config, spec) : `  prompt:   ${spec.prompt.length} characters`, ...contextBudgetLines(spec));
  }
  return [...lines, ...extra];
}
