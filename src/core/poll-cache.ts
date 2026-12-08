import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './atomic-file.ts';
import { fileVersion } from './file-version.ts';

type Entry = { version: string; value: unknown };
type Cache = { entries: Map<string, Entry>; dirty: boolean };
const VERSION = 1;
const MAX_ENTRIES = 4096;
const MAX_BYTES = 4 * 1024 * 1024;
const scope = new AsyncLocalStorage<Cache>();
const local: Cache = { entries: new Map(), dirty: false };

export function pollCacheGet<T>(key: string, version: string | undefined): T | undefined {
  if (version === undefined) return;
  const entry = (scope.getStore() ?? local).entries.get(key);
  if (entry?.version === version) return entry.value as T;
}

export function pollCacheSet(key: string, version: string | undefined, value: unknown): void {
  const cache = scope.getStore() ?? local;
  if (version === undefined || value === undefined) {
    if (cache.entries.delete(key)) cache.dirty = true;
    return;
  }
  cache.entries.delete(key);
  cache.entries.set(key, { version, value });
  if (cache.entries.size > MAX_ENTRIES) cache.entries.delete(cache.entries.keys().next().value!);
  cache.dirty = true;
}

/** Non-persistent callers can retain just the raw JSON reading and evaluate time-dependent policy on every lookup. */
export function pollJson(file: string): unknown {
  const key = `json:${file}`;
  const version = fileVersion(fs.statSync(file, { bigint: true }));
  const hit = pollCacheGet<{ parsed: unknown }>(key, version);
  if (hit) return hit.parsed;
  const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  pollCacheSet(key, version, { parsed });
  return parsed;
}

/** Watch children keep their existing process-group timeout. Each job owns its file and publishes only a completed cache. */
export async function withPollCache<T>(file: string, work: () => Promise<T>): Promise<T> {
  const cache: Cache = { entries: new Map(), dirty: false };
  try {
    if (fs.statSync(file).size <= MAX_BYTES) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; entries: [string, Entry][] };
      if (saved.version === VERSION && Array.isArray(saved.entries)) {
        for (const [key, entry] of saved.entries.slice(-MAX_ENTRIES)) {
          if (typeof key === 'string' && typeof entry?.version === 'string') cache.entries.set(key, entry);
        }
      }
    }
  } catch { /* missing, obsolete or unreadable cache */ }
  const result = await scope.run(cache, work);
  if (cache.dirty) try {
    const lines: string[] = [];
    let bytes = 64;
    for (const pair of [...cache.entries].reverse()) {
      const line = JSON.stringify(pair);
      const size = Buffer.byteLength(line) + 1;
      if (bytes + size <= MAX_BYTES) { lines.push(line); bytes += size; }
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    atomicWriteFile(file, `{"version":${VERSION},"entries":[${lines.reverse().join(',')}]}`);
  } catch { /* cache persistence is best effort */ }
  return result;
}
