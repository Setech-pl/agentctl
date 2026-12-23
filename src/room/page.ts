/*
 * ROOM0345: the minimal local page of `agentctl room serve`: one file, no external resources (works offline, nothing to leak).
 * The transcript arrives over SSE; Markdown is rendered by a small escaping renderer (code blocks, inline code, bold, italics,
 * headings, lists, links); the input sends with Enter, Shift+Enter is a new line.
 */

export const ROOM_PAGE = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>agentctl ROOM</title>
<style>
:root { color-scheme: light dark; --bg:#f6f6f4; --fg:#1d1d1b; --muted:#6b6b66; --line:#dedcd6; --owner:#2f5fb3; --claude:#c0612b; --codex:#10835f; --system:#7a7a74; --card:#fff; --code:#efede8; }
@media (prefers-color-scheme: dark) { :root { --bg:#1b1b1a; --fg:#e8e6e1; --muted:#9a988f; --line:#353430; --card:#242422; --code:#2e2d2a; --owner:#7da6f0; --claude:#e8925f; --codex:#4cc79a; } }
* { box-sizing: border-box; }
body { margin:0; font:15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--fg); display:flex; flex-direction:column; height:100vh; }
header { display:flex; gap:12px; align-items:center; padding:10px 16px; border-bottom:1px solid var(--line); }
header h1 { font-size:16px; margin:0; } header select { font:inherit; }
#status { margin-left:auto; display:flex; gap:12px; color:var(--muted); font-size:13px; }
.ind { display:flex; align-items:center; gap:6px; } .dot { width:8px; height:8px; border-radius:50%; background:var(--line); }
.ind.working .dot { animation:pulse 1s infinite; } .ind.claude.working .dot { background:var(--claude); } .ind.codex.working .dot { background:var(--codex); }
@keyframes pulse { 50% { opacity:.25; } }
main { flex:1; overflow-y:auto; padding:16px; }
.msg { max-width:860px; margin:0 auto 12px; padding:10px 14px; background:var(--card); border:1px solid var(--line); border-left:4px solid var(--a); border-radius:6px; }
.msg .who { font-weight:600; color:var(--a); font-size:13px; } .msg .meta { color:var(--muted); font-size:12px; margin-left:8px; font-weight:400; }
.msg.owner { --a:var(--owner); } .msg.claude { --a:var(--claude); } .msg.codex { --a:var(--codex); } .msg.system { --a:var(--system); }
.msg.pass, .msg.note, .msg.stop { background:transparent; border-style:dashed; color:var(--muted); padding:4px 12px; }
.msg.error { border-left-color:#c33; } .msg.late { opacity:.75; }
.body p { margin:.4em 0; } .body pre { background:var(--code); padding:10px; border-radius:4px; overflow-x:auto; } .body code { background:var(--code); padding:0 3px; border-radius:3px; font-size:.92em; }
.body pre code { padding:0; background:none; } .body h1,.body h2,.body h3 { font-size:1.05em; margin:.6em 0 .3em; }
footer { border-top:1px solid var(--line); padding:10px 16px; display:flex; gap:8px; }
textarea { flex:1; font:inherit; min-height:44px; max-height:40vh; resize:vertical; padding:8px; border:1px solid var(--line); border-radius:6px; background:var(--card); color:var(--fg); }
button { font:inherit; padding:0 16px; border-radius:6px; border:1px solid var(--line); background:var(--card); color:var(--fg); cursor:pointer; }
#send { background:var(--owner); color:#fff; border-color:var(--owner); }
#err { color:#c33; font-size:13px; max-width:860px; margin:0 auto; }
</style></head>
<body>
<header><h1>ROOM</h1><select id="room" aria-label="room"></select>
<div id="status"><span class="ind claude" id="ind-claude"><span class="dot"></span>Claude</span><span class="ind codex" id="ind-codex"><span class="dot"></span>ChatGPT</span></div></header>
<main id="log"></main>
<div id="err"></div>
<footer><textarea id="text" placeholder="Message to Claude and ChatGPT (Enter sends, Shift+Enter new line)"></textarea><button id="send">Send</button><button id="stop">Stop</button></footer>
<script>
const NAMES = { owner: 'Owner', claude: 'Claude', codex: 'ChatGPT', system: 'agentctl' };
const $ = (id) => document.getElementById(id);
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
function inline(s) {
  const codes = [];
  s = s.replace(/\x60([^\x60\n]+)\x60/g, (_, c) => { codes.push(c); return '\u0000' + (codes.length - 1) + '\u0000'; });
  s = esc(s)
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => '<code>' + esc(codes[Number(i)]) + '</code>');
}
function markdown(text) {
  const out = []; const lines = text.split('\n'); let para = [], list = null;
  const flush = () => { if (para.length) out.push('<p>' + para.map(inline).join('<br>') + '</p>'); para = []; if (list) { out.push('</' + list + '>'); list = null; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*\x60\x60\x60(.*)$/.exec(line);
    if (fence) { flush(); const code = []; for (i++; i < lines.length && !/^\s*\x60\x60\x60\s*$/.test(lines[i]); i++) code.push(lines[i]); out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>'); continue; }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) { flush(); out.push('<h' + h[1].length + '>' + inline(h[2]) + '</h' + h[1].length + '>'); continue; }
    const li = /^\s*(?:([-*])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (li) { const kind = li[1] ? 'ul' : 'ol'; if (para.length) { const l = list; list = null; flush(); list = l; } if (list !== kind) { if (list) out.push('</' + list + '>'); out.push('<' + kind + '>'); list = kind; } out.push('<li>' + inline(li[3]) + '</li>'); continue; }
    if (!line.trim()) { flush(); continue; }
    if (list) { out.push('</' + list + '>'); list = null; }
    para.push(line);
  }
  flush();
  return out.join('');
}
let room = new URLSearchParams(location.search).get('room') || '', source = null;
function render(e) {
  const div = document.createElement('div');
  div.className = 'msg ' + e.author + ' ' + e.kind + (e.late ? ' late' : '');
  const time = new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const meta = [time, e.model, e.ms ? Math.round(e.ms / 1000) + ' s' : '', e.late ? 'late' : ''].filter(Boolean).join(' · ');
  div.innerHTML = '<div class="who">' + esc(NAMES[e.author] || e.author) + '<span class="meta">' + esc(meta) + '</span></div><div class="body"></div>';
  div.querySelector('.body').innerHTML = e.kind === 'pass' ? '<p>PASS</p>' : markdown(e.text);
  const log = $('log'); const bottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.appendChild(div); if (bottom) log.scrollTop = log.scrollHeight;
}
function status(s) {
  for (const m of ['claude', 'codex']) $('ind-' + m).classList.toggle('working', s.state === 'working' && s.model === m);
}
function open(name) {
  if (source) source.close();
  room = name; $('log').innerHTML = ''; history.replaceState(null, '', '?room=' + encodeURIComponent(name));
  source = new EventSource('/api/rooms/' + encodeURIComponent(name) + '/events');
  source.addEventListener('entry', (ev) => render(JSON.parse(ev.data)));
  source.addEventListener('status', (ev) => status(JSON.parse(ev.data)));
  source.onerror = () => { $('err').textContent = 'connection lost, reconnecting…'; };
  source.onopen = () => { $('err').textContent = ''; };
}
async function post(path, body) {
  const r = await fetch('/api/rooms/' + encodeURIComponent(room) + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  if (!r.ok) $('err').textContent = (await r.json().catch(() => ({ error: r.statusText }))).error; else $('err').textContent = '';
}
async function send() { const t = $('text').value.trim(); if (!t || !room) return; $('text').value = ''; await post('/say', { text: t }); }
$('text').addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); send(); } });
$('send').onclick = send; $('stop').onclick = () => post('/stop');
$('room').onchange = (ev) => open(ev.target.value);
fetch('/api/rooms').then((r) => r.json()).then((list) => {
  for (const r of list.rooms) { const o = document.createElement('option'); o.value = o.textContent = r.name; $('room').appendChild(o); }
  if (!list.rooms.length) { $('err').textContent = 'No rooms yet: agentctl room new <name>'; return; }
  const name = list.rooms.some((r) => r.name === room) ? room : list.rooms[0].name;
  $('room').value = name; open(name);
});
</script></body></html>
`;
