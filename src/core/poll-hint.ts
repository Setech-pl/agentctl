/*
 * Agents that poll a gate or a test run every few seconds spend one turn (and its tokens) per poll: owner decision 2026-11-28 asks
 * for one blocking wait of at most 10 minutes per call instead (`agentctl gate wait --timeout 600`). The preview warns when a prompt
 * asks for polls more often than every 5 minutes.
 */

/** Polls closer together than this are flagged. */
export const POLL_MIN_S = 300;

const UNIT_S: Record<string, number> = { s: 1, sec: 1, secs: 1, second: 1, seconds: 1, sek: 1, sekund: 1, sekundy: 1, m: 60, min: 60, mins: 60, minute: 60, minutes: 60, minut: 60, minuty: 60, h: 3600, hour: 3600, hours: 3600, godz: 3600 };
const UNIT = '(s|secs?|seconds?|sek|sekund[y]?|m|mins?|minutes?|minut[y]?|h|hours?|godz)';
const seconds = (value: string, unit: string | undefined): number => Number(value) * (UNIT_S[(unit ?? 's').toLowerCase()] ?? 1);

/** The phrases of `prompt` that poll more often than every POLL_MIN_S seconds ("sleep 15", "poll every 30 s", "co 20 s"). */
export function frequentPolls(prompt: string): string[] {
  const hits: string[] = [];
  // `sleep 15`, `sleep 20s`, `sleep 2m` (shell loops); `sleep ≤ 10 min` names a ceiling, not a poll, and does not match.
  for (const m of prompt.matchAll(/\bsleep\s+(\d+(?:\.\d+)?)([smh])?\b/gi)) if (seconds(m[1]!, m[2]) < POLL_MIN_S) hits.push(m[0]);
  // "poll every 30 s", "check the gate every 2 minutes", "odpytuj co 20 s", "sprawdzaj co 1 min".
  const verbs = /\b(?:poll\w*|check\w*|watch\w*|wait\w*|query\w*|odpytuj\w*|sprawdza\w*|sprawdź\w*|czekaj\w*)\b[^.\n]{0,60}?\b(?:every|each|co)\s+(\d+(?:\.\d+)?)\s*/gi;
  for (const m of prompt.matchAll(new RegExp(`${verbs.source}${UNIT}\\b`, 'gi'))) if (seconds(m[1]!, m[2]) < POLL_MIN_S) hits.push(m[0].trim());
  return [...new Set(hits)];
}

/** The preview warning for a prompt with frequent polls, or undefined. */
export function pollWarning(prompt: string): string | undefined {
  const hits = frequentPolls(prompt);
  if (hits.length === 0) return undefined;
  const shown = hits.slice(0, 3).map((h) => `"${h}"`).join(', ');
  return `the prompt polls more often than every 5 minutes (${shown}); every poll costs the agent a turn – ask for one blocking wait of at most 10 minutes per call, e.g. "agentctl gate wait --timeout 600" / prompt odpytuje częściej niż co 5 minut; lepiej jedno blokujące czekanie do 10 minut na wywołanie`;
}
