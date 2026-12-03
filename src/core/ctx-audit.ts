import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GlobalConfig } from './config.ts';
import { findRecordAnywhere } from './taskstore.ts';
import { AgentctlError } from './util.ts';

/*
 * CTX0278-AUDIT: what an agent pays for before it does any work. Always-loaded files are the repository CLAUDE.md with its `@`
 * imports, every CLAUDE.md of the parent folders (Claude Code loads them all) and AGENTS.md; must-read docs are the files that an
 * always-loaded rule tells the agent to read before working ("read X before …", "przeczytaj X przed …").
 */

export const CTX_LIMITS = { alwaysKb: 12, mustReadKb: 20, singleKb: 30 } as const;
/** Rough tokens of a text file: 4 bytes per token (Markdown, English/Polish). */
export const estTokens = (bytes: number): number => Math.ceil(bytes / 4);

export interface CtxFile { path: string; kind: 'always' | 'must-read'; bytes: number; tokens: number; via?: string }
export interface CtxAudit { root: string; files: CtxFile[]; alwaysBytes: number; mustReadBytes: number; alwaysTokens: number; mustReadTokens: number; warnings: string[] }

const kb = (bytes: number): string => (bytes / 1024).toFixed(1);
const size = (file: string): number | undefined => { try { const st = fs.statSync(file); return st.isFile() ? st.size : undefined; } catch { return undefined; } };
const read = (file: string): string => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

/** `@path` imports of a CLAUDE.md (outside code spans and fences): `@AGENTS.md`, `@docs/rules.md`, `@~/x.md`. */
export function claudeImports(text: string): string[] {
  const out: string[] = [];
  let fence = false;
  for (const raw of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) { fence = !fence; continue; }
    if (fence) continue;
    const line = raw.replace(/`[^`]*`/g, '');
    for (const m of line.matchAll(/(?:^|\s)@((?:~\/|\.{1,2}\/|\/)?[\w.-]+(?:\/[\w.-]+)*)/g)) if (/\.[a-z0-9]+$/i.test(m[1]!) || m[1]!.includes('/')) out.push(m[1]!);
  }
  return out;
}

const RULE = /\b(?:read|przeczytaj|czytaj)\b[^\n]*\b(?:before|przed)\b|\b(?:before|przed)\b[^\n]*\b(?:read|przeczytaj|czytaj)\b/i;

/** Files a rule line tells the agent to read before working: Markdown links and backticked or bare paths of existing files. */
export function mustReadRefs(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (!RULE.test(line)) continue;
    for (const m of line.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)|`([^`\s]+\.[a-z0-9]+)`|(?:^|\s)((?:[\w.-]+\/)*[\w.-]+\.(?:md|txt|ya?ml|json))(?=[\s,.;:)]|$)/gi)) {
      const ref = m[1] ?? m[2] ?? m[3];
      if (ref && !/^[a-z]+:\/\//i.test(ref)) out.push(ref);
    }
  }
  return out;
}

const expand = (ref: string, from: string): string => ref.startsWith('~/') ? path.join(os.homedir(), ref.slice(2)) : path.resolve(from, ref);

/** The parent folders whose CLAUDE.md Claude Code loads too: from the parent of `root` up to the home folder (or `/`). */
function parentClaudeFiles(root: string, stopAt: string | undefined): string[] {
  const out: string[] = [];
  let dir = path.dirname(root);
  const home = stopAt ?? os.homedir();
  for (;;) {
    const f = path.join(dir, 'CLAUDE.md');
    if (size(f) !== undefined) out.push(f);
    if (dir === home || dir === path.dirname(dir)) break;
    dir = path.dirname(dir);
  }
  return out;
}

export function auditContext(root: string, opts: { stopAt?: string } = {}): CtxAudit {
  root = path.resolve(root);
  const files: CtxFile[] = [];
  const seen = new Set<string>();
  const add = (file: string, kind: CtxFile['kind'], via?: string): boolean => {
    const real = path.resolve(file);
    const bytes = size(real);
    if (bytes === undefined || seen.has(real)) return false;
    seen.add(real);
    files.push({ path: real, kind, bytes, tokens: estTokens(bytes), ...(via ? { via: path.relative(root, via) || path.basename(via) } : {}) });
    return true;
  };
  const always = (file: string, via?: string, depth = 0): void => {
    if (!add(file, 'always', via) || depth >= 5) return;
    for (const ref of claudeImports(read(file))) always(expand(ref, path.dirname(file)), file, depth + 1);
  };
  always(path.join(root, 'CLAUDE.md'));
  for (const f of parentClaudeFiles(root, opts.stopAt)) always(f);
  always(path.join(root, 'AGENTS.md'));
  for (const f of files.filter((x) => x.kind === 'always')) {
    for (const ref of mustReadRefs(read(f.path))) {
      for (const base of [path.dirname(f.path), root]) if (add(expand(ref, base), 'must-read', f.path)) break;
    }
  }
  const sum = (k: CtxFile['kind']) => files.filter((f) => f.kind === k).reduce((n, f) => n + f.bytes, 0);
  const alwaysBytes = sum('always'), mustReadBytes = sum('must-read');
  const warnings: string[] = [];
  if (alwaysBytes > CTX_LIMITS.alwaysKb * 1024) warnings.push(`always-loaded ${kb(alwaysBytes)} KB > ${CTX_LIMITS.alwaysKb} KB`);
  if (mustReadBytes > CTX_LIMITS.mustReadKb * 1024) warnings.push(`must-read ${kb(mustReadBytes)} KB > ${CTX_LIMITS.mustReadKb} KB`);
  for (const f of files) if (f.bytes > CTX_LIMITS.singleKb * 1024) warnings.push(`${path.relative(root, f.path) || f.path} ${kb(f.bytes)} KB > ${CTX_LIMITS.singleKb} KB`);
  return { root, files, alwaysBytes, mustReadBytes, alwaysTokens: estTokens(alwaysBytes), mustReadTokens: estTokens(mustReadBytes), warnings };
}

/** The one-line budget of the `new`/`queue` preview. */
export function ctxBudgetLine(a: CtxAudit): string {
  return `context budget: always ${kb(a.alwaysBytes)} KB, must-read ${kb(a.mustReadBytes)} KB${a.warnings.length ? ` ⚠ ${a.warnings.join('; ')}` : ''}`;
}

export function renderCtxAudit(a: CtxAudit): string[] {
  const rel = (p: string) => (p.startsWith(a.root + path.sep) ? path.relative(a.root, p) : p);
  const lines = [`${a.root}`];
  for (const f of a.files) lines.push(`  ${f.kind.padEnd(9)} ${kb(f.bytes).padStart(6)} KB ~${String(f.tokens).padStart(6)} tok  ${rel(f.path)}${f.via ? ` (via ${f.via})` : ''}`);
  lines.push(`  total: always ${kb(a.alwaysBytes)} KB ~${a.alwaysTokens} tok, must-read ${kb(a.mustReadBytes)} KB ~${a.mustReadTokens} tok`);
  for (const w of a.warnings) lines.push(`  warning: ${w}`);
  return lines;
}

/** `--repo R | --task T`: a folder (default the current one), or the worktree of every repository of a task. */
export function ctxAuditTargets(config: GlobalConfig, opts: { repo?: string; task?: string }, cwd = process.cwd()): CtxAudit[] {
  if (opts.repo && opts.task) throw new AgentctlError('ctx audit: give --repo or --task, not both');
  if (opts.task) {
    const record = findRecordAnywhere(config, opts.task);
    if (!record) throw new AgentctlError(`ctx audit: no task ${opts.task}`);
    const roots = [...new Set(record.repos.map((r) => r.worktree).filter((w) => fs.existsSync(w)))];
    if (!roots.length) throw new AgentctlError(`ctx audit: the worktree of ${record.task} is gone`);
    return roots.map((r) => auditContext(r));
  }
  const root = path.resolve(cwd, opts.repo ?? '.');
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new AgentctlError(`ctx audit: ${root} is not a folder`);
  return [auditContext(root)];
}
