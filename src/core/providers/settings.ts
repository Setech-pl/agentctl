import { PROVIDER_QUOTA_PATTERN } from '../quota-error.ts';
import type { AgentSettings } from '../config.ts';
import { kimiSettings } from './kimi-settings.ts';
import { agySettings } from './agy-settings.ts';
import type { ProviderId } from './types.ts';

/** The mark that opens the line an agent prints for an error: bullets, tree corners, warning signs. */
const LINE_MARK = '^[\\s⎿●•■⚠!*>-]*';

const BACKGROUND_CLAUDE = '[·⏵▸].*\\b\\d+ (?:shells?|monitors?)\\b(?: still running)?';

/**
 * Claude Code's first-run screens, and any startup notice that waits for a key (a fresh CLAUDE_CONFIG_DIR, as the claude-glm wrapper uses, shows them
 * before the folder-trust dialog): "Let's get started." / "Choose the text style that looks best with your terminal" with the theme list
 * ("❯ ✔ Dark mode …", "Syntax theme: …"), "Security notes: … Press Enter to continue…", the login method choice. A human answers them; agentctl never does.
 * "What's new" is deliberately not here: the main screen's banner box carries it.
 */
const STARTUP_DIALOG_CLAUDE = 'Let.s get started|Choose the text style|Syntax theme:|Security notes:|Press (?:Enter|any key) to continue|Select login method|Paste code here if prompted';

/** A selection prompt about auto mode ("Enable auto mode?" with a numbered menu). The banner "Auto mode is now … default permission mode." is no question. */
const AUTO_MODE_PROMPT = '\\bauto mode\\b[^\\n]*\\?[^\\n]*\\n(?:[^\\n]*\\n){0,8}?[^\\n]*❯\\s*\\d+\\.';

/** The Claude Code screen patterns; `glm` (the claude-glm wrapper) shows the same TUI, so it shares them. */
const CLAUDE_SCREEN: AgentSettings = {
  acceptsBusyPrompt: true,
  flags: [],
  effortArgs: ['--effort', '{effort}'],
  // Claude Code 2.1.309 idle screen: the input box line "❯ Try ...". The trust dialog also uses "❯", but with "1. Yes", and the theme picker of
  // the first-run onboarding marks its selected row "❯ ✔ Dark mode" (P95): neither is an input box.
  readyPattern: '^\\s*❯\\s(?!\\d+\\.|[✔✓])',
  readyTimeout: 60,
  trustTimeout: 600,
  trustPattern: 'Quick safety check|Yes, I trust this folder',
  dialogPattern: STARTUP_DIALOG_CLAUDE,
  workingPattern: 'esc to interrupt|^\\s*(?:⏺\\s+)?Running(?:\\s|…|\\.\\.\\.)|^\\s*[✶✻✽✢·*]\\s+[^\\n]+(?:…|\\.\\.\\.)\\s*\\([^\\n]*(?:\\d+(?:\\.\\d+)?s\\s*·|thinking|tokens)[^\\n]*\\)',
  deliveryPattern: '^\\s*⏺|● got:',
  interruptKey: 'Escape',
  footerPatterns: [
    '\\? for shortcuts',
    '^\\s*(⏵⏵|▸▸|⏸)',
    'shift\\+tab to cycle',
    // Informational chrome: the auto-mode banner and the MCP warning (G3, G5) never block readiness.
    "Auto mode is now Claude Code.s default permission mode",
    '⚠\\s*\\d+ MCP servers? needs? authentication',
    '^\\s*[❯>]\\s*(Try ".*")?$',
  ],
  // AskUserQuestion dialog footer, and the footer of a permission dialog ("Esc to cancel · Tab to amend").
  questionPattern: `Enter to select\\b.*Esc to cancel|Esc to cancel · Tab to amend|${AUTO_MODE_PROMPT}`,
  // Strings of the 2.1.309 binary: "You've hit your session limit" / "weekly limit" / "<model> limit" / "monthly spend limit" (+ " · resets …"),
  // "Usage limit reached", "You're out of extra usage". The 429 line is also printed for a passing capacity problem (lower confidence).
  limitPatterns: [
      PROVIDER_QUOTA_PATTERN,
    `${LINE_MARK}You.ve hit your .{0,60}limit`,
    `${LINE_MARK}Usage limit reached`,
    `${LINE_MARK}You.re out of extra usage`,
    `${LINE_MARK}(?:API Error: )?Request rejected \\(429\\)`,
  ],
  // Claude Code 2.1.309 footer "⏵⏵ auto mode on · 1 shell, 6 monitors" and the lines "… · 1 shell, 6 monitors still running". A "·" or "⏵⏵" on the same
  // line keeps a sentence of the conversation ("ran 2 shells") from counting.
  overloadPatterns: ['^\\s*⎿\\s*API Error:\\s*529(?:\\s|$)', '^\\s*⎿\\s*(?:API Error:\\s*)?Overloaded(?:[.:]|$)'],
  backgroundPatterns: ['^\\s*\\d+ (?:monitors?|shells?)(?:, \\d+ (?:monitors?|shells?))? still running\\b', BACKGROUND_CLAUDE, '[·⏵].*\\b\\d+ background\\b'],
};

const SETTINGS: Record<ProviderId, AgentSettings> = {
  claude: CLAUDE_SCREEN,
  glm: CLAUDE_SCREEN,
  kimi: kimiSettings(),
  agy: agySettings(),
  codex: {
    acceptsBusyPrompt: true,
    flags: [],
    effortArgs: ['-c', 'model_reasoning_effort={effort}'],
    // Codex 0.166.0 idle screen: "› Ask Codex to do anything" and the footer "? for shortcuts".
    readyPattern: '^›\\s(?!\\d+\\.)|\\? for shortcuts',
    readyTimeout: 60,
    trustTimeout: 600,
    trustPattern: 'Trust this folder\\?|Folder settings can run code automatically',
    // The "Update available" modal (a numbered menu, so deliberately not the ready pattern): a human answers it, agentctl never does.
    dialogPattern: 'Update available|Skip until next version',
    workingPattern: 'esc to interrupt',
    deliveryPattern: '^\\s*[•■]|● got:',
    interruptKey: 'Escape',
    // Codex 0.166.0 footer: "GPT-6.1-Sol low · <dir> · <title>" (0.167+: "GPT-6.2-Sol medium Fast · <dir>") and "? for shortcuts … ⚠ 1 warning · f2 to view".
    footerPatterns: [
      '\\? for shortcuts',
      '⚠ \\d+ warnings?',
      'f2 to view',
      '^\\s*[\\w.-]+ (low|medium|high|xhigh|minimal|none)(?: [\\w.+-]+){0,2} · ',
      '^\\s*›\\s*(Ask Codex to do anything)?\\s*$',
      'Queued follow-up inputs|⇧.? (edit last queued message|to answer)',
    ],
    // A pending request_user_input question the agent waits on: "? Which color…" with options, then "• Waiting for your answer.";
    // and the footer of an approval dialog ("Would you like to run the following command?" … "Press enter to confirm or esc to cancel").
    questionPattern: 'Waiting for your answer|Press enter to confirm or esc to cancel',
    // A collapsed request_user_input_async question ("? 1 question · 8s / ⇧← to answer"): the turn runs on and may finish
    // without an answer (P65: DEV-MARK-1, 2026-11-07), so it is a wait only once the agent is no longer working.
    asyncQuestionPattern: '^\\s*\\?\\s+\\d+ questions?\\b|to answer\\s*$',
    // Strings of the 0.166.0 binary (the apostrophe there is U+2019): "You've hit your usage limit. …", "Usage limit reached",
    // "You're out of credits", "Your workspace is out of credits", "You hit your spend cap …".
    limitPatterns: [
      PROVIDER_QUOTA_PATTERN,
      `${LINE_MARK}You.ve hit your usage limit`,
      `${LINE_MARK}Usage limit reached`,
      `${LINE_MARK}You.re out of credits`,
      `${LINE_MARK}Your workspace is out of credits`,
      `${LINE_MARK}You hit your spend cap`,
    ],
    // Codex 0.166.0 has "background terminals" (/ps lists them, /stop ends them, "Waiting for background terminal"). The exact footer text with a
    // count was not seen on a screen: this pattern is a best guess, see the README.
    overloadPatterns: ['^\\s*■\\s*Selected model is at capacity(?:\\.|$)'],
    backgroundPatterns: ['\\b\\d+ background terminals?\\b'],
  },
};


export function defaultSettings(id: ProviderId): AgentSettings { return structuredClone(SETTINGS[id]); }
