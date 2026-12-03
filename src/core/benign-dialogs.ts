import type { Context } from './context.ts';
import type { StatusRow } from './status.ts';

/*
 * DIALOG0278-BENIGN: CLI dialogs that ask nothing about the work (a tip, a "don't show again" offer) held a task in needs-input until
 * the owner pressed a key. Watch answers each known one with its harmless choice and logs it. Only the bottom of the screen counts,
 * and only when the dialog's question and the chosen option are both there; anything else stays needs-input for a human.
 */
export interface BenignDialog { name: string; agent: string; question: RegExp; option: RegExp; key: string }

export const BENIGN_DIALOGS: readonly BenignDialog[] = [
  { name: 'claude auto-mode tip', agent: 'claude', question: /Teach auto mode about your environment\?/i, option: /^\s*(?:[❯›>]\s*)?3\.\s*Don['’]t show again\b/im, key: '3' },
];

/** The benign dialog the screen shows, if any. */
export function benignDialog(agent: string, screen: string): BenignDialog | undefined {
  const tail = screen.split('\n').slice(-30).join('\n');
  return BENIGN_DIALOGS.find((d) => d.agent === agent && d.question.test(tail) && d.option.test(tail));
}

/** Answer the benign dialogs of needs-input rows; returns the log lines (one per answered dialog). */
export async function answerBenignDialogs(ctx: Context, rows: readonly StatusRow[]): Promise<string[]> {
  const lines: string[] = [];
  for (const row of rows) {
    if (row.state !== 'needs-input' || row.window !== 'alive' || row.closed || row.cancelled) continue;
    const screen = await ctx.tmux.capture(row.windowName, 40).catch(() => undefined);
    if (!screen || screen.code !== 0) continue;
    const dialog = benignDialog(row.agent, screen.stdout);
    if (!dialog) continue;
    const sent = await ctx.tmux.sendKey(row.windowName, dialog.key, row.windowId ?? undefined).catch(() => undefined);
    lines.push(sent && sent.code === 0 ? `${row.task}: benign dialog "${dialog.name}" answered with ${dialog.key}` : `${row.task}: benign dialog "${dialog.name}" seen; key ${dialog.key} failed`);
  }
  return lines;
}
