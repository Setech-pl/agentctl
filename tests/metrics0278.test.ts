import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeStats, renderStats, type TaskHistory } from '../src/core/history.ts';
import { contextWarningText, metricsFromSessions, metricsLine } from '../src/core/task-metrics.ts';

const claude = [
  { type: 'user', message: { role: 'user', content: 'go' } },
  { type: 'assistant', message: { id: 'm1', usage: { input_tokens: 10, cache_read_input_tokens: 8000, cache_creation_input_tokens: 2000, output_tokens: 50 } } },
  { type: 'assistant', message: { id: 'm1', usage: { input_tokens: 10, cache_read_input_tokens: 8000, cache_creation_input_tokens: 2000, output_tokens: 90 } } },
  { type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(9000) }, { type: 'tool_result', content: [{ type: 'text', text: 'small' }] }] } },
  { type: 'assistant', message: { id: 'm2', usage: { input_tokens: 0, cache_read_input_tokens: 30000, cache_creation_input_tokens: 0, output_tokens: 10 } } },
].map((o) => JSON.stringify(o)).join('\n');
const codex = [
  { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 50000, cached_input_tokens: 40000, output_tokens: 100 } } } },
  { type: 'response_item', payload: { type: 'function_call_output', output: 'y'.repeat(12000) } },
  { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 150000, cached_input_tokens: 150000, output_tokens: 100 } } } },
].map((o) => JSON.stringify(o)).join('\n');

describe('METRICS0278: per-task context metrics from session files', () => {
  it('Claude: one turn per message id, context = input + cache read + cache write, tool results > 2k tokens', () => {
    const m = metricsFromSessions([{ provider: 'claude', text: claude }]);
    delete m.lastContext;
    assert.deepEqual({ ...m, cacheReadShare: Math.round((m.cacheReadShare ?? 0) * 1000) }, { turns: 2, meanContext: 20005, maxContext: 30000, cacheReadShare: Math.round(38000 / 40010 * 1000), bigToolResults: 1 });
  });

  it('Codex: last_token_usage per turn, cached share, big function outputs; line and stats column', () => {
    const m = metricsFromSessions([{ provider: 'codex', text: codex }]);
    assert.deepEqual(m, { turns: 2, meanContext: 100000, maxContext: 150000, cacheReadShare: 0.95, bigToolResults: 1, lastContext: 150000 });
    assert.equal(metricsLine(m), '2 turns · ctx mean 100k / max 150k · cache-read 95% · 1 tool results > 2k tok');
    const row = { effective: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, movedTo: null, cancelled: false, durationMs: 1, tokens: null, result: null, metrics: m } as unknown as TaskHistory;
    const groups = computeStats([row]);
    assert.deepEqual(groups[0]!.context, { tasks: 1, medianMeanContext: 100000, maxContext: 150000, cacheReadShare: 0.95, bigToolResults: 1 });
    const lines = renderStats(groups);
    assert.match(lines[0]!, /CONTEXT/);
    assert.match(lines[1]!, /100k\/150k cache 95% big 1/);
  });

  it('SEND0278-CTX: send > 1 KB into a session above 150k tokens of context warns; short corrections and small sessions pass', () => {
    const long = 'z'.repeat(1500);
    assert.match(contextWarningText('NC-1', long, 160_000) ?? '', /^NC-1: 1\.5 KB sent into a session with 160k tokens of context \(> 150k\)/);
    assert.equal(contextWarningText('NC-1', 'fix the typo in line 3', 400_000), undefined);
    assert.equal(contextWarningText('NC-1', long, 90_000), undefined);
    assert.equal(contextWarningText('NC-1', long, undefined), undefined);
  });
});
