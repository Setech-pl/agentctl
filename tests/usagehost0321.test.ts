import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildUsageReport, renderUsage } from '../src/core/usage-report.ts';
import { collectTaskUsage, openReader } from '../src/core/usage.ts';
import { makeConfig, seedTask, useScratch } from './helpers.ts';

/*
 * ACTL-0321 agentctl-823 (chat:hems): `agentctl usage` showed Claude tasks on host pc with 0 sessions and n/d, like a task that never ran:
 * their session logs live in ~/.claude/projects on that host and were never read here.
 */
const scratch = useScratch();

describe('USAGEHOST0321: agentctl-823, usage of a task on another host', () => {
  it('a host task with no readable session log says its usage was not read from that host', () => {
    const config = makeConfig(scratch.sub('usage-host'));
    const now = Date.now();
    const remote = seedTask(config, 'HEMS-PC', { host: 'pc' });
    const local = seedTask(config, 'MAC-1');
    const usage = collectTaskUsage(config, openReader(config), [remote, local], now);
    assert.equal(usage.get('HEMS-PC')!.unreadHost, 'pc');
    assert.equal(usage.get('MAC-1')!.unreadHost, undefined);
    const rows = new Map([['HEMS-PC', { state: 'working' as const, closed: false, cancelled: false, window: 'alive' as const }]]);
    const report = buildUsageReport({ now, providers: ['claude'], plans: {} as never, records: [remote, local], usage, rows });
    const row = report.tasks.find(t => t.task === 'HEMS-PC')!;
    assert.equal(row.known, false);
    assert.equal(row.unreadHost, 'pc');
    const text = renderUsage(report).join('\n');
    assert.match(text, /n\/d \(host pc\)/);
    assert.match(text, /Usage of HEMS-PC not read from host pc/);
  });
});
