import type { LeaseView } from './modules/resources.js';

/**
 * The end of a lease's time: its `expiresAt`, else `grantedAt` + `etaMin` (a session grant has no `expiresAt`, only the estimate), else null (no time limit of its own).
 * The one definition of "overdue" for a lease (#2089 U1). The resources module fills `LeaseView.dueAt` with it when it builds a view, so a page that only displays
 * the view needs no copy of the rule; the reports and `occupancyOf` call it on the lease they hold. Derived, never stored.
 */
export function leaseDueAt(l: Pick<LeaseView, 'expiresAt' | 'grantedAt' | 'etaMin'>): string | null {
  if (l.expiresAt) return l.expiresAt;
  if (l.etaMin !== null && l.etaMin !== undefined && l.grantedAt && Number.isFinite(Date.parse(l.grantedAt))) return new Date(Date.parse(l.grantedAt) + l.etaMin * 60_000).toISOString();
  return null;
}
