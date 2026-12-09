import { grantReviewNote } from '@kimbiseo/contracts';
import type { GrantEvidenceSource, GrantReviewDecision, GrantReviewNote, GrantReviewState, LeaseView } from '@kimbiseo/contracts';

/**
 * RG1g: the reader that writes a grant review note (grant-decisions.md R15). It reads the lease and nothing else, and calls the pure `grantReviewNote`
 * with the evidence source written out: it never leaves `evidenceSource` to a default.
 *
 * The one fact it needs, where `startedAt` and `heartbeatAt` came from, is stored on the lease row (`LeaseView.evidenceSource`, resources data version 3):
 * `recorded` for a lease the resource manager granted and for an imported lease whose old record had its own start and heartbeat, `substituted` for an
 * imported held lease that had none of them (the import filled them from the grant and import times). A lease written before version 3 has null;
 * null is read as `substituted` (the safe side: the use stays unknown, never a made-up `used: true`).
 * Transitions: none; the reader changes nothing. A lease that does not exist gives `null` (there is nothing to review).
 */
export interface ReviewNoteSources {
  /** The lease with this id, or null. */
  lease(leaseId: string): Promise<LeaseView | null>;
}

/** The evidence source of a lease as the note uses it: an unknown source is `substituted`. */
export function evidenceSourceOf(lease: Pick<LeaseView, 'evidenceSource'>): GrantEvidenceSource {
  return lease.evidenceSource === 'recorded' ? 'recorded' : 'substituted';
}

/** Builds the review note of one lease. `null` when the lease does not exist. */
export async function writeGrantReviewNote(src: ReviewNoteSources, o: { leaseId: string; state: GrantReviewState; decision?: GrantReviewDecision | null }): Promise<GrantReviewNote | null> {
  const lease = await src.lease(o.leaseId);
  if (!lease) return null;
  return grantReviewNote({ lease, state: o.state, decision: o.decision ?? null, evidenceSource: evidenceSourceOf(lease) });
}
