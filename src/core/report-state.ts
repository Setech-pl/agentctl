import type { OutputData, OutputVerdict } from './outputs.ts';
import { pollCacheGet, pollCacheSet } from './poll-cache.ts';
import { dependencyVerdict, parseOutputs, reviewVerdict, reviewVerdictAsOutput } from './outputs.ts';
import { fileVersion } from './file-version.ts';
import { checkReportPath, readReportText } from './report-path.ts';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import type { GlobalConfig } from './config.ts';
import type { TaskRecord } from './taskstore.ts';

export const REPORT_END = '<!-- agentctl:report-end -->';
export function reportFingerprint(file: string): string {
  try { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return ''; }
}
export function attemptFields(record: Pick<TaskRecord, 'report' | 'attempt'>, now: number) {
  return { attempt: (record.attempt ?? 0) + 1, outputsProtocol: 1, attemptId: randomUUID(), attemptStarted: new Date(now).toISOString(), attemptReportBaseline: reportFingerprint(record.report) };
}
export interface ReportState { ready: boolean; exists: boolean; mtime?: number; signature?: string; reason: string; /** The report ends with the explicit report-end directive of this attempt (not only a settled turn). */ sentinel?: boolean; structured?: boolean }

/** What the body of a report says, once read: its hash and the directives the readiness rule looks at. */
interface ReportDigest {
  signature: string;
  lastDirective: string;
  declaredAttempts: string[];
  verdict: OutputVerdict | undefined;
  outputs: OutputData;
  structured: boolean;
}

const digestKey = (file: string, review: boolean) => `report:${review}:${file}`;

function digestReport(config: Pick<GlobalConfig, 'reportSettleS'> & Partial<Pick<GlobalConfig, 'cache'>>, record: TaskRecord, file: string, st: fs.BigIntStats): ReportDigest {
  const version = fileVersion(st);
  const review = Boolean(record.reviewOf);
  const key = digestKey(file, review);
  const hit = pollCacheGet<ReportDigest>(key, version);
  if (hit) return hit;
  const text = config.cache ? readReportText({ cache: config.cache }, record, file) : fs.readFileSync(file, 'utf8');
  let fence: string | null = null, lastDirective = '', hasEndMarker = false;
  const declaredAttempts = new Set<string>();
  for (const line of text.split('\n')) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) { if (!fence) fence = marker; else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null; if (line.trim()) lastDirective = ''; continue; }
    if (line.trim()) lastDirective = fence ? '' : line.trim();
    if (!fence && lastDirective === REPORT_END) hasEndMarker = true;
    if (!fence) { const attempt = /^<!-- agentctl:attempt ([^>]+) -->$/.exec(line.trim())?.[1]; if (attempt) declaredAttempts.add(attempt); }
  }
  const dependency = dependencyVerdict(text, review);
  const first = review ? reviewVerdict(text) : undefined;
  const outputs = parseOutputs(text, { review });
  const digest: ReportDigest = {
    signature: createHash('sha256').update(text).digest('hex'), lastDirective, declaredAttempts: [...declaredAttempts],
    structured: !hasEndMarker && !!dependency && outputs.outputs_valid,
    verdict: first ? reviewVerdictAsOutput(first.first) : dependency, outputs,
  };
  pollCacheSet(key, version, digest);
  return digest;
}

export function invalidateReportDigest(file: string): void {
  for (const review of [false, true]) pollCacheSet(digestKey(file, review), undefined, undefined);
}

/** Authorization is checked on every access, even if the derived report facts are unchanged. */
export function readReportFacts(config: Pick<GlobalConfig, 'cache' | 'reportSettleS'>, record: TaskRecord): Pick<ReportDigest, 'verdict' | 'outputs'> {
  const file = checkReportPath(config, record, record.report, { existing: true });
  return digestReport(config, record, file, fs.lstatSync(file, { bigint: true }));
}

/** Single report readiness rule for status, hooks, history, cohorts and dependency consumers. */
export function inspectReport(config: Pick<GlobalConfig, 'reportSettleS'> & Partial<Pick<GlobalConfig, 'cache'>>, record: TaskRecord, now: number, turnEnded: boolean, file = record.report): ReportState {
  try {
    let st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!st) return { ready: false, exists: false, reason: 'no report' };
    // Authorization is never cached: owners, roots and ancestor components can change.
    if (config.cache) {
      checkReportPath({ cache: config.cache }, record, file, { existing: true });
      st = fs.lstatSync(file, { bigint: true });
    }
    const mtimeMs = Number(st.mtimeNs) / 1_000_000;
    if (!st.isFile() || st.isSymbolicLink()) return { ready: false, exists: true, reason: 'not a regular report' };
    const start = Date.parse(record.attemptStarted ?? record.started);
    if (Number.isFinite(start) && mtimeMs < start) return { ready: false, exists: true, mtime: mtimeMs, reason: 'before current attempt' };
    const { signature, lastDirective, declaredAttempts, structured } = digestReport(config, record, file, st);
    if (record.deliveryStartedAt && signature === record.deliveryReportBaseline && (record.promptDelivery !== 'sent' || record.promptKind === 'followup')) return { ready: false, exists: true, mtime: mtimeMs, signature, reason: 'unchanged before prompt delivery' };
    if (record.attemptReportBaseline && signature === record.attemptReportBaseline) return { ready: false, exists: true, mtime: mtimeMs, signature, reason: 'unchanged from previous attempt' };
    // In-place revisions can retain an older directive after the current one.
    // A previous-attempt-only report remains ineligible, regardless of mtime.
    if (declaredAttempts.length && (!record.attemptId || !declaredAttempts.includes(record.attemptId))) return { ready: false, exists: true, mtime: mtimeMs, signature, reason: 'different report attempt' };
    const sentinel = lastDirective === REPORT_END;
    const copiedComplete = file === record.report && signature === record.reportCompleteHash;
    const ended = turnEnded || (!!record.turnEndedAt && Date.parse(record.turnEndedAt) >= (Number.isFinite(start) ? start : 0) && (config.reportSettleS === 0 || Date.parse(record.turnEndedAt) >= Math.floor(mtimeMs)));
    const ready = sentinel || structured || copiedComplete || (ended && (config.reportSettleS === 0 || now - mtimeMs >= config.reportSettleS * 1000));
    return { ready, exists: true, mtime: mtimeMs, signature, sentinel, structured, reason: ready ? sentinel ? 'report-end marker' : structured ? 'verdict and outputs' : 'settled after turn end' : 'incomplete: awaiting report-end or settled turn end' };
  } catch (error) { return { ready: false, exists: false, reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'no report' : error instanceof Error ? error.message : 'no report' }; }
}
