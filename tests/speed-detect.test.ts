import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { speedFromScreen, speedFromSessionText, speedLaunchArgs, speedOfTier } from '../src/core/speed.ts';

describe('speed detection (SPEED0277-GUARD)', () => {
  it('reads the speed from the Codex status line only', () => {
    assert.equal(speedFromScreen('› \n\n  gpt-6.2-astra high · fast · 98% context left\n'), 'fast');
    assert.equal(speedFromScreen('› \n\n  gpt-6.2-sol medium · ultrafast\n'), 'ultrafast');
    assert.equal(speedFromScreen('› \n  ⚡ Fast mode on\n'), 'fast');
    assert.equal(speedFromScreen('› \n\n  gpt-6.2-sol medium · standard\n'), 'standard');
    assert.equal(speedFromScreen('› \n\n  gpt-6.2-sol medium · 98% context left\n'), undefined);
    // conversation text above the footer never counts
    assert.equal(speedFromScreen('• make the fast path faster\n• Ultrafast tier docs read\nline\nline\nline\n› \n  gpt-6.2-sol medium\n'), undefined);
    assert.equal(speedFromScreen('› run the fast tests\n'), undefined);
  });

  it('maps Codex service tiers to speeds', () => {
    assert.deepEqual([null, 'default', 'priority', 'fast', 'ultrafast', 'flex', 42].map(speedOfTier), ['standard', 'standard', 'fast', 'fast', 'ultrafast', 'flex', undefined]);
    const log = [
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2-sol', service_tier: 'priority' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2-sol', service_tier: null } }),
      '{"type":"event_msg","payload":',
    ].join('\n');
    assert.equal(speedFromSessionText(log), 'standard');
    assert.equal(speedFromSessionText(JSON.stringify({ type: 'turn_context', payload: { model: 'x' } })), undefined);
  });

  it('launch overrides follow providers_config.codex.allowed_speeds', () => {
    assert.deepEqual(speedLaunchArgs({}, 'codex'), ['-c', 'service_tier="default"', '-c', 'features.fast_mode=false', '-c', 'features.ultrafast_mode=false']);
    assert.deepEqual(speedLaunchArgs({ providersConfig: { codex: { allowedSpeeds: ['standard', 'fast'] } } }, 'codex'), ['-c', 'features.ultrafast_mode=false']);
    assert.deepEqual(speedLaunchArgs({}, 'claude'), []);
  });
});
