import path from 'node:path';
import type { QuarantineEntry } from '../tests/regression/catalog.ts';

/*
 * Known-failure quarantine (GATEFIX0296). An entry in QUARANTINE (tests/regression/catalog.ts) names one test (file + exact title),
 * why it fails, who owns the fix, who reviewed the entry and when it expires. The gate prints QUARANTINED for every active
 * entry, a quarantined failure never fails the build but is printed and recorded, any other failure still fails it, and an
 * expired or incomplete entry fails every gate tier and `npm run regression`.
 */
export const MAX_QUARANTINE_DAYS = 30;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const day = (iso: string): number => Date.parse(`${iso}T00:00:00Z`);
export const todayUtc = (now = Date.now()): string => new Date(now).toISOString().slice(0, 10);

export interface TestFailure { file: string; name: string }
export interface QuarantineHit { entry: QuarantineEntry; failure: TestFailure }

/** Problems that fail the gate: incomplete or unreviewed entries, bad dates, windows over 30 days and expired entries. */
export function quarantineProblems(entries: QuarantineEntry[], today: string): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const e of entries) {
    const who = e.id || '(no id)';
    if (!e.id || ids.has(e.id)) problems.push(`${who}: missing or duplicate id`);
    ids.add(e.id);
    for (const key of ['file', 'test', 'reason', 'owner', 'reviewer'] as const) if (!e[key]?.trim()) problems.push(`${who}: ${key} is required`);
    if (e.owner && e.owner === e.reviewer) problems.push(`${who}: the reviewer must not be the owner`);
    if (!DATE.test(e.added ?? '') || Number.isNaN(day(e.added))) problems.push(`${who}: added must be YYYY-MM-DD`);
    if (!DATE.test(e.expires ?? '') || Number.isNaN(day(e.expires))) { problems.push(`${who}: expires must be YYYY-MM-DD`); continue; }
    if (day(e.expires) - day(e.added) > MAX_QUARANTINE_DAYS * 86_400_000) problems.push(`${who}: expires more than ${MAX_QUARANTINE_DAYS} days after it was added`);
    if (day(e.expires) < day(today)) problems.push(`${who}: EXPIRED on ${e.expires} (${e.file} › ${e.test}); fix the test or renew the entry with a new review`);
  }
  return problems;
}

/** Real failures of a Node test run (gate reporter events): a parent that failed only because a subtest failed is not one. */
export function failuresFromEvents(events: { type: string; data: any }[], cwd = process.cwd()): TestFailure[] {
  return events.filter(e => e.type === 'test:fail' && e.data?.details?.error?.failureType !== 'subtestsFailed')
    .map(e => ({ file: e.data.file ? path.relative(cwd, e.data.file) : '', name: String(e.data.name) }));
}

/** Failures matched by an active entry (same file, exact title) are quarantined; everything else still fails. */
export function splitFailures(failures: TestFailure[], entries: QuarantineEntry[]): { quarantined: QuarantineHit[]; rest: TestFailure[] } {
  const quarantined: QuarantineHit[] = [], rest: TestFailure[] = [];
  for (const failure of failures) {
    const entry = entries.find(e => e.file === failure.file && e.test === failure.name);
    if (entry) quarantined.push({ entry, failure }); else rest.push(failure);
  }
  return { quarantined, rest };
}

export const quarantineLine = (e: QuarantineEntry, note: string): string =>
  `QUARANTINED ${e.id} ${e.file} › ${e.test} – ${note}; reason: ${e.reason}; owner ${e.owner}, reviewed by ${e.reviewer}, expires ${e.expires}`;

/**
 * Gate verdict of one test suite run: a clean exit passes; a failed run passes only when every failure was quarantined, or when
 * every unquarantined failure belongs to a file whose retry passed. A crash without a parsable failure always fails.
 */
export function suiteFails(code: number, split: { quarantined: QuarantineHit[]; rest: TestFailure[] }, retryFailed: boolean): boolean {
  if (code === 0) return false;
  if (!split.rest.length) return !split.quarantined.length;
  return retryFailed || split.rest.some(f => !f.file);
}
