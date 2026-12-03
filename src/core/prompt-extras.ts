import fs from 'node:fs';
import type { GlobalConfig } from './config.ts';
import { auditContext, ctxBudgetLine } from './ctx-audit.ts';
import { promptPreamble } from './speed.ts';

/*
 * CTX0278-PREAMBLE: standing text agentctl adds around a task prompt, so a spec carries only its own work order:
 * `providers_config.<p>.prompt_preamble` (codex gate), `wall.chats.<chat>.preamble` (the chat that ordered it, owner chat:<name>),
 * `cohorts.<name>.preamble` above the Model header, and `cohorts.<name>.report_template` before the report protocol.
 */
export interface PromptOrigin { agent: string; owner?: string | undefined; cohort?: string | undefined }

const chatOf = (owner: string | undefined): string | undefined => owner?.startsWith('chat:') ? owner.slice(5) : owner && owner !== 'default' ? owner : undefined;

/** The paragraphs above the Model header, in order provider → chat → cohort; undefined when there is none. */
export function taskPreamble(config: Pick<GlobalConfig, 'providersConfig' | 'wall' | 'cohorts'>, o: PromptOrigin): string | undefined {
  const chat = chatOf(o.owner);
  const parts = [promptPreamble(config, o.agent), chat ? config.wall?.chats?.[chat]?.preamble : undefined, o.cohort ? config.cohorts?.[o.cohort]?.preamble : undefined]
    .map((x) => x?.trim()).filter((x): x is string => Boolean(x));
  return parts.length ? parts.join('\n\n') : undefined;
}

export function taskReportTemplate(config: Pick<GlobalConfig, 'cohorts'>, o: PromptOrigin): string | undefined {
  const t = o.cohort ? config.cohorts?.[o.cohort]?.reportTemplate?.trim() : undefined;
  return t || undefined;
}

/** The prompt fields promptWithHeader takes from the configuration. */
export const promptExtras = (config: Pick<GlobalConfig, 'providersConfig' | 'wall' | 'cohorts'>, o: PromptOrigin): { preamble?: string; reportTemplate?: string } => {
  const preamble = taskPreamble(config, o), reportTemplate = taskReportTemplate(config, o);
  return { ...(preamble ? { preamble } : {}), ...(reportTemplate ? { reportTemplate } : {}) };
};

const kb = (n: number): string => (n / 1024).toFixed(1);
/** The preview's prompt line: the spec's own size, and what the configuration adds. */
export function promptSizeLine(config: Pick<GlobalConfig, 'providersConfig' | 'wall' | 'cohorts'>, spec: PromptOrigin & { prompt: string }): string {
  const own = Buffer.byteLength(spec.prompt, 'utf8');
  const e = promptExtras(config, spec);
  const extra = Buffer.byteLength(e.preamble ?? '', 'utf8') + Buffer.byteLength(e.reportTemplate ?? '', 'utf8');
  return `  prompt:   ${kb(own)} KB spec (${spec.prompt.length} characters)${extra ? ` + ${kb(extra)} KB preamble/template from the configuration` : ''}`;
}

/** CTX0278-PREVIEW: the context budget of the spec's first repository (its source checkout: the worktree does not exist yet). */
export function contextBudgetLines(spec: { repos: { path: string }[]; host?: string | undefined }): string[] {
  const repo = spec.repos[0]?.path;
  if (!repo || spec.host || !fs.existsSync(repo)) return [];
  try { return [`  ${ctxBudgetLine(auditContext(repo))}`]; } catch { return []; }
}
