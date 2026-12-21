import { describe, expect, it } from 'vitest';
import { canOccupancyTransition, canResultTransition, canWaitTransition } from '../src/m8-occupancy.js';

describe('M8 occupancy state contracts', () => {
  it('accepts only the documented occupancy transitions', () => {
    expect(canOccupancyTransition('requested', 'granted')).toBe(true);
    expect(canOccupancyTransition('granted', 'active')).toBe(true);
    expect(canOccupancyTransition('active', 'idle')).toBe(true);
    expect(canOccupancyTransition('idle', 'released')).toBe(true);
    expect(canOccupancyTransition('released', 'active')).toBe(false);
    expect(canOccupancyTransition('expired', 'released')).toBe(false);
  });

  it('terminates an open wait exactly once', () => {
    expect(canWaitTransition('open', 'resolved')).toBe(true);
    expect(canWaitTransition('open', 'expired')).toBe(true);
    expect(canWaitTransition('open', 'cancelled')).toBe(true);
    expect(canWaitTransition('resolved', 'expired')).toBe(false);
  });

  it('reports an arrived result once', () => {
    expect(canResultTransition('arrived', 'reported')).toBe(true);
    expect(canResultTransition('reported', 'reported')).toBe(false);
  });
});

  it('rejects reclaim from granted and unknown runtime states', () => {
    expect(canOccupancyTransition('granted', 'released')).toBe(false);
    expect(canOccupancyTransition('bogus' as never, 'active')).toBe(false);
  });

  it('covers lease expiry from every live state and rejects all terminal exits', () => {
    for (const from of ['requested', 'granted', 'active', 'idle'] as const) expect(canOccupancyTransition(from, 'expired')).toBe(true);
    for (const from of ['released', 'expired'] as const) {
      for (const to of ['requested', 'granted', 'active', 'idle', 'released', 'expired'] as const) expect(canOccupancyTransition(from, to)).toBe(false);
    }
  });
