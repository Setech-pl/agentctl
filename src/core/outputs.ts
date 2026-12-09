import { pollCacheGet, pollCacheSet } from './poll-cache.ts';
import { cachedRequest } from './response-budget.ts';
import { HostUnreachable } from './host-runner.ts';
import { cleanWorktreeCache } from './worktree-cache.ts';
import { readReportText } from './report-path.ts';
import fs from 'node:fs';
import path from 'node:path';
import { parseRefYaml } from './ref-yaml.ts';
import { z } from 'zod';
import type { Context } from './context.ts';
import type { Runner } from './runner.ts';
import type { TaskRecord } from './taskstore.ts';
import { readReportFacts, inspectReport, reportFingerprint } from './report-state.ts';
import { recordJournal, readJournal } from './journal.ts';
import { withFileLock } from './file-lock.ts';
import { findRecordAnywhere } from './taskstore.ts';
import { plural, resolvePath } from './util.ts';
import { publishTaskPosts } from './wall.ts';
import type { TaskPostsResult } from './wall.ts';

const countText = (n: number, one: string, few: string, many: string): string => `${n} ${plural(n, one, few, many)}`;

export const VERDICTS = ['PASS', 'PARTIAL', 'FAIL', 'BLOCKED'] as const;
export type OutputVerdict = typeof VERDICTS[number];
const refText = z.string().min(1).refine(v => !/\[[^\]]+\]|^<[^>]+>$|^(?:TODO|TBD)$/i.test(v), 'placeholder value is not a published reference');
const ref = z.object({ repo: refText, branch: refText, sha: refText.regex(/^[a-f0-9]{7,40}$/i, 'expected a git SHA; quote the SHA if YAML cannot preserve it') }).strict();
const integrateRef = ref.extend({ base: refText.optional(), note: z.string().optional() });
const deferredGate = z.object({ cell: z.string().min(1), where: z.string().min(1) }).strict();
const decision = z.string().min(1);
const action = z.object({ title: z.string().min(1), shell: z.string().min(1) }).strict();
export const CHECK_RESULTS = ['PASS', 'FAIL', 'WARN', 'SKIP'] as const;
/** One check as the report author may write it; `normalizeCheck` turns every form into `{ name, result?, note? }`. */
const checkInput = z.union([
  z.string().min(1),
  z.object({ name: z.string().min(1), result: z.union([z.string(), z.number(), z.boolean()]).optional(), note: z.string().optional() }).strict(),
  z.record(z.string().min(1), z.union([z.string(), z.number(), z.boolean(), z.null()])).refine(o => Object.keys(o).length === 1, 'a check map has exactly one key: {name: result}'),
]);
export interface Check { name: string; result?: string; note?: string }
export const outputsSchema = z.object({
  version: z.literal(1), verdict: z.enum(VERDICTS),
  commits: z.array(ref).default([]),
  integrate: z.array(integrateRef).default([]),
  decisions: z.array(decision).default([]),
  actions: z.array(action).default([]),
  persist: z.array(z.string()).optional(), artifacts: z.array(z.union([z.string(), z.object({path: z.string()}).passthrough()])).optional(), refs: z.array(z.union([z.string(), z.object({path: z.string()}).passthrough()])).optional(),
  checks: z.array(checkInput).default([]), deferred: z.array(deferredGate).optional(), preview: z.url().optional(), notes: z.array(z.string()).default([]),
}).strict();
export interface Outputs {
  version: 1; verdict: OutputVerdict;
  commits: z.infer<typeof ref>[]; integrate: z.infer<typeof integrateRef>[];
  decisions: string[]; actions: z.infer<typeof action>[]; checks: Check[];
  persist?: string[]; artifacts?: (string | {path: string})[]; refs?: (string | {path: string})[];
  deferred?: z.infer<typeof deferredGate>[]; preview?: string; notes: string[];
}
/** `outputs_valid`: everything was accepted. `outputs_partial`: `outputs` holds the valid part of a block that had bad entries (listed in `outputs_errors`). */
export interface OutputData { outputs_warnings?: string[]; outputs: Outputs | null; outputs_valid: boolean; outputs_errors: string[]; outputs_partial?: boolean; /** The report is not finished yet (no report-end / not settled): the block is not judged. */ outputs_pending?: boolean }

const knownResult = (value: string): string => (CHECK_RESULTS as readonly string[]).includes(value.trim().toUpperCase()) ? value.trim().toUpperCase() : value.trim();
/** A check in any accepted form: text ("unit: PASS"), a one-key map ({unit: PASS}) or {name, result, note}. PASS/FAIL/WARN/SKIP in any letter case. */
export function normalizeCheck(input: z.infer<typeof checkInput>): Check {
  if (typeof input === 'string') {
    const m = /^(.+?)\s*:\s*(pass|fail|warn|skip)\b[\s,;:–—-]*(.*)$/i.exec(input.trim());
    return m ? { name: m[1]!.trim(), result: m[2]!.toUpperCase(), ...(m[3]!.trim() ? { note: m[3]!.trim() } : {}) } : { name: input.trim() };
  }
  const withName = typeof (input as { name?: unknown }).name === 'string';
  if (withName) {
    const { name, result, note } = input as { name: string; result?: string | number | boolean; note?: string };
    return { name: name.trim(), ...(result !== undefined && String(result).trim() ? { result: knownResult(String(result)) } : {}), ...(note ? { note } : {}) };
  }
  const [name, result] = Object.entries(input as Record<string, string | number | boolean | null>)[0]!;
  return { name: name.trim(), ...(result !== null && String(result).trim() ? { result: knownResult(String(result)) } : {}) };
}

const issues = (section: string, index: number | undefined, error: z.ZodError): string[] => error.issues.map(i => `${[section, ...(index === undefined ? [] : [index]), ...i.path].join('.')}: ${i.message}`);
/** Per section, per entry: a bad entry is dropped with a warning, everything else stays. */
function takeList<T>(raw: unknown, section: string, item: z.ZodType<T>, errors: string[]): T[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) { errors.push(`${section}: expected a list`); return []; }
  const kept: T[] = [];
  raw.forEach((entry, index) => {
    const parsed = item.safeParse(entry);
    if (parsed.success) kept.push(parsed.data); else errors.push(...issues(section, index, parsed.error));
  });
  return kept;
}

/** `wall_posts` is not part of Outputs: agentctl publishes it on the WALL once per attempt (journalOutputs), and its problems are findings of that event. */
const OUTPUT_KEYS = ['version', 'verdict', 'commits', 'integrate', 'decisions', 'actions', 'checks', 'preview', 'notes', 'wall_posts', 'persist', 'artifacts', 'refs', 'deferred'];

/** The verdict words a review report may declare; they map onto the output verdicts (GO = PASS, GO-WITH-CHANGES = PARTIAL, NO-GO = FAIL). */
const REVIEW_VERDICT_ALIAS: Record<string, OutputVerdict> = { GO: 'PASS', 'GO-WITH-CHANGES': 'PARTIAL', 'NO-GO': 'FAIL' };

/** The verdict of a review report (review_of) is the FIRST line: GO / GO-WITH-CHANGES / NO-GO (PASS / PASS with findings / FAIL accepted). */
const REVIEW_FIRST_LINE = /^\s{0,3}(?:#{1,6}\s*)?(?:\*\*|__)?\s*(?:(?:werdykt|verdict|status)\s*[:：–—-]\s*)?(?:\*\*|__)?\s*(GO-WITH-CHANGES|NO-GO|GO|PASS(?:\s+with\s+findings)?|FAIL)\b/i;

export interface ReviewVerdict {
  /** The normalised first-line verdict: GO, GO-WITH-CHANGES, NO-GO, PASS, PASS with findings or FAIL. */
  first: string;
  /** The rest of the first line after the verdict token (" — the change must not be merged"), without trailing markdown. */
  detail: string;
  /** outputs.verdict the block declares (a review's GO/GO-WITH-CHANGES/NO-GO already mapped), when it declares one. */
  declared: OutputVerdict | undefined;
  /** The first line says no-go while the block says go, or the other way round. */
  inconsistent: boolean;
}

/** The verdict a review report carries on its first line, checked against the declared outputs verdict. */
export function firstReportLine(report: string): string {
  return report.replace(/<!--[\s\S]*?-->/g, '').replace(/\r\n/g, '\n').split('\n').find(l => l.trim()) ?? '';
}

export function reviewVerdict(report: string): ReviewVerdict | undefined {
  const line = firstReportLine(report);
  const m = line ? REVIEW_FIRST_LINE.exec(line) : null;
  if (!m) return undefined;
  const token = m[1]!.toUpperCase().replace(/\s+/g, ' ');
  const first = token === 'PASS WITH FINDINGS' ? 'PASS with findings' : token;
  const detail = line!.slice(m[0].length).replace(/(?:\*\*|__)?\s*$/, '');
  const declared = parseOutputs(report, { review: true }).outputs?.verdict;
  const noGo = (v: string) => /^(?:NO-GO|FAIL|BLOCKED)$/i.test(v);
  return { first, detail, declared, inconsistent: declared !== undefined && noGo(first) !== noGo(declared) };
}

/** What a review's first-line verdict counts as (status, dependencies): NO-GO/FAIL → FAIL, GO-WITH-CHANGES / PASS with findings → PARTIAL, GO/PASS → PASS. */
export function reviewVerdictAsOutput(first: string): OutputVerdict {
  if (/^(?:NO-GO|FAIL)$/i.test(first)) return 'FAIL';
  if (/^(?:GO-WITH-CHANGES|PASS with findings)$/i.test(first)) return 'PARTIAL';
  return 'PASS';
}

/** The first line and the declared verdict of a review report disagree: both, for the needs-attention event. */
export function inconsistentReviewVerdict(report: string): { first: string; declared: OutputVerdict } | undefined {
  const rv = reviewVerdict(report);
  return rv?.inconsistent && rv.declared !== undefined ? { first: rv.first, declared: rv.declared } : undefined;
}

/** Only a top-level fenced block before the report-end directive is report data. */
function outputBlocks(text: string): string[] {
  const blocks: string[] = [];
  let fence: string | undefined, lines: string[] = [], target = false;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!fence && line.trim() === '<!-- agentctl:report-end -->') break;
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence && open) { fence = open[1]!; target = open[2]!.trim() === 'agentctl-outputs'; lines = []; continue; }
    if (fence && new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(line)) {
      if (target) blocks.push(lines.join('\n'));
      fence = undefined; target = false; continue;
    }
    if (fence && target) lines.push(line);
  }
  return blocks;
}

/** Accept the common compact reference spelling, restricted to commits/integrate list entries. */
function compactRefMaps(source: string): string {
  let section: string | undefined;
  return source.split('\n').map(line => {
    const header = /^(commits|integrate):\s*$/.exec(line);
    if (header) { section = header[1]; return line; }
    if (/^\S/.test(line)) section = undefined;
    if (section && /^\s*-\s+(?:repo|branch|sha):.+,\s*(?:repo|branch|sha):/.test(line))
      return line.replace(/^(\s*-\s+)(.*)$/, '$1{$2}');
    return line;
  }).join('\n');
}

/** The `wall_posts` of the one agentctl-outputs block, as written (publishTaskPosts checks every entry); undefined: none, or no readable block. */
export function outputWallPosts(text: string): unknown {
  const blocks = outputBlocks(text);
  if (blocks.length !== 1) return undefined;
  try {
    const data: unknown = parseRefYaml(compactRefMaps(blocks[0]!));
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>).wall_posts : undefined;
  } catch { return undefined; }
}

export function parseOutputs(text: string, opts: { review?: boolean } = {}): OutputData {
  const blocks = outputBlocks(text);
  const invalid = (message: string): OutputData => ({ outputs: null, outputs_valid: false, outputs_errors: [message], outputs_partial: false });
  if (!blocks.length) return invalid('missing agentctl-outputs block (schema version: 1)');
  if (blocks.length > 1) {
    const parsed = blocks.map(block => parseOutputs('```agentctl-outputs\n' + block + '\n```', opts));
    const index = parsed.findLastIndex(data => data.outputs_valid);
    const selected = index >= 0 ? parsed[index]! : parsed.findLast(data => data.outputs !== null);
    if (!selected) return invalid('multiple agentctl-outputs blocks; no valid block');
    return { ...selected, outputs_valid: false, outputs_partial: true, outputs_errors: [
      `multiple agentctl-outputs blocks (${blocks.length}); using ${index >= 0 ? 'last valid' : 'last partially readable'} block ${index >= 0 ? index + 1 : parsed.lastIndexOf(selected) + 1}`,
      ...parsed.flatMap((data, i) => data.outputs_errors.map(error => `block ${i + 1}: ${error}`)),
    ] };
  }
  let data: unknown;
  try { data = parseRefYaml(compactRefMaps(blocks[0]!)); } catch (e) { return invalid(`invalid outputs YAML: ${e instanceof Error ? e.message : String(e)}`); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return invalid('the agentctl-outputs block must be a YAML mapping');
  const d = data as Record<string, unknown>, errors: string[] = [];
  // Without a known version and verdict nothing can be interpreted (a dependent task gates on the verdict): the block is refused as a whole.
  if (d.version !== 1) errors.push(`version: expected 1, got ${JSON.stringify(d.version)}`);
  const declared = opts.review && typeof d.verdict === 'string' ? (REVIEW_VERDICT_ALIAS[d.verdict.trim().toUpperCase().replace(/\s+/g, '-')] ?? d.verdict) : d.verdict;
  const verdict = z.enum(VERDICTS).safeParse(declared);
  if (!verdict.success) errors.push(`verdict: expected one of ${VERDICTS.join(', ')}`);
  if (errors.length) return { outputs: null, outputs_valid: false, outputs_errors: errors, outputs_partial: false };
  for (const key of Object.keys(d)) if (!OUTPUT_KEYS.includes(key) && !key.startsWith('x_')) errors.push(`${key}: unknown field (ignored)`);
  const commits = takeList(d.commits, 'commits', ref, errors), integrate = takeList(d.integrate, 'integrate', integrateRef, errors);
  const decisions = takeList(d.decisions, 'decisions', decision, errors), actions = takeList(d.actions, 'actions', action, errors);
  const checks = takeList(d.checks, 'checks', checkInput, errors).map(normalizeCheck);
  let preview: string | undefined;
  if (d.preview !== undefined && d.preview !== null) { const u = z.url().safeParse(d.preview); if (u.success) preview = u.data; else errors.push('preview: expected a URL (ignored)'); }
  const notes = takeList(d.notes, 'notes', z.string(), errors);
  const preserved = Object.fromEntries(['persist', 'artifacts', 'refs'].filter(k => d[k] !== undefined).map(k => [k, takeList(d[k], k, k === 'persist' ? z.string() : z.union([z.string(), z.object({path: z.string()}).passthrough()]), errors)]));
  const deferred = d.deferred === undefined ? undefined : takeList(d.deferred, 'deferred', deferredGate, errors);
  const outputs: Outputs = { ...preserved, ...(deferred ? { deferred } : {}), version: 1, verdict: verdict.data!, commits, integrate, decisions, actions, checks, ...(preview ? { preview } : {}), notes };
  return { outputs, outputs_valid: errors.length === 0, outputs_errors: errors, outputs_partial: errors.length > 0 };
}

const asPath = (value: string): string => { try { return resolvePath(value); } catch { return value; } };
const samePath = (a: string, b: string): boolean => { try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return path.resolve(a) === path.resolve(b); } };

export interface RepoResolution { repo?: TaskRecord['repos'][number]; allowed: string[]; problem?: 'missing' | 'ambiguous' }
/**
 * What the `repo` field of commits/integrate may say: the repo's name (basename of its path), the path of the repository, or the path of
 * the task's worktree (path or directory name). A review may also use the author's worktree, the author's repository path or the author's branch. `allowed` lists
 * every accepted spelling for the error message.
 */
export function resolveOutputRepo(record: Pick<TaskRecord, 'repos'>, name: string, author?: Pick<TaskRecord, 'repos'> | undefined): RepoResolution {
  const ids = new Map<TaskRecord['repos'][number], { names: string[]; paths: string[] }>();
  for (const r of record.repos) ids.set(r, { names: [...(r.name ? [r.name] : []), path.basename(r.path), ...(r.worktree ? [path.basename(r.worktree)] : [])], paths: [r.path, r.worktree, ...(r.localPath ? [r.localPath] : [])] });
  // The author's checkout and branch lead to the reviewer's repo of the same repository.
  for (const a of author?.repos ?? []) {
    const mine = record.repos.find((r) => samePath(r.path, a.path));
    if (!mine) continue;
    const entry = ids.get(mine)!;
    entry.paths.push(a.path, a.worktree);
    if (a.branch) entry.names.push(a.branch);
  }
  const wanted = asPath(name);
  const hits = record.repos.filter((r) => { const id = ids.get(r)!; return id.names.includes(name) || id.paths.some((p) => p === name || (path.isAbsolute(wanted) && samePath(p, wanted))); });
  const allowed = [...new Set([...ids.values()].flatMap((id) => [...id.names, ...id.paths]))];
  if (hits.length === 1) return { repo: hits[0]!, allowed };
  return { allowed, problem: hits.length === 0 ? 'missing' : 'ambiguous' };
}

/** The record a review's repo spellings are read against: its author (current or archived). */
export const outputAuthor = (ctx: Context, record: Pick<TaskRecord, 'reviewOf'>): TaskRecord | undefined => (record.reviewOf ? findRecordAnywhere(ctx.config, record.reviewOf) : undefined);

/** The one canonicalisation of the `repo` of a commit/integrate reference: validation (readOutputs) and base refs resolve it the same way. */
export function resolveRefRepo(ctx: Context, record: TaskRecord, name: string): RepoResolution {
  return resolveOutputRepo(record, name, outputAuthor(ctx, record));
}

export function outputRepo(record: Pick<TaskRecord, 'repos'>, name: string, author?: Pick<TaskRecord, 'repos'> | undefined) {
  return resolveOutputRepo(record, name, author).repo;
}

type RefCheck = { branch: boolean; commit: boolean };
type CheckRef = (repo: string, branch: string, sha: string, reportVersion: string) => Promise<RefCheck | undefined>;
const statusRefCaches = new WeakMap<Runner, Map<string, RefCheck>>();

/** Queue the uncached refs from one status sweep, then check them together by repository. */
export function statusRefBatch(runner: Runner, watch = false): { check: CheckRef; run(): Promise<void> } {
  const cache = statusRefCaches.get(runner) ?? new Map<string, RefCheck>();
  statusRefCaches.set(runner, cache);
  const repos = new Map<string, {
    branch: string; sha: string; key: string; resolve: (value: RefCheck | undefined) => void;
  }[]>();
  return {
    check(repo, branch, sha, reportVersion) {
      const key = JSON.stringify([repo, branch, sha, reportVersion]);
      const hit = cache.get(key) ?? (watch ? pollCacheGet<RefCheck>(`git-ref:${key}`, key) : undefined);
      if (hit) return Promise.resolve(hit);
      return new Promise(resolve => {
        const refs = repos.get(repo) ?? [];
        refs.push({ branch, sha, key, resolve });
        repos.set(repo, refs);
      });
    },
    async run() {
      for (const [repo, refs] of repos) {
        const git = (args: string[], input?: string) =>
          runner.exec('git', ['-C', repo, ...args], { readOnly: true, timeoutMs: 5000, ...(input === undefined ? {} : { input }) });
        const expressions = [...new Set(refs.map(ref => `${ref.sha}^{commit}`))];
        const [branches, objects] = await Promise.all([
          git(['for-each-ref', '--format=%(refname)', 'refs/heads']),
          git(['cat-file', '--batch-check'], expressions.join('\n') + '\n'),
        ]);
        const heads = new Set(branches.stdout.trimEnd().split('\n'));
        const lines = objects.stdout.trimEnd().split('\n');
        const commits = new Map<string, boolean>();
        if (objects.code === 0 && lines.length === expressions.length) {
          for (const [i, expression] of expressions.entries()) {
            const line = lines[i]!;
            if (/^[0-9a-f]{40,64} commit \d+$/.test(line)) commits.set(expression, true);
            else if (line === `${expression} missing`) commits.set(expression, false);
          }
        }
        for (const { branch, sha, key, resolve } of refs) {
          const commit = commits.get(`${sha}^{commit}`);
          if (branches.code !== 0 || commit === undefined) { resolve(undefined); continue; }
          const result = { branch: heads.has(`refs/heads/${branch}`), commit };
          if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
          cache.set(key, result);
          if (watch && result.branch && result.commit) pollCacheSet(`git-ref:${key}`, key, result);
          resolve(result);
        }
      }
    },
  };
}

/** Validation observes git; it never fetches, checks out or integrates anything. */
export async function readOutputs(ctx: Context, record: TaskRecord, options: { cachedOnly?: boolean; final?: boolean; checkRef?: CheckRef; reuseRemote?: boolean } = {}): Promise<OutputData> {
  // The one gate of every consumer (status, get_report, pull_ready, cohort_show, events, base refs): a report still being written is not judged.
  const report = inspectReport(ctx.config, record, ctx.runner.now(), !record.attemptId);
  if (outputsPending(ctx.config, record, report, ctx.runner.now())) return { outputs: null, outputs_valid: false, outputs_errors: [], outputs_partial: false, outputs_pending: true };
  let data: OutputData;
  try { data = structuredClone(readReportFacts(ctx.config, record).outputs); }
  catch { return { outputs: null, outputs_valid: false, outputs_errors: ['no report'] }; }
  if (!data.outputs || options.final) return data;
  const remoteCache = record.host ? path.join(ctx.config.stateDir, record.window, 'remote-outputs.json') : undefined;
  const signature = remoteCache ? reportFingerprint(record.report) : undefined;
  const remoteVersion = remoteCache ? JSON.stringify([record.host, record.repos, report.mtime]) : undefined;
  const localOnly = Boolean(remoteCache && (options.cachedOnly || cachedRequest() || ctx.hosts.connection(record.host!).unreachable));
  if (remoteCache && (localOnly || options.reuseRemote)) {
    try {
      const saved = JSON.parse(fs.readFileSync(remoteCache, 'utf8'));
      if (saved.signature === signature && (localOnly || saved.version === remoteVersion) && saved.data.outputs_valid) return saved.data;
    } catch { /* not validated yet */ }
    if (localOnly && !record.repos.some(repo => repo.localPath && fs.existsSync(repo.localPath))) {
      if (data.outputs.commits.length || data.outputs.integrate.length) return { ...data, outputs_valid: false, outputs_partial: true, outputs_errors: [...data.outputs_errors, `host ${record.host}: output references await validation on the host`] };
      return data;
    }
  }

  // One message per distinct problem, with the number of entries it covers.
  const warnings = new Map<string, number>();
  const problems = new Map<string, number>();
  const note = (message: string): void => void problems.set(message, (problems.get(message) ?? 0) + 1);
  const pending: (() => Promise<void>)[] = [];
  for (const ref of [...data.outputs.commits, ...data.outputs.integrate]) {
    const found = resolveRefRepo(ctx, record, ref.repo);
    if (!found.repo) {
      if (found.problem === 'ambiguous') note(`repo ${ref.repo}: ambiguous in the task repos; write one of: ${found.allowed.join(', ')}`);
      else {const message = `repo ${ref.repo}: outside the spec repos; add it to repos to validate its branch/SHA, or use one of: ${found.allowed.join(', ')}. External reference kept without Git validation.`; warnings.set(message, (warnings.get(message) ?? 0) + 1);}
      continue;
    }
    const repo = found.repo;
    ref.repo = repo.name ?? path.basename(repo.path);
    const local = repo.localPath && fs.existsSync(repo.localPath) ? repo.localPath : undefined;
    const git = async (args: string[]) => (record.host ? ctx.hosts.forHost(record.host) : ctx.runner).exec('git', ['-C', repo.path, ...args], { readOnly: true, timeoutMs: 5000 });
    const batch = options.checkRef && report.signature !== undefined
      ? options.checkRef(repo.path, ref.branch, ref.sha, `${report.signature}:${report.mtime}`)
      : undefined;
    const validate = async () => {
      try {
        const result = await batch;
        if (result) {
          if (!result.branch) note(`${ref.repo}: branch ${ref.branch} does not exist`);
          if (!result.commit) note(`${ref.repo}: commit ${ref.sha} does not exist`);
          return;
        }
        if (local && record.host) {
          const tracked = await ctx.runner.exec('git', ['-C', local, 'show-ref', '--verify', '--quiet', `refs/remotes/${record.host}/${ref.branch}`], { readOnly: true, timeoutMs: 3000 });
          if (tracked.code === 0 && (await ctx.runner.exec('git', ['-C', local, 'rev-parse', '--verify', '--end-of-options', `${ref.sha}^{commit}`], { readOnly: true, timeoutMs: 3000 })).code === 0) return;
        }
        if (localOnly) { note(`host ${record.host}: output references await validation on the host`); return; }
        if ((await git(['show-ref', '--verify', '--quiet', `refs/heads/${ref.branch}`])).code !== 0) note(`${ref.repo}: branch ${ref.branch} does not exist`);
        if ((await git(['rev-parse', '--verify', '--end-of-options', `${ref.sha}^{commit}`])).code !== 0) note(`${ref.repo}: commit ${ref.sha} does not exist`);
      } catch (error) {
        if (!(error instanceof HostUnreachable)) throw error;
        note(`host ${record.host}: output references await validation on the host`);
      }
    };
    if (batch) pending.push(validate);
    else await validate();
  }
  for (const validate of pending) await validate();
  for (const [message, count] of problems) data.outputs_errors.push(count > 1 ? `${message} (${count} entries)` : message);
  if (warnings.size) data.outputs_warnings = [...warnings].map(([message, count]) => count > 1 ? `${message} (${count} entries)` : message);
  data.outputs_valid = data.outputs_errors.length === 0;
  if (!data.outputs_valid) data.outputs_partial = true;
  if (remoteCache && !ctx.runner.dryRun && (!localOnly || data.outputs_valid)) await ctx.runner.writeFile(remoteCache, JSON.stringify({ signature, version: remoteVersion, data }));
  return data;
}

/** A declared output verdict wins. Legacy fallback accepts an explicit verdict line only. */
/** Normalise the first report line for dependency admission (never a later quoted verdict). */
export function normalizeDependencyVerdict(value: string): OutputVerdict | undefined {
  const token = value.trim().toUpperCase().replace(/\s+/g, ' ');
  return ({ PASS: 'PASS', 'PASS WITH FINDINGS': 'PARTIAL', PARTIAL: 'PARTIAL', GO: 'PASS', 'GO-WITH-CHANGES': 'PARTIAL', FAIL: 'FAIL', 'NO-GO': 'FAIL', BLOCKED: 'BLOCKED' } as Record<string, OutputVerdict>)[token];
}
export function dependencyVerdict(text: string, review = false): OutputVerdict | undefined {
  const line = firstReportLine(text);
  const found = /^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:Werdykt|Verdict):\s*(?:\*\*)?(PASS\s+with\s+findings|GO-WITH-CHANGES|NO-GO|PASS|PARTIAL|FAIL|BLOCKED|GO)(?=$|[\s*—–.:;,(\[])/i.exec(line)?.[1];
  return found ? normalizeDependencyVerdict(found) : review ? reviewVerdict(text) && reviewVerdictAsOutput(reviewVerdict(text)!.first) : undefined;
}

const OUTPUT_PROTOCOL_LINES = [
  'Before report-end write exactly one fenced ```agentctl-outputs YAML block (schema version: 1).',
  'Fields: version: 1; verdict: PASS|PARTIAL|FAIL|BLOCKED; commits: [{repo, branch, sha}]; integrate: [{repo, branch, sha, note?}]; decisions: [text]; actions: [{title, shell}]; checks: [{name, result: PASS|FAIL|WARN|SKIP, note?}]; preview: URL (optional); notes: [text].',
  'Optional deferred: [{cell, where}] records gate cells deferred to another machine. Extension fields starting with x_ are ignored.',
  'Write each check as a mapping, for example `- {name: "unit tests", result: PASS}`. A one-key mapping (`- unit tests: PASS`), a plain text and a lower-case result (`pass`) are also accepted and normalized by agentctl; they are not format errors, do not report them as such.',
  '`repo` is the name of the repository: the last part of its path (for example `sandbox` for ~/code/sandbox). The repository path or the path of your worktree are accepted too. Example: `commits: [{repo: sandbox, branch: dev-u1, sha: 3db6b8d}]`. A reviewer writes the repo of the code it reviews the same way.',
  'Use existing branches and commit SHAs in the task repositories. Use empty lists for no items; omit unknown preview. These are reported facts and proposed actions; agentctl never executes actions or merges.',
];

export const OUTPUT_PROTOCOL = OUTPUT_PROTOCOL_LINES.join('\n');

/** The protocol of a review report: the FIRST line carries the verdict (events, status, get_report and pull_ready show it) and the outputs verdict must agree with it. */
export const REVIEW_OUTPUT_PROTOCOL = [
  'The first line of the report is the verdict: `Werdykt: GO|GO-WITH-CHANGES|NO-GO`. Events, status, get_report and pull_ready show it; a disagreement with the outputs verdict is reported as inconsistent.',
  OUTPUT_PROTOCOL_LINES[0],
  OUTPUT_PROTOCOL_LINES[1]!.replace('verdict: PASS|PARTIAL|FAIL|BLOCKED', 'verdict: GO|GO-WITH-CHANGES|NO-GO (GO = PASS, GO-WITH-CHANGES = PARTIAL, NO-GO = FAIL)'),
  ...OUTPUT_PROTOCOL_LINES.slice(2),
].join('\n');

/**
 * Outputs are judged only on a finished report of the current attempt: the explicit report-end plus the settle time. Before that the agent is
 * still writing, and "missing block" would be a false alarm. Tasks from before the protocol keep the old rule.
 */
export function outputsPending(config: Pick<Context['config'], 'reportSettleS'>, record: Pick<TaskRecord, 'outputsProtocol'>, report: { sentinel?: boolean; structured?: boolean; mtime?: number }, nowMs: number): boolean {
  if (!record.outputsProtocol) return false;
  if (!report.sentinel && !report.structured) return true;
  return config.reportSettleS > 0 && report.mtime !== undefined && nowMs - report.mtime < config.reportSettleS * 1000;
}

/** Once per completed attempt, also across report edits, hooks and watcher restarts. */
export async function journalOutputs(ctx: Context, record: TaskRecord, opts: { readOnly?: boolean; parsed?: OutputData; lockTimeoutMs?: number } = {}): Promise<void> {
  if (ctx.runner.dryRun) return;
  const report = inspectReport(ctx.config, record, ctx.runner.now(), !record.attemptId);
  if (!report.ready || !report.signature || (record.attemptId && !report.sentinel && !report.structured)) return;
  if (!opts.readOnly) await cleanWorktreeCache(ctx, record);
  const identity = record.attemptId ? `attempt:${record.attemptId}` : `started:${record.started}`;
  if (outputsPending(ctx.config, record, report, ctx.runner.now())) return;
  const file = path.join(ctx.config.stateDir, record.window, 'outputs-seen.json');
  await withFileLock(`${file}.lock`, async () => {
    let seen: string[] = [];
    try { seen = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first report */ }
    const text = readReportText(ctx.config, record, record.report);
    if ((report.sentinel || record.outputsProtocol) && !dependencyVerdict(text, !!record.reviewOf)) {
      const message = `${record.task}: ambiguous or missing first-line verdict`;
      if (!readJournal(ctx.config, -1).some(e => e.kind === 'ambiguous-verdict' && e.task === record.task && e.reportHash === report.signature)) {
        await recordJournal(ctx, {kind: 'ambiguous-verdict', task: record.task, reportHash: report.signature, reportAttempt: identity, text: message});
      }
    }
    if (seen.includes(identity)) return;
    const data = opts.parsed ?? await readOutputs(ctx, record);
    // A closed task from before the protocol was never asked for the block: its absence is not a warning (a block it has is still journaled).
    // PERF0306: the text read above under the same lock; the report is not read again for each check.
    if (!record.outputsProtocol && !data.outputs && !/^(?:```|~~~)agentctl-outputs\s*$/m.test(text)) { await ctx.runner.writeFile(file, JSON.stringify([...seen, identity])); return; }
    // Journal is also the recovery ledger if a process died before writing outputs-seen.
    if (!readJournal(ctx.config, -1).some(e => e.kind === 'report-outputs' && e.task === record.task && (e.reportAttempt === identity || (!e.reportAttempt && e.reportHash === report.signature)))) {
      // wall_posts: published as task:<ID> before the event, which carries what was posted and what was refused (never a block of the report).
      let wall: TaskPostsResult = { posted: [], findings: [] };
      try {
        wall = await publishTaskPosts(ctx, record.task, identity, outputWallPosts(text));
      } catch (e) { wall.findings.push(`wall_posts: ${e instanceof Error ? e.message : String(e)}`); }
      const wallText = wall.posted.length || wall.findings.length ? `; WALL: ${[...(wall.posted.length ? [`posted ${wall.posted.join(', ')}`] : []), ...(wall.findings.length ? [`${wall.findings.length} not posted: ${wall.findings.join('; ')}`] : [])].join('; ')}` : '';
      await recordJournal(ctx, { kind: 'report-outputs', task: record.task, ...(record.reviewOf ? { reviewOf: record.reviewOf } : {}), reportHash: report.signature, reportAttempt: identity, ...(data.outputs_errors.length ? {outputs_errors: data.outputs_errors} : {}), ...(data.outputs_warnings?.length ? {outputs_warnings: data.outputs_warnings} : {}), decisions: data.outputs?.decisions ?? [], actions: data.outputs?.actions ?? [], ...(wall.posted.length || wall.findings.length ? { wallPosts: wall } : {}), text: `${data.outputs_valid ? `${record.task}: ${countText(data.outputs!.decisions.length, 'decyzja', 'decyzje', 'decyzji')}, ${countText(data.outputs!.actions.length, 'akcja', 'akcje', 'akcji')}` : `${record.task}: outputs warning: ${data.outputs_errors.join('; ')}`}${data.outputs_warnings?.length ? `; outputs warnings: ${data.outputs_warnings.join('; ')}` : ''}${wallText}` });
    }
    // A review's first line is its verdict; a block that disagrees (POP-E1: "Werdykt: NO-GO" with verdict: PASS) is flagged once per attempt.
    if (record.reviewOf) {
      let text = '';
      try { text = readReportText(ctx.config, record, record.report); } catch { /* readOutputs said what there is to say */ }
      const bad = text ? inconsistentReviewVerdict(text) : undefined;
      const message = bad ? `${record.task}: inconsistent verdict: first line ${bad.first}, outputs ${bad.declared}` : '';
      if (bad && !readJournal(ctx.config, -1).some(e => e.kind === 'needs-attention' && e.task === record.task && e.text === message && (e.reportAttempt === identity || (!e.reportAttempt && e.reportHash === report.signature)))) {
        await recordJournal(ctx, { kind: 'needs-attention', task: record.task, reviewOf: record.reviewOf, reportHash: report.signature, reportAttempt: identity, text: message });
      }
    }
    await ctx.runner.writeFile(file, JSON.stringify([...seen, identity]));
  }, opts.lockTimeoutMs ?? 60_000);
}

export function aggregateOutputs(items: Array<{ task: string; data: OutputData; reviewOf?: string | null | undefined }>) {
  const source = (task: string): string => (items.find((i) => i.task === task)?.reviewOf ? `przegląd ${task}` : task);
  const integrate = items.flatMap(({ task, data }) => (data.outputs?.integrate ?? []).map(r => ({ ...r, task, duplicate: false, conflict: false })));
  for (const r of integrate) {
    r.duplicate = integrate.some(o => o !== r && o.repo === r.repo && o.branch === r.branch && o.sha === r.sha);
    r.conflict = integrate.some(o => o !== r && o.repo === r.repo && o.branch === r.branch && o.sha !== r.sha);
  }
  return {
    integrate,
    decisions: items.flatMap(({ task, data, reviewOf }) => (data.outputs?.decisions ?? []).map(text => ({ task, text, ...(reviewOf ? { source: source(task), review_of: reviewOf } : {}) }))),
    actions: items.flatMap(({ task, data, reviewOf }) => (data.outputs?.actions ?? []).map(a => ({ task, ...a, ...(reviewOf ? { source: source(task), review_of: reviewOf } : {}) }))),
    checks: items.flatMap(({ task, data }) => (data.outputs?.checks ?? []).map(c => ({ task, ...c, text: c.result ? `${c.name}: ${c.result}${c.note ? ` – ${c.note}` : ''}` : c.name }))),
    warnings: items.filter(i => i.data.outputs_errors.length > 0 || i.data.outputs_warnings?.length).map(({task, data}) => ({task, errors: data.outputs_errors, ...(data.outputs_warnings?.length ? {warnings: data.outputs_warnings} : {})})),
  };
}
