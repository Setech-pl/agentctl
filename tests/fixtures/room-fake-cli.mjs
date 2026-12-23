#!/usr/bin/env node
// ROOM0345 fake `claude` / `codex` CLI: no inference, no network. Behaviour comes from $FAKE_SCRIPT (JSON {claude: [...], codex: [...]}):
// each call takes the next response of its kind (a string is the answer; {sleep, text}, {fail, code}, {limit: true}); exhausted → PASS.
// Every call is logged as one JSON line to $FAKE_LOG: {kind, argv, stdin, cwd, pid}. $FAKE_REJECT_MODEL rejects that --model / model=.
import fs from 'node:fs';

const kind = process.env.FAKE_KIND === 'codex' ? 'codex' : 'claude';
const argv = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8');
const log = process.env.FAKE_LOG;
if (log) fs.appendFileSync(log, `${JSON.stringify({ kind, argv, stdin, cwd: process.cwd(), pid: process.pid })}\n`);
const script = process.env.FAKE_SCRIPT ? JSON.parse(fs.readFileSync(process.env.FAKE_SCRIPT, 'utf8')) : {};
const counterFile = `${process.env.FAKE_SCRIPT ?? '/nonexistent'}.${kind}.n`;
const model = kind === 'claude' ? argv[argv.indexOf('--model') + 1] : (argv.find((a) => a.startsWith('model=')) ?? '').slice(6).replace(/^"|"$/g, '');
const out = (s) => process.stdout.write(s);

async function main() {
  if (process.env.FAKE_REJECT_MODEL && model === process.env.FAKE_REJECT_MODEL) {
    if (kind === 'claude') out(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: `There's an issue with the selected model (${model}). It may not exist or you may not have access to it.` }));
    else out(`${JSON.stringify({ type: 'error', message: `unknown model ${model}` })}\n`);
    process.exitCode = 1; return;
  }

  let n = 0;
  try { n = Number(fs.readFileSync(counterFile, 'utf8')); } catch { /* first call */ }
  if (process.env.FAKE_SCRIPT) fs.writeFileSync(counterFile, String(n + 1));
  let r = (script[kind] ?? [])[n] ?? 'PASS';
  if (typeof r === 'string') r = { text: r };
  if (r.sleep) await new Promise((res) => setTimeout(res, r.sleep));

  const resumeAt = kind === 'claude' ? argv.indexOf('--resume') : argv.indexOf('resume');
  const session = resumeAt >= 0 ? (kind === 'claude' ? argv[resumeAt + 1] : argv[argv.length - 2]) : `${kind}-session-${n + 1}`;
  if (r.limit) {
    if (kind === 'claude') out(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Claude AI usage limit reached|1766500000', session_id: session }));
    else out(`${JSON.stringify({ type: 'thread.started', thread_id: session })}\n${JSON.stringify({ type: 'error', message: "You've hit your usage limit. Try again later." })}\n`);
    process.exitCode = 1; return;
  }
  if (r.fail) { process.stderr.write(`${r.fail}\n`); process.exitCode = r.code ?? 2; return; }
  if (kind === 'claude') out(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: r.text, session_id: session }));
  else out([{ type: 'thread.started', thread_id: session }, { type: 'turn.started' }, { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: r.text } }, { type: 'turn.completed', usage: {} }].map((e) => JSON.stringify(e)).join('\n') + '\n');
}
await main();
