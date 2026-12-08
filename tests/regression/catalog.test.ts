import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { BUGS, NOT_BUGS, QUARANTINE } from './catalog.ts';
import type { QuarantineEntry } from './catalog.ts';
import { failuresFromEvents, quarantineLine, quarantineProblems, splitFailures, suiteFails, todayUtc } from '../../scripts/quarantine.ts';
import { PREVIOUS_RELEASE, groupScenarios, parseSummary, renderCatalog } from '../../scripts/regression.ts';
import type { Proof } from '../../scripts/regression.ts';

const root = path.resolve(import.meta.dirname, '../..');
const titlesOf = (file: string): string[] => [...fs.readFileSync(path.join(root, 'tests', file), 'utf8').matchAll(/\b(?:it|test|describe)(?:\.\w+)?\(\s*[`'"](.*?)[`'"]\s*,/gm)].map(m => m[1]!);
const proofFile = path.join(root, 'tests/regression/prefix-proof.json');
const proof: Proof = fs.existsSync(proofFile) ? JSON.parse(fs.readFileSync(proofFile, 'utf8')) : {};

it('every catalog entry is unique, complete and names a scenario that exists', () => {
  const ids = BUGS.map(b => b.id);
  assert.equal(new Set(ids).size, ids.length, 'duplicate bug id');
  for (const bug of BUGS) {
    assert.ok(bug.symptom.length > 20 && !bug.symptom.includes('\n'), `${bug.id}: one-line symptom`);
    assert.ok(bug.scenarios.length > 0, `${bug.id}: no scenario`);
    assert.ok(PREVIOUS_RELEASE[bug.fixedIn], `${bug.id}: unknown fixedIn ${bug.fixedIn}`);
    for (const sc of bug.scenarios) {
      assert.ok(fs.existsSync(path.join(root, 'tests', sc.file)), `${bug.id}: ${sc.file} is missing`);
      if (sc.name) assert.ok(titlesOf(sc.file).some(t => new RegExp(sc.name!).test(t)), `${bug.id}: no test title of ${sc.file} matches /${sc.name}/`);
    }
  }
});

it('scenario files written for this suite are all referenced by the catalog', () => {
  const referenced = new Set(BUGS.flatMap(b => b.scenarios.map(sc => sc.file)));
  for (const file of fs.readdirSync(path.join(root, 'tests/regression')).filter(f => f.endsWith('.test.ts') && f !== 'catalog.test.ts')) assert.ok(referenced.has(`regression/${file}`), `${file} is not in the catalog`);
});

it('every P-number and named identifier in the 0.18.x/0.19.x CHANGELOG is a catalogued bug or an explained non-bug', () => {
  const log = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  const released = log.slice(log.indexOf('## [0.19.4]'), log.indexOf('## [0.17.4]'));
  const known = new Set([...BUGS.map(b => b.id.split('-')[0]!), ...BUGS.flatMap(b => b.id.match(/^(P\d+)/) ?? []), ...Object.keys(NOT_BUGS)]);
  const mentioned = new Set(released.match(/\bP\d{1,3}\b/g) ?? []);
  const missing = [...mentioned].filter(id => !known.has(id)).sort();
  assert.deepEqual(missing, [], `identifiers without a regression scenario or a NOT_BUGS reason: ${missing.join(', ')}`);
  for (const id of ['L1', 'X1', 'X2', 'X3', 'X4']) assert.ok(BUGS.some(b => b.id === id), `${id} missing`);
  for (const id of Object.keys(NOT_BUGS)) assert.ok(!BUGS.some(b => b.id === id), `${id} is both a bug and a non-bug`);
});

it('no scenario passes on its pre-fix baseline', () => {
  for (const bug of BUGS) {
    const record = proof[bug.id];
    if (record) assert.notEqual(record.outcome, 'PASSES', `${bug.id} passes on ${record.rev}: it does not reproduce the bug`);
    if (record) assert.equal(record.rev, bug.proofAgainst ?? PREVIOUS_RELEASE[bug.fixedIn], `${bug.id}: proof was taken on ${record.rev}`);
  }
});

it('CATALOG.md is the rendering of the catalog and the proof file (npm run regression -- --catalog)', () => {
  assert.equal(fs.readFileSync(path.join(root, 'tests/regression/CATALOG.md'), 'utf8'), renderCatalog(proof));
});

it('AGENTS.md and CONTRIBUTING-level rules require a scenario and a catalog line for every bug fix', () => {
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.match(agents, /tests\/regression\/CATALOG\.md/);
  assert.match(agents, /every bug fix/i);
});

it('scenario runs are grouped per file and a scenario without a name selects the whole file', () => {
  const runs = groupScenarios([
    { id: 'A', symptom: '', fixedIn: '0.19.4', scenarios: [{ file: 'x.test.ts', name: 'one' }] },
    { id: 'B', symptom: '', fixedIn: '0.19.4', scenarios: [{ file: 'x.test.ts', name: 'two' }, { file: 'y.test.ts' }] },
    { id: 'C', symptom: '', fixedIn: '0.19.4', scenarios: [{ file: 'y.test.ts', name: 'three' }] },
  ]);
  assert.deepEqual(runs, [{ file: 'x.test.ts', name: '(?:one)|(?:two)' }, { file: 'y.test.ts' }]);
  assert.deepEqual(parseSummary('ℹ tests 5\nℹ pass 4\nℹ fail 1\nℹ skipped 2\n'), { pass: 4, fail: 1, skipped: 2 });
});

const entry = (over: Partial<QuarantineEntry> = {}): QuarantineEntry => ({ id: 'Q-1', file: 'tests/x.test.ts', test: 'a flaky test', reason: 'races the host clock', owner: 'alice', reviewer: 'bob', added: '2026-12-01', expires: '2026-12-20', ...over });

it('GATEFIX0296-QUARANTINE: every quarantine entry is reviewed, unexpired, names one existing test and no catalogued scenario', () => {
  assert.deepEqual(quarantineProblems(QUARANTINE, todayUtc()), []);
  for (const q of QUARANTINE) {
    assert.ok(fs.existsSync(path.join(root, q.file)), `${q.id}: ${q.file} is missing`);
    assert.ok(titlesOf(path.relative('tests', q.file)).includes(q.test), `${q.id}: no test of ${q.file} is titled ${q.test}`);
    const scenario = BUGS.find(b => b.scenarios.some(sc => `tests/${sc.file}` === q.file && (!sc.name || new RegExp(sc.name).test(q.test))));
    assert.equal(scenario, undefined, `${q.id}: ${q.test} is the regression scenario of ${scenario?.id}; a fixed bug cannot be quarantined`);
  }
});

it('GATEFIX0296-QUARANTINE: an expired, incomplete, self-reviewed or over-long entry fails; a valid one is active up to its expiry day', () => {
  assert.deepEqual(quarantineProblems([entry()], '2026-12-20'), [], 'active on its expiry day');
  assert.match(quarantineProblems([entry()], '2026-12-21').join('\n'), /Q-1: EXPIRED on 2026-12-20/);
  assert.match(quarantineProblems([entry({ reviewer: 'alice' })], '2026-12-08').join('\n'), /reviewer must not be the owner/);
  assert.match(quarantineProblems([entry({ reason: ' ' })], '2026-12-08').join('\n'), /reason is required/);
  assert.match(quarantineProblems([entry({ expires: '2027-01-15' })], '2026-12-08').join('\n'), /more than 30 days/);
  assert.match(quarantineProblems([entry({ expires: 'soon' })], '2026-12-08').join('\n'), /expires must be YYYY-MM-DD/);
  assert.match(quarantineProblems([entry(), entry()], '2026-12-08').join('\n'), /duplicate id/);
  assert.match(quarantineLine(entry(), 'active'), /^QUARANTINED Q-1 tests\/x\.test\.ts › a flaky test – active; reason: races the host clock; owner alice, reviewed by bob, expires 2026-12-20$/);
});

it('GATEFIX0296-QUARANTINE: only a failure of exactly the quarantined test passes the gate; anything else, or a crash, still fails it', () => {
  const cwd = '/repo';
  const fail = (file: string, name: string, failureType = 'testCodeFailure') => ({ type: 'test:fail', data: { file: `${cwd}/${file}`, name, details: { error: { failureType } } } });
  const events = [fail('tests/x.test.ts', 'a flaky test'), fail('tests/x.test.ts', 'suite', 'subtestsFailed'), { type: 'test:pass', data: { name: 'ok' } }];
  const failures = failuresFromEvents(events, cwd);
  assert.deepEqual(failures, [{ file: 'tests/x.test.ts', name: 'a flaky test' }], 'a parent failing only through its subtest is not a failure of its own');
  const only = splitFailures(failures, [entry()]);
  assert.equal(only.quarantined.length, 1);
  assert.equal(suiteFails(1, only, false), false, 'a run whose only failure is quarantined passes');
  const other = splitFailures(failuresFromEvents([...events, fail('tests/x.test.ts', 'a flaky test 2')], cwd), [entry()]);
  assert.deepEqual(other.rest, [{ file: 'tests/x.test.ts', name: 'a flaky test 2' }], 'titles match exactly, not as a prefix');
  assert.equal(suiteFails(1, other, true), true, 'another failure that fails its retry fails the gate');
  assert.equal(suiteFails(1, other, false), false, 'another failure that passes its retry is the existing retry rule');
  assert.equal(suiteFails(1, splitFailures(failures, []), true), true, 'without an entry the same failure fails');
  assert.equal(suiteFails(1, { quarantined: [], rest: [] }, false), true, 'a crash without a parsable failure fails');
  assert.equal(suiteFails(0, { quarantined: [], rest: [] }, false), false);
});
