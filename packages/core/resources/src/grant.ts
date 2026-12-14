// The order of the waiting leases of one resource (grant-decisions.md R2). The grant itself is `evaluateRequest` in decisions.ts.
// Nothing here reads text (G4).

export interface Ranked {
  id: string;
  /** A whole number; higher goes first. There is no unknown priority (R2). */
  priority: number;
  requestedAt: string;
}

/** R2: priority (higher first), then the earlier request time, then the id. No waiting-time correction. */
export function queueOrder<T extends Ranked>(waiting: readonly T[]): T[] {
  return [...waiting].sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    if (a.requestedAt !== b.requestedAt) return a.requestedAt < b.requestedAt ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
