import fs from 'node:fs';
import path from 'node:path';
import type { Context } from './context.ts';
import { atomicWriteFile } from './atomic-file.ts';

/**
 * WALLNOISE0279 (dozens of "Watch wznowił pętlę etapów" and "Automatyczne GC — plan" notes a day): a recurring WALL note is posted only
 * when what it says is new or changed materially (its fingerprint differs from the last one posted under its key) or `repeatMs` passed;
 * otherwise the journal (events) keeps it. Returns true when the caller should post.
 */
export const WALL_REPEAT_MS = 24 * 3_600_000;
const file = (ctx: Context): string => path.join(ctx.config.stateDir, 'wall-notes.json');

export function wallNoteChanged(ctx: Context, key: string, fingerprint: string, repeatMs = WALL_REPEAT_MS): boolean {
  let seen: Record<string, { fp: string; at: number }> = {};
  try { seen = JSON.parse(fs.readFileSync(file(ctx), 'utf8')); } catch { /* first note */ }
  const last = seen[key], now = ctx.runner.now();
  if (last && last.fp === fingerprint && now - last.at < repeatMs) return false;
  if (ctx.runner.dryRun) return true;
  seen[key] = { fp: fingerprint, at: now };
  try { atomicWriteFile(file(ctx), JSON.stringify(seen)); } catch { /* a failed write posts once more next time */ }
  return true;
}

/** The size band of a byte count: it changes when the amount grows or shrinks by about a quarter. */
export const sizeBand = (bytes: number): number => Math.floor(Math.log(1 + Math.max(0, bytes) / 2 ** 30) / Math.log(1.25));
