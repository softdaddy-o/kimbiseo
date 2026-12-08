// The decisions of the lease queue as pure functions, so each one is tested row by row.

export interface Ranked {
  id: string;
  /** Null when the priority lookup failed. */
  priority: number | null;
  requestedAt: string;
}

/**
 * Order of the waiting leases of one resource: higher priority first, with +1 for every `agingMs` waited
 * (so a low-priority request is not starved), then the earlier request, then the id. A priority that could not be
 * looked up sorts after every known one, so it never blocks the head of the queue (core 5.5).
 */
export function queueOrder<T extends Ranked>(waiting: readonly T[], nowMs: number, agingMs: number): T[] {
  // agingMs <= 0 turns aging off (the legacy behavior, grant-decisions.md Q2): only priority, request time and id order the queue.
  const score = (r: T): number | null =>
    r.priority === null ? null : agingMs > 0 ? r.priority + Math.floor(Math.max(0, nowMs - Date.parse(r.requestedAt)) / agingMs) : r.priority;
  return [...waiting].sort((a, b) => {
    const sa = score(a);
    const sb = score(b);
    if (sa === null && sb !== null) return 1;
    if (sa !== null && sb === null) return -1;
    if (sa !== null && sb !== null && sa !== sb) return sb - sa;
    if (a.requestedAt !== b.requestedAt) return a.requestedAt < b.requestedAt ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export interface GrantInput {
  capacity: number;
  mode: 'exclusive' | 'shared';
  /** Modes of the leases granted on this resource now. */
  held: ReadonlyArray<'exclusive' | 'shared'>;
  /** A better-ranked lease of this resource is still waiting (first in order is required). */
  waitingAhead: boolean;
  /** Ids of resources linked by `exclusiveWith` (either direction) that have a granted lease. */
  conflicts: readonly string[];
  /** `available` of the last observation; an observation that failed counts as available. */
  available: boolean;
  busyReason?: string | undefined;
  /** A release directive is open on the resource. */
  directiveOpen: boolean;
  /** The observation that says whether the user is using the machine failed (fail-closed for machine resources). */
  presenceUnknown?: boolean;
}

export type GrantDecision = { grant: true } | { grant: false; reason: string };

/** The `grant` row of core 5.5, checked in a fixed order so the reason is always the first thing that stops it. */
export function decideGrant(i: GrantInput): GrantDecision {
  if (i.directiveOpen) return { grant: false, reason: 'directive-open' };
  if (i.presenceUnknown) return { grant: false, reason: 'presence-unknown' };
  if (!i.available) return { grant: false, reason: `busy${i.busyReason ? `:${i.busyReason}` : ''}` };
  if (i.waitingAhead) return { grant: false, reason: 'queue' };
  if (i.conflicts.length > 0) return { grant: false, reason: `exclusive-with:${i.conflicts[0]}` };
  if (i.mode === 'exclusive') return i.held.length === 0 ? { grant: true } : { grant: false, reason: 'capacity' };
  if (i.held.includes('exclusive')) return { grant: false, reason: 'capacity' };
  return i.held.length < i.capacity ? { grant: true } : { grant: false, reason: 'capacity' };
}
