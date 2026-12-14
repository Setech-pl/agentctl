import fs from 'node:fs';
import path from 'node:path';
import type { GlobalConfig } from './config.ts';
import { provider } from './providers/registry.ts';
import { claudeProjectName } from './providers/claude-usage.ts';
import type { TaskRecord } from './taskstore.ts';
import { taskDir } from './taskstore.ts';
import { agentHomes } from './usage-sources.ts';

/**
 * CODEXSESSION0328 (prod 12.12, after a reboot of the Mac: all five Codex tasks died with "ERROR: No saved session found with ID
 * 01a26a66-…", pane exit 1, and watch retried them with the same dead session ID): before a task is resumed with its recorded session,
 * the session file must exist. Codex keeps `rollout-…-<id>.jsonl` under `$CODEX_HOME/sessions/YYYY/MM/DD` (or `archived_sessions`),
 * Claude (and GLM) keep `<id>.jsonl` under `<config dir>/projects/<project>/`.
 * `unknown`: not judged here (a task on another host, another provider, or no session store at all on this machine).
 */
export type SessionPresence = 'present' | 'missing' | 'unknown';

const isDir = (dir: string): boolean => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };

/**
 * ROLLOUTWALK0331: the Codex sessions tree (one folder per day, thousands of rollouts) is walked asynchronously, newest day first, and
 * the answer is kept for a minute: resume planning runs on every watch and board refresh and must not hold the event loop.
 */
const ROLLOUT_CACHE_MS = 60_000;
const rolloutAnswers = new Map<string, { at: number; found: boolean }>();
async function codexRollout(root: string, id: string, now = Date.now()): Promise<boolean> {
  const key = `${root}\0${id}`;
  const known = rolloutAnswers.get(key);
  if (known && now - known.at >= 0 && now - known.at < ROLLOUT_CACHE_MS) return known.found;
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    if (depth > 3) return false;
    let items: fs.Dirent[];
    try { items = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return false; }
    if (items.some(item => item.isFile() && item.name.startsWith('rollout-') && item.name.endsWith(`-${id}.jsonl`))) return true;
    for (const item of items.filter(item => item.isDirectory()).sort((a, b) => b.name.localeCompare(a.name))) {
      if (await walk(path.join(dir, item.name), depth + 1)) return true;
    }
    return false;
  };
  const found = await walk(root, 0);
  if (rolloutAnswers.size > 512) rolloutAnswers.clear();
  rolloutAnswers.set(key, { at: now, found });
  return found;
}

export async function savedSessionPresence(config: GlobalConfig, record: Pick<TaskRecord, 'agent' | 'host' | 'env' | 'repos' | 'window'>, id: string): Promise<SessionPresence> {
  if (record.host || !id) return 'unknown';
  if (deadSessions(config, record.window).includes(id)) return 'missing';
  if (record.agent === 'codex') {
    const home = record.env.CODEX_HOME ?? agentHomes(config).codex;
    const roots = [path.join(home, 'sessions'), path.join(home, 'archived_sessions')].filter(isDir);
    if (!roots.length) return 'unknown';
    for (const root of roots) if (await codexRollout(root, id)) return 'present';
    return 'missing';
  }
  if (record.agent === 'claude' || record.agent === 'glm') {
    const homeEnv = provider(record.agent).usage.homeEnv;
    const home = (homeEnv ? record.env[homeEnv] : undefined) ?? agentHomes(config)[record.agent];
    const projects = path.join(home, 'projects');
    if (!isDir(projects)) return 'unknown';
    if (record.repos.some(repo => fs.existsSync(path.join(projects, claudeProjectName(repo.worktree), `${id}.jsonl`)))) return 'present';
    // The session may have been started in a folder below the worktree: any project that holds it.
    try { for (const project of fs.readdirSync(projects)) if (fs.existsSync(path.join(projects, project, `${id}.jsonl`))) return 'present'; } catch { return 'unknown'; }
    return 'missing';
  }
  return 'unknown';
}

/** Sessions the agent itself refused to resume (its own "no saved session" answer), so no later resume tries them again. */
const deadSessionsFile = (config: Pick<GlobalConfig, 'stateDir'>, window: string): string => path.join(taskDir(config as GlobalConfig, window), 'dead-sessions.json');
export function deadSessions(config: Pick<GlobalConfig, 'stateDir'>, window: string): string[] {
  try { const ids = JSON.parse(fs.readFileSync(deadSessionsFile(config, window), 'utf8')); return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []; }
  catch { return []; }
}
export function markDeadSession(config: Pick<GlobalConfig, 'stateDir'>, window: string, id: string): void {
  const ids = deadSessions(config, window);
  if (ids.includes(id)) return;
  fs.mkdirSync(path.dirname(deadSessionsFile(config, window)), { recursive: true });
  fs.writeFileSync(deadSessionsFile(config, window), JSON.stringify([...ids, id].slice(-20)));
}

/** The agent's own answer to a resume of a session it no longer has (Codex, Claude). */
// SESSIONMARK0330: `session <id> not found` names one session ID on one line, not any later "not found" of the screen.
export const NO_SAVED_SESSION = /No saved session found|No conversation found with session ID|session [\w.:-]+ not found/i;

/** What a fresh start in the same worktree is told before the original task. */
export function deadSessionNote(agent: string, id: string): string {
  return `NOTE from agentctl: the previous attempt of this task died and its saved ${agent} session ${id} no longer exists (for example after a ` +
    'reboot), so this is a fresh start in the same worktree. The previous attempt may have left work here: first inspect `git status` and ' +
    '`git log`, recover and keep any uncommitted work, then continue with the task below.';
}
