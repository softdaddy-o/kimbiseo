import { describe, expect, it } from 'vitest';
import { grantReviewNote } from '../src/grant-review.js';
import type { GrantReviewLease } from '../src/grant-review.js';

// RG1f: the review values of grant-decisions R15, from the lease's own times.

const lease = (over: Partial<GrantReviewLease> = {}): GrantReviewLease => ({
  leaseKind: 'normal',
  holder: 'run:r1',
  requestedAt: '2030-01-01T10:00:00.000Z',
  grantedAt: '2030-01-01T10:00:30.000Z',
  startedAt: '2030-01-01T10:01:00.000Z',
  heartbeatAt: '2030-01-01T10:21:00.000Z',
  ...over,
});

describe('grant review values (R15)', () => {
  it('a lease with evidence: delay from request to grant, use from the first to the last evidence, used true', () => {
    expect(grantReviewNote({ lease: lease(), state: 'retrospective', evidenceSource: 'recorded', decision: 'agree' })).toEqual({
      kind: 'normal',
      state: 'retrospective',
      decision: 'agree',
      identity: 'run:r1',
      delayMs: 30_000,
      usedMs: 20 * 60_000,
      used: true,
      quality: { decision: 'known', delayMs: 'known', usedMs: 'known' },
    });
  });

  it('R15-b: a lease with no evidence is not used and usedMs is null', () => {
    const n = grantReviewNote({ lease: lease({ startedAt: null, heartbeatAt: null }), state: 'retrospective', evidenceSource: 'recorded', decision: 'agree' });
    expect(n).toMatchObject({ used: false, usedMs: null, quality: { usedMs: 'unknown' }, delayMs: 30_000 });
  });

  it('R15-a: a review without a decision gives null with data quality unknown (undefined and null alike)', () => {
    for (const decision of [undefined, null]) {
      expect(grantReviewNote({ lease: lease(), state: 'pre-review', decision, evidenceSource: 'recorded' })).toMatchObject({ decision: null, quality: { decision: 'unknown' } });
    }
  });

  it('one point of evidence is a use of 0 ms (a start that was not recorded: the newest heartbeat is the only point)', () => {
    expect(grantReviewNote({ lease: lease({ startedAt: null, heartbeatAt: '2030-01-01T10:05:00.000Z' }), state: 'retrospective', evidenceSource: 'recorded' })).toMatchObject({ usedMs: 0, used: true });
    expect(grantReviewNote({ lease: lease({ startedAt: '2030-01-01T10:05:00.000Z', heartbeatAt: null }), state: 'retrospective', evidenceSource: 'recorded' })).toMatchObject({ usedMs: 0, used: true });
  });

  it('a lease never granted has no delay; times that cannot be read or run backwards give null, not a guess', () => {
    expect(grantReviewNote({ lease: lease({ grantedAt: null }), state: 'retrospective', evidenceSource: 'recorded' })).toMatchObject({ delayMs: null, quality: { delayMs: 'unknown' } });
    expect(grantReviewNote({ lease: lease({ grantedAt: '2030-01-01T09:00:00.000Z' }), state: 'retrospective', evidenceSource: 'recorded' }).delayMs).toBeNull();
    expect(grantReviewNote({ lease: lease({ heartbeatAt: '2030-01-01T09:00:00.000Z' }), state: 'retrospective', evidenceSource: 'recorded' })).toMatchObject({ usedMs: null, used: false });
    expect(grantReviewNote({ lease: lease({ requestedAt: 'not a time' }), state: 'retrospective', evidenceSource: 'recorded' }).delayMs).toBeNull();
  });

  it('boundaries: a grant at the very moment of the request is a delay of 0, and a start at the very moment of the last heartbeat is a use of 0', () => {
    expect(grantReviewNote({ lease: lease({ grantedAt: '2030-01-01T10:00:00.000Z' }), state: 'retrospective', evidenceSource: 'recorded' })).toMatchObject({ delayMs: 0, quality: { delayMs: 'known' } });
    expect(grantReviewNote({ lease: lease({ startedAt: '2030-01-01T10:21:00.000Z' }), state: 'retrospective', evidenceSource: 'recorded' })).toMatchObject({ usedMs: 0, used: true, quality: { usedMs: 'known' } });
  });

  it('a time that is present but unreadable gives null with quality unknown, with no fallback to the other time (P2-2 of the review)', () => {
    expect(grantReviewNote({ lease: lease({ startedAt: 'garbage' }), state: 'retrospective', evidenceSource: 'recorded' })).toMatchObject({ usedMs: null, used: false, quality: { usedMs: 'unknown' } });
    expect(grantReviewNote({ lease: lease({ heartbeatAt: 'garbage' }), state: 'retrospective', evidenceSource: 'recorded' })).toMatchObject({ usedMs: null, used: false, quality: { usedMs: 'unknown' } });
    expect(grantReviewNote({ lease: lease({ startedAt: null, heartbeatAt: 'garbage' }), state: 'retrospective', evidenceSource: 'recorded' }).usedMs).toBeNull();
    expect(grantReviewNote({ lease: lease({ grantedAt: 'garbage' }), state: 'retrospective', evidenceSource: 'recorded' })).toMatchObject({ delayMs: null, quality: { delayMs: 'unknown' } });
  });

  it('times that code substituted at the grant import are no evidence: used false and usedMs null even though both times exist (P2-1 of the review)', () => {
    const imported = lease({ startedAt: '2030-01-01T10:00:30.000Z', heartbeatAt: '2030-01-02T08:00:00.000Z' });
    expect(grantReviewNote({ lease: imported, state: 'retrospective', evidenceSource: 'substituted' })).toMatchObject({ usedMs: null, used: false, quality: { usedMs: 'unknown' }, delayMs: 30_000 });
    expect(grantReviewNote({ lease: imported, state: 'retrospective', evidenceSource: 'recorded' }).used).toBe(true);
  });
});
