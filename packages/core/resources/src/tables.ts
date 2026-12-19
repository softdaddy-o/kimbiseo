// The transition tables of leases and release directives (core 5.5 and 4.6) as data.
// Code never decides a state change on its own: it asks these tables. The tests walk every row and
// every pair that is not a row.
import type { DirectiveState, LeaseState } from '@kimbiseo/contracts';

export type LeaseEvent = 'request' | 'grant' | 'withdraw' | 'not-started' | 'heartbeat' | 'expire' | 'return' | 'amend' | 'requeue' | 'supersede' | 'extend' | 'reclaim' | 'deny' | 'holder-gone' | 'owner-release';

export interface LeaseRow {
  from: LeaseState | null;
  event: LeaseEvent;
  to: LeaseState;
  /** What must hold, in words. The tests name the same condition. */
  when: string;
  /** Set on the lease when this row is applied. */
  endReason?: 'not-started' | 'expired' | 'returned' | 'withdrawn' | 'superseded' | 'denied' | 'inactive' | 'holder-gone' | 'owner-released';
}

export const LEASE_TRANSITIONS: readonly LeaseRow[] = [
  { from: null, event: 'request', to: 'requested', when: 'always' },
  { from: 'requested', event: 'grant', to: 'granted', when: 'capacity of the mode free, no incompatible overlapping lease, resource available, first in order among the requests that are not non-reserving, no open directive' },
  // Added: the caller no longer wants a lease that was never granted (saga compensation). Core 5.5 lists no row for it.
  { from: 'requested', event: 'withdraw', to: 'released', when: 'the requester gives it up', endReason: 'withdrawn' },
  { from: 'granted', event: 'not-started', to: 'revoked', when: 'no first heartbeat by startBy', endReason: 'not-started' },
  { from: 'granted', event: 'heartbeat', to: 'granted', when: 'the holder is alive' },
  { from: 'granted', event: 'expire', to: 'expired', when: 'now > expiresAt', endReason: 'expired' },
  { from: 'granted', event: 'return', to: 'released', when: 'the holding run ended', endReason: 'returned' },
  // Grant decisions (grant-decisions.md, unit RG1a). Hold and yield notices change no state, so they are events of the lease, not rows.
  { from: 'requested', event: 'amend', to: 'requested', when: 'only reference, resources, etaMin, need, priority or note change; same id and queue position' },
  { from: 'granted', event: 'requeue', to: 'requested', when: 'the lease was never started and the holder asks; the original queue position is kept' },
  { from: 'requested', event: 'supersede', to: 'released', when: 'the same work item and session send a new request id of the same family (requestFamily)', endReason: 'superseded' },
  { from: 'granted', event: 'extend', to: 'granted', when: 'the owner raises etaMin' },
  { from: 'granted', event: 'reclaim', to: 'released', when: 'overdue, no evidence of use for inactiveMin minutes and the conditions of reclaimDecision hold', endReason: 'inactive' },
  { from: 'requested', event: 'deny', to: 'released', when: 'the manager refuses: invalid request at entry, unknown resource, approval wait over', endReason: 'denied' },
  // lease-reclaim.md: a queued request whose own waiter went silent, and the owner's release of someone else's lease.
  // lease-reclaim.md 6: a queued request is judged by its own liveness. `heartbeat` on a requested lease only records that its waiter is alive.
  { from: 'requested', event: 'heartbeat', to: 'requested', when: 'the waiter of this request is alive' },
  { from: 'requested', event: 'holder-gone', to: 'released', when: 'this request\'s own waiter has been silent for queueMaxSilentMin (no heartbeat, else its age); never because of another lease of the same holder string', endReason: 'holder-gone' },
  { from: 'granted', event: 'owner-release', to: 'released', when: 'the owner or a coordinator releases it (releaseAsOwner)', endReason: 'owner-released' },
  { from: 'requested', event: 'owner-release', to: 'released', when: 'the owner or a coordinator releases it (releaseAsOwner)', endReason: 'owner-released' },
];

export const LEASE_STATES: readonly LeaseState[] = ['requested', 'granted', 'revoked', 'expired', 'released'];
export const LEASE_EVENTS: readonly LeaseEvent[] = ['request', 'grant', 'withdraw', 'not-started', 'heartbeat', 'expire', 'return', 'amend', 'requeue', 'supersede', 'extend', 'reclaim', 'deny', 'holder-gone', 'owner-release'];
/** States no event leaves. */
export const LEASE_FINAL: readonly LeaseState[] = ['revoked', 'expired', 'released'];

export function leaseNext(from: LeaseState | null, event: LeaseEvent): LeaseRow | null {
  return LEASE_TRANSITIONS.find((r) => r.from === from && r.event === event) ?? null;
}

export type DirectiveEvent =
  | 'request'
  | 'observed-gone'
  | 'ack-timeout'
  | 'ack'
  | 'done-timeout'
  | 'report-failed'
  | 'report-done'
  | 'escalate'
  | 'reason-gone'
  | 'user-keep';

export interface DirectiveRow {
  from: DirectiveState | null;
  event: DirectiveEvent;
  to: DirectiveState;
  when: string;
  /** Rows of the first slice (M7). The rest is in the table so the states are complete, but nothing calls them yet (core 4.6 stages). */
  m7: boolean;
}

export const DIRECTIVE_TRANSITIONS: readonly DirectiveRow[] = [
  { from: null, event: 'request', to: 'requested', when: 'directRelease: lease expiry, reclaim or a user request', m7: true },
  { from: 'requested', event: 'observed-gone', to: 'done', when: 'observe says present=false', m7: true },
  { from: 'requested', event: 'ack-timeout', to: 'expired', when: 'nobody acknowledged by ackBy', m7: true },
  { from: 'requested', event: 'ack', to: 'acked', when: 'an actor takes it', m7: false },
  { from: 'requested', event: 'reason-gone', to: 'cancelled', when: 'the reason for the directive disappeared', m7: true },
  { from: 'acked', event: 'observed-gone', to: 'done', when: 'observe says present=false by doneBy', m7: false },
  { from: 'acked', event: 'report-done', to: 'done', when: 'the actor reports done', m7: false },
  { from: 'acked', event: 'report-failed', to: 'failed', when: 'the actor reports failure', m7: false },
  { from: 'acked', event: 'done-timeout', to: 'failed', when: 'still present at doneBy', m7: false },
  { from: 'acked', event: 'reason-gone', to: 'cancelled', when: 'the reason for the directive disappeared', m7: false },
  { from: 'expired', event: 'escalate', to: 'escalated', when: 'always (same round)', m7: true },
  { from: 'failed', event: 'escalate', to: 'escalated', when: 'always (same round)', m7: false },
  { from: 'escalated', event: 'observed-gone', to: 'done', when: 'the person brought it down; observe says present=false', m7: true },
  { from: 'escalated', event: 'user-keep', to: 'cancelled', when: 'the person answered: keep it as is', m7: true },
];

export const DIRECTIVE_STATES: readonly DirectiveState[] = ['requested', 'acked', 'done', 'failed', 'expired', 'escalated', 'cancelled'];
export const DIRECTIVE_EVENTS: readonly DirectiveEvent[] = ['request', 'observed-gone', 'ack-timeout', 'ack', 'done-timeout', 'report-failed', 'report-done', 'escalate', 'reason-gone', 'user-keep'];
/** A directive in one of these states blocks new leases on its resource and holds the single open slot. */
export const DIRECTIVE_OPEN: readonly DirectiveState[] = ['requested', 'acked', 'expired', 'failed', 'escalated'];

export function directiveNext(from: DirectiveState | null, event: DirectiveEvent): DirectiveRow | null {
  return DIRECTIVE_TRANSITIONS.find((r) => r.from === from && r.event === event) ?? null;
}

/** Options of the user question of an escalated directive (core 4.6). The last one needs a plugin with `stop` and a resource that is not user-protected. */
export function escalationOptions(o: { pluginCanStop: boolean; userProtected: boolean }): Array<'user-brings-down' | 'keep-as-is' | 'plugin-forces-down'> {
  return o.pluginCanStop && !o.userProtected ? ['user-brings-down', 'keep-as-is', 'plugin-forces-down'] : ['user-brings-down', 'keep-as-is'];
}
