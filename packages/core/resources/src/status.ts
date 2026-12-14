// What a waiter of a request is told (grant-decisions.md R14). Only typed lease fields are read (G4).
import type { LeaseView, WaiterEvent } from '@kimbiseo/contracts';

export interface WaiterView {
  state: 'open' | 'held' | 'ended';
  event: WaiterEvent | null;
  reason: string | null;
}

type Fields = Pick<LeaseView, 'state' | 'endReason' | 'denyReason' | 'blockedReason'>;

/** The state and the notice of a request from its leases. The leases of a request are granted as a unit (R2), so one lease decides. */
export function waiterView(leases: readonly Fields[]): WaiterView | null {
  if (leases.length === 0) return null;
  const waiting = leases.find((l) => l.state === 'requested');
  if (waiting) return { state: 'open', event: null, reason: waiting.blockedReason };
  const held = leases.find((l) => l.state === 'granted');
  if (held) return { state: 'held', event: 'granted', reason: null };
  const l = leases[0]!;
  if (l.state === 'revoked') return { state: 'ended', event: 'revoked', reason: l.endReason };
  if (l.state === 'expired') return { state: 'ended', event: 'expired', reason: l.endReason };
  if (l.endReason === 'denied') return { state: 'ended', event: 'denied', reason: l.denyReason };
  if (l.endReason === 'withdrawn' || l.endReason === 'superseded') return { state: 'ended', event: 'withdrawn', reason: l.endReason };
  return { state: 'ended', event: 'released', reason: l.endReason };
}
