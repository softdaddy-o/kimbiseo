import { z } from 'zod';
import type { LeaseView } from './modules/resources.js';

/**
 * RG1f (grant-decisions R15): the values of a grant review note, computed from the lease's own times. A pure function: it reads only its
 * arguments and is called by the reader that writes the review note, not by a `resources` handler (the handlers never read a review).
 */
export const GrantReviewState = z.enum(['pre-review', 'retrospective']);
export type GrantReviewState = z.infer<typeof GrantReviewState>;
export const GrantReviewDecision = z.enum(['agree', 'disagree', 'replaced']);
export type GrantReviewDecision = z.infer<typeof GrantReviewDecision>;

/** `known`: the value was read from the record; `unknown`: it could not be, and the value is null (never a guess). */
export type DataQuality = 'known' | 'unknown';

export interface GrantReviewNote {
  kind: LeaseView['leaseKind'];
  state: GrantReviewState;
  /** Null with `quality.decision` `unknown` when the review has no decision (R15-a). */
  decision: GrantReviewDecision | null;
  identity: string;
  /** Request to grant, in milliseconds; null when the lease was never granted or its times are inconsistent. */
  delayMs: number | null;
  /** First to last evidence of use, in milliseconds; null when there is no evidence or its times are inconsistent (R15-b). */
  usedMs: number | null;
  /** True when `usedMs` is known (a lease with no evidence is not used). */
  used: boolean;
  quality: { decision: DataQuality; delayMs: DataQuality; usedMs: DataQuality };
}

/** The fields of a lease that the review values read (a lease view has them all). */
export type GrantReviewLease = Pick<LeaseView, 'leaseKind' | 'holder' | 'requestedAt' | 'grantedAt' | 'startedAt' | 'heartbeatAt'>;

/**
 * Where the evidence times of the lease came from. `recorded`: the holder's own start and heartbeats. `substituted`: the times were filled by code, as
 * the grant import (RG1e) does for a held lease that had none (`startedAt` = the grant time, `heartbeatAt` = the import time); they say nothing about use,
 * so `usedMs` is unknown. The lease row stores it (`LeaseView.evidenceSource`, null when unknown); the review note writer reads it from the lease and passes it.
 */
export type GrantEvidenceSource = 'recorded' | 'substituted';

type Time = { kind: 'absent' } | { kind: 'bad' } | { kind: 'ok'; ms: number };
const time = (t: string | null): Time => {
  if (t === null) return { kind: 'absent' };
  const v = Date.parse(t);
  return Number.isFinite(v) ? { kind: 'ok', ms: v } : { kind: 'bad' };
};

/**
 * The evidence of use of a lease is the holder's own (R10, D6). The lease stores two times: `startedAt` (set by the first heartbeat) and `heartbeatAt` (the newest
 * heartbeat). `usedMs` is their distance. With only one of them present the use is 0 ms (one point of evidence; when only `heartbeatAt` is stored it is the
 * newest heartbeat). Neither present is no evidence (R15-b). A time that is present but cannot be read, a last evidence before the first, or substituted
 * times (`evidenceSource: 'substituted'`) make `usedMs` null with quality `unknown`: never a fallback to another time and never a guess.
 */
export function grantReviewNote(input: { lease: GrantReviewLease; state: GrantReviewState; decision?: GrantReviewDecision | null; evidenceSource: GrantEvidenceSource }): GrantReviewNote {
  const { lease } = input;
  const requested = time(lease.requestedAt);
  const granted = time(lease.grantedAt);
  const delay = requested.kind === 'ok' && granted.kind === 'ok' && granted.ms >= requested.ms ? granted.ms - requested.ms : null;
  const started = time(lease.startedAt);
  const beat = time(lease.heartbeatAt);
  let used: number | null = null;
  if (input.evidenceSource !== 'substituted' && started.kind !== 'bad' && beat.kind !== 'bad') {
    const first = started.kind === 'ok' ? started.ms : beat.kind === 'ok' ? beat.ms : null;
    const last = beat.kind === 'ok' ? beat.ms : first;
    if (first !== null && last !== null && last >= first) used = last - first;
  }
  const decision = input.decision ?? null;
  return {
    kind: lease.leaseKind,
    state: input.state,
    decision,
    identity: lease.holder,
    delayMs: delay,
    usedMs: used,
    used: used !== null,
    quality: { decision: decision === null ? 'unknown' : 'known', delayMs: delay === null ? 'unknown' : 'known', usedMs: used === null ? 'unknown' : 'known' },
  };
}
