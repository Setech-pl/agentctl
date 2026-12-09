import { createHash } from 'node:crypto';
import { storedForm } from './paste-wrapper.ts';
import type { DeliveryAgent } from './paste-wrapper.ts';

/*
 * The input field of the agent as an exact area of the screen: from its structural upper edge to its structural lower edge,
 * with every line in between (empty lines included). agentctl does not infer from it whose text it is. It only asks two things:
 *  - right after our own paste: does the area show this paste (`pasteImage`), and is it the same, byte for byte, before every Enter;
 *  - for `send --enter-only`: is the area, byte for byte, what the human was shown in the preview and what was recorded after our paste.
 * A difference, an unreadable area or an unrecognised shape means: no Enter.
 */

/** Structural border: its column and width must match the composer's top border. */
const BORDER = /^[─━═╌╍┄┅┈┉]{3,}$/u;
/**
 * SENDREMOTE0309: Claude Code scrolls a composer taller than its window (a long message on a narrow pane, e.g. a detached 80x24 remote window):
 * the top border then reads "─── ↑ 2 more ───…" and the ❯ row is above it; the bottom border may read "─── ↓ 1 more ───…".
 */
const CLAUDE_SCROLL_BORDER = /^─{3} ([↑↓]) \d+ more ─{3,}$/u;
const CLAUDE_SCROLL_ROW = /^↑ \d+ more$/;
/** Model row of the Codex footer: "GPT-6.1-Sol low · <dir>"; 0.167+ may add a service tier after the effort ("GPT-6.2-Sol medium Fast · <dir>"). */
const CODEX_MODEL = /^  [\w.-]+ (?:low|medium|high|xhigh|minimal|none)(?: [\w.+-]+){0,2} · .+$/;
const CODEX_STATUS = /^ *(?:⚠ \d+ warnings? · f2 to view)?$/;
const CODEX_HINT = /^  (?:← for agents · )?(?:\? for shortcuts(?:\s+.*)?|tab to queue message)$/;
const CODEX_BACKGROUND = /^\s*(?:[⏵•·]\s*)?\d+ background terminals? running(?:\s*·.*)?$/i;
/** A paste the TUI folded into one placeholder: "[Pasted text #2 +7 lines]" (Claude Code), "[Pasted Content 1004 chars]" (Codex). */
const PLACEHOLDER = /^\[Pasted (?:text|content)\b[^\]\n]*\]$/i;
/** What an agent shows in an empty field (a suggestion, the placeholder) and the options of a dialog: not a draft (see screenMetadata). */
const NOT_A_DRAFT = /^Try\s|^Ask Codex to do anything$|^\d+\.|^Accept-edits mode: file edits auto-approved\b/;

const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 24);

/** top is the structural upper edge: Claude border, or Codex prompt row; bottom (Kimi) is the row of the lower border. */
export interface FieldCapture { area: string[]; readable: boolean; top?: number; bottom?: number; reason?: string }

/**
 * A capture as plain rows: no CSI/OSC escape sequences (a cursor or colour code before the marker), no carriage returns (CRLF).
 * A plain `capture-pane -p` has neither; a styled capture or a relayed remote screen can.
 */
export function plainScreen(screen: string): string {
  // eslint-disable-next-line no-control-regex
  return screen.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g, '').replace(/\r/g, '');
}

/** Read the composer by its geometry, never by a footer-like line in its body. */
export function inspectField(screen: string, agent?: DeliveryAgent): FieldCapture {
  const lines = plainScreen(screen).split('\n').map(line => line.trimEnd());
  if (agent === 'kimi') {
    const marker = lines.findLastIndex(line => /^\s*│ >(?:\s|│)/u.test(line));
    const top = marker - 1, border = /^(\s*)╭(─{3,})╮$/u.exec(lines[top] ?? '');
    if (marker < 0 || !border) return { area: [], readable: false, reason: 'brak pełnej ramki composera Kimi' };
    const bottom = `${border[1]}╰${border[2]}╯`;
    const end = lines.indexOf(bottom, marker + 1);
    const prefix = `${border[1]}│ `;
    const rows = lines.slice(marker, end);
    if (end < 0 || rows.some(line => !line.startsWith(prefix) || !line.endsWith(' │') || line.length !== lines[top]!.length)) {
      return { area: [], readable: false, reason: 'niepełne granice composera Kimi' };
    }
    const empty = rows.length === 1 && fieldText(rows).trim() === '';
    return { area: empty ? [] : rows, readable: true, top, bottom: end };
  }
  const lastMarker = lines.findLastIndex(line => /^[❯›>](?:\s|$)/.test(line));
  const areaOf = (start: number, end: number, top = start): FieldCapture => {
    const area = lines.slice(start, end);
    while (area.length > 1 && area.at(-1) === '') area.pop();
    const empty = area.length === 1 && (stripMarker(area[0]!).trim() === '' || NOT_A_DRAFT.test(stripMarker(area[0]!).trim()));
    return { readable: true, area: empty ? [] : area, top };
  };
  // Claude: the marker immediately follows the upper border. Continuation rows (including markers or footer text typed by the user) are body.
  for (let top = lines.length - 2; top >= 0; top--) {
    if (top + 1 !== lastMarker || !BORDER.test(lines[top]!)) continue;
    const bottom = lines.findLastIndex((line, i) => i > top + 1 && line === lines[top]);
    if (bottom > top + 1) return areaOf(top + 1, bottom, top);
    return { area: [], readable: false, reason: 'brak dolnej ramki composera (ucięty ekran albo inna szerokość)' };
  }
  // Claude, scrolled composer: the "↑ N more" top border (kept as the first row of the area, so its identity says it is a window) below the
  // last marker, rows indented as continuation rows, then a bottom border of the same width (plain or "↓ N more").
  const scrolled = lines.findLastIndex((line, i) => i > lastMarker && CLAUDE_SCROLL_BORDER.exec(line)?.[1] === '↑');
  if (scrolled >= 0) {
    const width = [...lines[scrolled]!].length;
    const bottom = lines.findIndex((line, i) => i > scrolled + 1 && (BORDER.test(line) || CLAUDE_SCROLL_BORDER.exec(line)?.[1] === '↓') && [...line].length === width);
    if (bottom > scrolled + 1 && lines.slice(scrolled + 1, bottom).every(line => line === '' || line.startsWith('  '))) return areaOf(scrolled, bottom, scrolled);
    return { area: [], readable: false, reason: 'brak dolnej ramki przewiniętego composera Claude (ucięty ekran albo inna szerokość)' };
  }
  // The real agent decides which shapes apply: a Claude window is never read by Codex rules, nor refused in Codex's name.
  if (agent === 'claude' || agent === 'glm') return { area: [], readable: false, reason: `nie można jednoznacznie ustalić strukturalnych granic composera Claude${agent === 'glm' ? ' (glm)' : ''}; brak pełnej ramki (górna z ❯ albo „↑ N more”, dolna tej samej szerokości)` };
  // Codex 0.166/0.167 has no box: its two-row model/hints footer is a separate bottom region (recorded fixtures).
  // Pick the LAST complete footer at the bottom, so identical user text higher up stays inside the field.
  for (let model = lines.length - 2; model >= 0; model--) {
    if (!CODEX_MODEL.test(lines[model]!)) continue;
    const hint = lines[model + 1]!;
    const extra = lines.slice(model + 2).filter(Boolean);
    if (!(CODEX_HINT.test(hint) || CODEX_STATUS.test(hint) || CODEX_BACKGROUND.test(hint))
        || (extra.length > 0 && (extra.length !== 1 || !CODEX_BACKGROUND.test(extra[0]!)))) continue;
    const start = lastMarker < model && /^›(?:\s|$)/.test(lines[lastMarker] ?? '') ? lastMarker : -1;
    if (start >= 0 && lines.slice(start + 1, model).every(line => line === '' || line.startsWith('  '))) return areaOf(start, model);
  }
  // Compact startup screen: the banner, cwd and permissions precede the bottom composer.
  // No conversation/dialog rows are allowed in this startup-only shape.
  const banner = lines.findIndex(line => /^  >_ OpenAI Codex \(v0\.1[67]\d\.\d+\)$/.test(line));
  if (banner >= 0 && /^     \S.*$/.test(lines[banner + 1] ?? '') &&
      /^  permissions: .+$/.test(lines[banner + 2] ?? '') && lastMarker > banner + 2 &&
      /^›(?:\s|$)/.test(lines[lastMarker]!) &&
      lines.slice(0, banner).every(line => line === '') &&
      lines.slice(banner + 3, lastMarker).every(line => line === '') &&
      lines.slice(lastMarker + 1).every(line => line === '' || line.startsWith('  '))) {
    return areaOf(lastMarker, lines.length);
  }
  if (agent === 'codex') return { area: [], readable: false, reason: 'nie można jednoznacznie ustalić strukturalnych granic composera Codex; brak pełnej ramki lub stopki Codexa' };
  return { area: [], readable: false, reason: `nie można jednoznacznie ustalić strukturalnych granic composera ${agent && agent !== 'unknown' ? agent : 'agenta'}; brak pełnej ramki ani stopki` };
}

/** Compatibility API: an unreadable area is never an owned field. Call inspectField before any Enter to distinguish it from empty. */
export function fieldArea(screen: string, _footerPatterns: string[] = [], agent?: DeliveryAgent): string[] { return inspectField(screen, agent).area; }

/** The marker and the one space (or no-break space) after it; Claude Code draws a no-break space. */
const stripMarker = (line: string) => line.replace(/^\s*[❯›>][ \u00a0]?/, '');

/** The text the area shows, without marker and indentation, as a person would read it. */
export function fieldText(area: string[]): string {
  const scroll = CLAUDE_SCROLL_BORDER.exec(area[0] ?? '');
  if (scroll) return [area[0]!.replace(/^─+ | ─+$/gu, ''), ...area.slice(1).map(line => line.replace(/^ {1,2}/, ''))].join('\n');
  if (/^\s*│ >/.test(area[0] ?? '')) return area.map((line, i) => line.replace(i === 0 ? /^\s*│ > ?/ : /^\s*│ {1,3}/, '').replace(/\s*│$/, '').trimEnd()).join('\n');
  return area.map((line, i) => i === 0 ? stripMarker(line) : line.replace(/^ {1,2}/, '')).join('\n');
}

/** The identity of the area: the same bytes give the same value. */
export function areaKey(area: string[]): string {
  return area.length ? `image:${digest(area.join('\n'))}` : '';
}

/**
 * Do the rows the TUI shows read back as exactly this text? Each logical line of the text is shown as one row, or as several when the TUI wrapped it:
 * then the space the wrap swallows is the only difference allowed. With `whole` false the TUI may show only the first lines of the text.
 */
export function readsAs(shown: string[], text: string, agent: DeliveryAgent | undefined, whole: boolean): boolean {
  const want = storedForm(text, agent).split('\n');
  // A soft wrap may retain the separating space on the next row or swallow it.
  // Try both exact boundaries; greedily swallowing it rejects a valid retained-space wrap.
  const memo = new Map<string, boolean>();
  const match = (logical: number, pos: number, row: number): boolean => {
    if (logical === want.length) return row === shown.length;
    if (row === shown.length) return !whole;
    const key = `${logical}:${pos}:${row}`;
    if (memo.has(key)) return memo.get(key)!;
    const line = want[logical]!, part = shown[row]!;
    let ok = false;
    if ((part !== '' || line === '') && line.startsWith(part, pos)) {
      const next = pos + part.length;
      ok = next === line.length ? match(logical + 1, 0, row + 1)
        : match(logical, next, row + 1) || (line[next] === ' ' && !shown[row + 1]?.startsWith(' ') && match(logical, next + 1, row + 1));
    }
    memo.set(key, ok);
    return ok;
  };
  return match(0, 0, 0);
}

/**
 * Does the area, right after our paste, show this paste? One placeholder, or the lines of the prompt - possibly fewer than all of them (a TUI
 * may show only the start), but each shown line exactly as written. A changed, extra or other line is not our paste.
 */
export function pasteImage(area: string[], prompt: string, agent?: DeliveryAgent): boolean {
  if (!area.length) return false;
  const shown = fieldText(area).split('\n');
  if (agent === 'kimi' && shown.length === 1 && /^\[paste #\d+[^\]\n]*\]$/i.test(shown[0]!)) return true;
  if (shown.length === 1 && PLACEHOLDER.test(shown[0]!.trim())) return true;
  if (readsAs(shown, prompt, agent, agent === 'kimi')) return true;
  // agy 1.5.24 scrolls a long paste: "> ↑ 21 more lines", then the wrapped last rows of the text (tests/fixtures/agy/paste-long.1.5.24.txt).
  if (agent === 'agy' && /^↑ \d+ more lines?$/.test(shown[0]!.trim())) {
    const visible = shown.slice(1).join(' ').replace(/\s+/g, ' ').trim();
    const full = storedForm(prompt, agent).replace(/\s+/g, ' ').trim();
    return visible.length >= 24 && visible.length < full.length && full.endsWith(visible);
  }
  return showsPrompt(area, prompt, agent);
}

/** Minimum visible text of a scrolled window that may stand for the whole message. */
const MIN_WINDOW = 24;
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `readsAs` after normalising what a capture cannot show: carriage returns and whitespace at the end of a row or of a line of the text (tmux
 * and inspectField trim it). Interior whitespace stays byte for byte (a tab is not four spaces, two spaces are not one) and a wrap still
 * keeps or swallows exactly one space. `window`: the rows may be a contained part of the text (a scrolled composer), at least MIN_WINDOW
 * characters and not all of it; each row break is then a wrap (mid-word, or one swallowed space) or a line break of the text.
 */
export function readsAsNormalised(shown: string[], text: string, agent: DeliveryAgent | undefined, window = false): boolean {
  const rows = shown.map(row => row.replace(/\r/g, '').trimEnd());
  const full = storedForm(text, agent).split('\n').map(line => line.trimEnd()).join('\n');
  if (!rows.some(Boolean) || !full) return false;
  if (!window) return readsAs(rows, full, undefined, true);
  while (rows.length && !rows.at(-1)) rows.pop();
  const visible = rows.join('\n');
  return visible.length >= MIN_WINDOW && visible.length < full.length && new RegExp(rows.map(escapeRe).join('(?: |\\n)?'), 'u').test(full);
}

/**
 * SENDREMOTE0309: does the area show our text and nothing else (never a placeholder)? Exactly as wrapped, after the normalisation above, or,
 * where the TUI scrolls its composer (Claude "↑ N more", Codex), a contained window of it.
 */
export function showsPrompt(area: string[], prompt: string, agent?: DeliveryAgent): boolean {
  if (!area.length || !prompt) return false;
  const shown = fieldText(area).split('\n');
  if (CLAUDE_SCROLL_ROW.test(shown[0]!)) return (agent === 'claude' || agent === 'glm') && readsAsNormalised(shown.slice(1), prompt, agent, true);
  if (readsAs(shown, prompt, agent, true) || readsAsNormalised(shown, prompt, agent)) return true;
  return agent === 'codex' && readsAsNormalised(shown, prompt, agent, true);
}

/** Only the separate, structurally validated footer advertises a queue key; composer text cannot select it. */
export function codexQueueKey(screen: string): 'Tab' | 'Enter' {
  const field = inspectField(screen, 'codex');
  if (!field.readable) return 'Enter';
  const lines = screen.trimEnd().split('\n');
  return /^  tab to queue message\s*$/.test(lines.at(-1) ?? '') ? 'Tab' : 'Enter';
}
