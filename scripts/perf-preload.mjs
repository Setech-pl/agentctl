// PERF0306: measurement preload for scripts/perf-tick.ts. Loaded with `--import` into the watch process and, through NODE_OPTIONS,
// into every watch maintenance child. Records each file read (path + identity), each child process and each sync fs call, and
// writes them to $AGENTCTL_PERF_DIR/<pid>.jsonl when the process exits (or when the harness calls globalThis.__perfFlush).
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const dir = process.env.AGENTCTL_PERF_DIR;
if (dir) {
  const lstat = fs.lstatSync;
  const append = fs.appendFileSync;
  let events = [];
  let quiet = false;
  const identity = file => {
    try { const s = lstat(file); return `${s.ino}:${s.mtimeMs}:${s.size}`; } catch { return ''; }
  };
  const site = () => {
    if (!process.env.PERF_STACKS) return undefined;
    const frames = (new Error().stack ?? '').split('\n').slice(3)
      .map(line => /src\/(?:core|board|mcp)\/([^:]+:\d+)/.exec(line)?.[1]).filter(Boolean)
      .filter(frame => !/^(poll-cache|file-version|atomic-file|util|runner|tmux-socket|response-budget)\.ts/.test(frame));
    return frames.slice(0, Number(process.env.PERF_STACKS) || 3).join('<');
  };
  const read = file => {
    if (quiet) return;
    const name = typeof file === 'string' ? file : file instanceof URL ? file.pathname : undefined;
    if (!name || name.startsWith('/proc') || name.startsWith('/dev')) return;
    // Module loading of a new Node process is counted as the cost of that process, not as a data read.
    if (/\/node_modules\/|\.(?:[cm]?js|ts|node)$/.test(name) || (name.endsWith('package.json'))) return;
    quiet = true;
    try { events.push({t: 'read', f: path.resolve(name), id: identity(name), s: site()}); } finally { quiet = false; }
  };
  const wrap = (target, property, kind) => {
    const original = target[property];
    if (typeof original !== 'function') return;
    target[property] = function (...args) {
      if (!quiet) {
        if (kind === 'read') read(args[0]);
        else if (kind === 'child') events.push({t: 'child', c: path.basename(String(args[0])), a: Array.isArray(args[1]) ? String(args[1].find(a => !String(a).startsWith('-')) ?? '') : '', s: site()});
        if (property.endsWith('Sync')) events.push({t: 'sync', m: property, s: site()});
      }
      return Reflect.apply(original, this, args);
    };
  };
  for (const property of ['readFileSync', 'openSync']) wrap(fs, property, 'read');
  wrap(fs, 'readFile', 'read');
  for (const property of ['readFile', 'open']) wrap(fs.promises, property, 'read');
  for (const property of ['statSync', 'lstatSync', 'existsSync', 'readdirSync', 'statfsSync', 'writeFileSync', 'appendFileSync', 'renameSync', 'readSync', 'realpathSync', 'mkdirSync']) wrap(fs, property);
  for (const property of ['spawn', 'execFile', 'exec', 'fork', 'spawnSync', 'execFileSync', 'execSync']) wrap(childProcess, property, 'child');
  syncBuiltinESMExports();
  const flush = () => {
    if (!events.length) return;
    const lines = events.map(event => JSON.stringify(event)).join('\n') + '\n';
    events = [];
    const was = quiet;
    quiet = true;
    try { append(path.join(dir, `${process.pid}.jsonl`), lines); } finally { quiet = was; }
  };
  globalThis.__perfFlush = flush;
  globalThis.__perfQuiet = work => { const was = quiet; quiet = true; try { return work(); } finally { quiet = was; } };
  process.on('exit', flush);
}
