import { describe, expect, it } from 'vitest';
import { reclaimGate } from '../src/reclaim-gate.js';
import type { Reading } from '../src/reclaim-gate.js';

const gate = (readings: Array<Reading | null>, confirmAlive = false, confirmUnknown = false) => reclaimGate({ readings, confirmAlive, confirmUnknown });

describe('kim grant reclaim gate (one row per reading)', () => {
  it('idle and gone go ahead without a flag', () => {
    expect(gate(['idle'])).toEqual({ go: true });
    expect(gate(['gone'])).toEqual({ go: true });
    expect(gate(['idle', 'gone'])).toEqual({ go: true });
  });

  it('alive is refused without --confirm-alive and goes ahead with it', () => {
    expect(gate(['alive'])).toEqual({ go: false, reason: 'alive' });
    expect(gate(['idle', 'alive'])).toEqual({ go: false, reason: 'alive' });
    expect(gate(['alive'], true)).toEqual({ go: true });
  });

  it('unknown is refused without --confirm-unknown, and --confirm-alive does not cover it', () => {
    expect(gate(['unknown'])).toEqual({ go: false, reason: 'unknown' });
    expect(gate(['unknown'], true)).toEqual({ go: false, reason: 'unknown' });
    expect(gate(['unknown'], false, true)).toEqual({ go: true });
  });

  it('a lease with no reading at all counts as unknown', () => {
    expect(gate([null])).toEqual({ go: false, reason: 'unknown' });
    expect(gate(['idle', null])).toEqual({ go: false, reason: 'unknown' });
    expect(gate([null], false, true)).toEqual({ go: true });
  });

  it('both an alive and an unknown lease need both flags', () => {
    expect(gate(['alive', 'unknown'], true)).toEqual({ go: false, reason: 'unknown' });
    expect(gate(['alive', 'unknown'], false, true)).toEqual({ go: false, reason: 'alive' });
    expect(gate(['alive', 'unknown'], true, true)).toEqual({ go: true });
  });

  it('no granted lease (a request that only waits) has nothing to read and goes ahead', () => {
    expect(gate([])).toEqual({ go: true });
  });
});
