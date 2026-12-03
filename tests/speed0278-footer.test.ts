import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROMPT_PREAMBLE_DEFAULT, readSpeedHolds, recordSpeedReading, speedFromScreen, speedHoldFile, speedHoldText } from '../src/core/speed.ts';

// SPEED0278-FOOTER: 0.27.7 held every Codex start on a host when the bottom screen lines had "ultrafast" next to anything that matched
// its loose model pattern (a codex/… branch, the echoed prompt preamble, agent text "speed ultrafast").
describe('SPEED0278-FOOTER', () => {
  it('SPEED0278-FOOTER: preamble, agent text and codex/… branch names on screen give no speed reading', () => {
    const preamble = 'Speed must be Standard. If Fast or Ultrafast is active, stop and report `Werdykt: BLOCKED – speed <mode>`.';
    assert.equal(speedFromScreen(`› ${preamble}\n  Model: gpt-6.1-sol · effort medium\n`), undefined);
    assert.equal(speedFromScreen(`• codex/STREET-DIFF-OPO-1: ${preamble}\n› \n`), undefined);
    assert.equal(speedFromScreen('• speed ultrafast is banned on codex/MERGE-TRAIN-27\n• codex/OPO-1 ultrafast fast\n› \n'), undefined);
    assert.equal(speedFromScreen('› check speed ultrafast for gpt-6.2-sol\n  ~/w/codex/MERGE-TRAIN-27 · ultrafast\n'), undefined);
    assert.equal(speedFromScreen(`${PROMPT_PREAMBLE_DEFAULT.codex}\n› \n`), undefined);
    assert.ok(!/\b(?:fast|ultrafast|standard)\b/i.test(PROMPT_PREAMBLE_DEFAULT.codex!), 'the default preamble names no speed word');
  });

  it('SPEED0278-FOOTER: a real Codex footer row is still read', () => {
    assert.equal(speedFromScreen('› \n\n  GPT-6.2-Sol medium Ultrafast\n'), 'ultrafast');
    assert.equal(speedFromScreen('› \n\n  gpt-6.1-sol medium · Fast\n'), 'fast');
    assert.equal(speedFromScreen('› \n\n  gpt-6.2-astra high · fast · 98% context left\n'), 'fast');
    assert.equal(speedFromScreen('gpt-6.1-sol medium · Standard · ~/w/codex/X'), 'standard');
    assert.equal(speedFromScreen('codex/MERGE-TRAIN-27 medium · ultrafast'), undefined);
    assert.equal(speedFromScreen('gpt-6.1-sol says ultrafast'), undefined);
  });

  it('SPEED0278-FOOTER: a hold written by the 0.27.7 detector no longer stops Codex starts; a new reading still holds', () => {
    const stateDir = fs.mkdtempSync(path.join(process.env.AGENTCTL_LIVE_CACHE ?? os.tmpdir(), 'speed0278-'));
    fs.writeFileSync(speedHoldFile({ stateDir }), JSON.stringify({ local: { speed: 'ultrafast', task: 'MERGE-TRAIN-27', at: '2026-12-01T00:00:00Z' } }));
    assert.equal(speedHoldText({ stateDir }, 'codex', undefined), undefined);
    assert.equal(recordSpeedReading({ stateDir }, undefined, 'T1', 'ultrafast', ['standard'], 0), true);
    assert.equal(readSpeedHolds({ stateDir }).local?.task, 'T1');
    assert.match(speedHoldText({ stateDir }, 'codex', undefined) ?? '', /speed ultrafast w T1/);
  });
});
