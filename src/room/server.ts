import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { RoomEngine } from './engine.ts';
import { ROOM_PAGE } from './page.ts';
import { DISPLAY, listRooms, RoomStore } from './store.ts';
import type { RoomEntry, RoomStatus } from './store.ts';
import { AgentctlError } from '../core/util.ts';

/*
 * ROOM0345: `agentctl room serve`: the page, a JSON API and an SSE stream, bound to the loopback interface only.
 * No authentication (localhost); the API refuses requests whose Host is not the loopback address (DNS rebinding) and writes
 * that are not JSON from the page's own origin (another site in the browser cannot post into the room).
 */

export const DEFAULT_ROOM_PORT = 8737;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

export function checkLoopback(host: string): string {
  if (!LOOPBACK.has(host)) throw new AgentctlError(`room serve binds to the loopback interface only (got --host ${host})`, 'Use 127.0.0.1 (the default); remote access comes in ROOM-2.');
  return host === 'localhost' ? '127.0.0.1' : host;
}

export interface RoomServer { url: string; port: number; close(): Promise<void> }

export async function serveRooms(engine: RoomEngine, opts: { host?: string; port?: number; pollMs?: number } = {}): Promise<RoomServer> {
  const host = checkLoopback(opts.host ?? '127.0.0.1');
  const pollMs = opts.pollMs ?? 250;
  const stateDir = engine.options.stateDir;
  const streams = new Set<http.ServerResponse>();
  const timers = new Set<NodeJS.Timeout>();

  const json = (res: http.ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req: http.IncomingMessage): Promise<unknown> => new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (d: string) => { data += d; if (data.length > 200_000) { reject(new AgentctlError('request too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new AgentctlError('the body is not JSON')); } });
    req.on('error', reject);
  });
  const kick = (name: string) => { void engine.run(name).catch(() => { /* the transcript carries errors of the models */ }); };

  const stream = (req: http.IncomingMessage, res: http.ServerResponse, store: RoomStore, after: number) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 1500\n\n');
    streams.add(res);
    let last = after, size = -1, statusText = '', beat = 0;
    const tick = () => {
      const now = store.size();
      if (now !== size) {
        size = now;
        for (const e of store.entries()) if (e.id > last) { res.write(`id: ${e.id}\nevent: entry\ndata: ${JSON.stringify(e)}\n\n`); last = e.id; }
      }
      const s: RoomStatus = store.status();
      const text = JSON.stringify({ state: s.state, ...(s.model ? { model: s.model } : {}), since: s.since });
      if (text !== statusText) { statusText = text; res.write(`event: status\ndata: ${text}\n\n`); }
      if (++beat * pollMs >= 15_000) { beat = 0; res.write(': keep-alive\n\n'); }
    };
    tick();
    const timer = setInterval(tick, pollMs);
    timers.add(timer);
    req.on('close', () => { clearInterval(timer); timers.delete(timer); streams.delete(res); });
  };

  let port = 0;
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const hostHeader = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
      if (!LOOPBACK.has(hostHeader)) return json(res, 403, { error: 'loopback host only' });
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:" });
        return res.end(ROOM_PAGE);
      }
      if (req.method === 'GET' && url.pathname === '/api/rooms') {
        return json(res, 200, { rooms: listRooms(stateDir).map((r) => { const m = r.meta(); const s = r.status(); const all = r.entries(); return { name: r.name, settings: m.settings, state: s.state, ...(s.model ? { model: s.model } : {}), entries: all.length, last: all.at(-1)?.at ?? m.created }; }) });
      }
      const m = /^\/api\/rooms\/([a-z0-9-]+)(?:\/(events|say|stop))?$/.exec(url.pathname);
      if (!m) return json(res, 404, { error: 'not found' });
      const store = new RoomStore(stateDir, m[1]!);
      if (!store.exists()) return json(res, 404, { error: `no room ${m[1]}` });
      const action = m[2];
      if (req.method === 'GET' && !action) return json(res, 200, { name: store.name, meta: store.meta(), status: store.status(), entries: store.entries() });
      if (req.method === 'GET' && action === 'events') {
        const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0);
        return stream(req, res, store, Number.isFinite(after) ? after : 0);
      }
      if (req.method === 'POST' && (action === 'say' || action === 'stop')) {
        const origin = req.headers.origin;
        if (origin !== undefined && origin !== `http://${req.headers.host}`) return json(res, 403, { error: 'foreign origin' });
        if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return json(res, 415, { error: 'JSON body required' });
        const body = await readBody(req) as { text?: unknown };
        if (action === 'stop') return json(res, 200, { entry: engine.stop(store.name) });
        if (typeof body.text !== 'string') return json(res, 400, { error: 'text required' });
        const entry = engine.say(store.name, body.text);
        kick(store.name);
        return json(res, 200, { entry });
      }
      return json(res, 405, { error: 'method not allowed' });
    })().catch((e: unknown) => { if (!res.headersSent) json(res, e instanceof AgentctlError ? 400 : 500, { error: (e as Error).message }); else res.end(); });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(opts.port ?? DEFAULT_ROOM_PORT, host, () => { server.off('error', reject); resolve(); }); });
  port = (server.address() as AddressInfo).port;
  // A turn left pending by a runner that died (or by `room say` from another process) continues here.
  for (const r of listRooms(stateDir)) kick(r.name);
  const shown = host.includes(':') ? `[${host}]` : host;
  return {
    url: `http://${shown}:${port}/`, port,
    close: async () => {
      engine.shutdown();
      for (const t of timers) clearInterval(t);
      for (const s of streams) s.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** One line of a transcript for the terminal. */
export function entryLine(e: RoomEntry): string {
  const time = e.at.slice(11, 16);
  if (e.kind === 'pass') return `${time} ${DISPLAY[e.author]}: PASS`;
  if (e.kind === 'stop' || e.kind === 'note') return `${time} -- ${e.text}`;
  const head = `${time} ${DISPLAY[e.author]}${e.kind === 'error' ? ' (error)' : ''}${e.late ? ' (late)' : ''}:`;
  return e.text.includes('\n') ? `${head}\n${e.text.split('\n').map((l) => `  ${l}`).join('\n')}` : `${head} ${e.text}`;
}
