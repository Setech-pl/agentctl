import { PROVIDER_QUOTA_PATTERN } from '../quota-error.ts';
import type { AgentSettings } from '../config.ts';

/** A line that opens with the braille spinner agy draws next to its status ("⣾  Generating...", "⣻  Editing files...", "⣽  Automated pipelines… 19s"). */
const SPINNER = '^\\s*[⠀-⣿]\\s{1,3}\\S[^\\n]*(?:\\.\\.\\.|…)(?:\\s+(?:\\d+h\\s*)?(?:\\d+m\\s*)?\\d+s)?\\s*$';

/**
 * Antigravity CLI (agy) 1.5.24 screens captured on 2026-12-04 in a tmux window (test/fixtures/agy/*.txt):
 * - idle: the composer between two full-width rules ("> Accept-edits mode: file edits auto-approved (shift+tab to cycle)" before the first prompt,
 *   ">" after a turn) and the footer "? for shortcuts" with "accept-edits · Gemini 4 Hydrogen · low" on the right;
 * - working: the spinner line above the composer and the footer "esc to cancel";
 * - folder trust: "Do you trust the contents of this project?" / "> Yes, I trust this folder" (a human answers it; agentctl never does);
 * - a write outside the worktree: "Reason: outside workspace" / "Allow creation of this file?" (agentctl passes --add-dir for the report folder);
 * - shell approval (accept-edits asks before every command): "Requesting permission for:" … "Run this command?" with a numbered menu and
 *   "↑/↓ Navigate · tab Amend";
 * - a prompt sent while busy is queued: "▸ <text> (alt+m to send immediately)" and the footer "Press up to edit queued messages".
 * Limit and overload texts come from the agy 1.5.24 changelog (`agy changelog`), not from a screen: "You have exhausted your quota on this model.",
 * "Model unavailable (attempt 2/10), retrying in 12s", MODEL_CAPACITY_EXHAUSTED. The background-task tray was not seen on a screen (best guess).
 */
export function agySettings(): AgentSettings {
  return {
    acceptsBusyPrompt: true,
    flags: [],
    effortArgs: [],
    readyPattern: '^\\? for shortcuts',
    readyTimeout: 60,
    trustTimeout: 600,
    trustPattern: 'Do you trust the contents of this project\\?|Yes, I trust this folder',
    // Not signed in: agy opens its sign-in flow (a human finishes it in the browser). agentctl never answers it.
    dialogPattern: 'Please sign in|Sign in with Google|Choose (?:a|your) sign-in method',
    workingPattern: `^esc to cancel\\b|${SPINNER}`,
    deliveryPattern: `^\\s*●\\s|${SPINNER}`,
    interruptKey: 'Escape',
    // Shell commands ("Run this command?") and a file write outside the worktree ("Reason: outside workspace" / "Allow creation of this file?").
    approvalPattern: 'Requesting permission for:|^\\s*Run this command\\?|Yes, run command|↑/↓ Navigate · tab Amend|^\\s*Allow (?:creation|edits?|changes|deletion) (?:of|to) this file\\?|^\\s*Reason: outside workspace|↑/↓ Navigate · f full diff',
    questionPattern: '^\\s*Waiting for your (?:answer|input)\\b|↑/↓ Navigate · enter Submit',
    limitPatterns: [
      PROVIDER_QUOTA_PATTERN,
      '^[\\s⎿●•■⚠!*>-]*(?:Error: )?You have exhausted your quota\\b',
      '^[\\s⎿●•■⚠!*>-]*(?:Error: )?[^\\n]*\\bRESOURCE_EXHAUSTED\\b',
    ],
    overloadPatterns: ['^[\\s⎿●•■⚠!*>-]*Model unavailable \\(attempt \\d+/\\d+\\)', '^[\\s⎿●•■⚠!*>-]*[^\\n]*\\bMODEL_CAPACITY_EXHAUSTED\\b'],
    backgroundPatterns: ['^\\s*[·•▸]?\\s*\\d+ background (?:tasks?|commands?) running\\b'],
    footerPatterns: [
      '^\\? for shortcuts',
      '^esc to cancel\\b',
      '(?:accept-edits|default|plan|auto) · Gemini',
      'Auto is now the default agent mode',
      'Press Shift\\+Tab to switch agent modes',
      '^\\s*┃\\s*esc to dismiss',
      'Accept-edits mode: file edits auto-approved',
      'Press up to edit queued messages',
      '\\(alt\\+m to send immediately\\)',
      '^>\\s*$',
    ],
  };
}
