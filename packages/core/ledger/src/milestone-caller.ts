import { canonicalJson } from '@kimbiseo/contracts';
import type { Rec } from '@kimbiseo/contracts';

// Who may write a milestone row without an import (write-requests.md 7, step 4). A session may only change the status of a milestone (`kim roadmap status`); every other change
// of the row (a new milestone, its order, goal, dependencies, or the project it belongs to) belongs to the owner and a coordinator. Pure: no I/O.

/** What a `putMilestone` call carries that this rule reads. */
export interface MilestoneWriteFacts {
  projectId: string;
  order: number;
  goal: unknown;
  dependsOn: readonly string[];
  origin?: string | undefined;
}

/**
 * True when the call changes nothing of the stored milestone but its status (or nothing): the milestone exists, the call names the same project, the same order, a goal with the
 * same canonical JSON, the same set of dependencies, and no `origin` (an import is another rule). A new milestone, and any change of project, order, goal or dependencies, is false.
 */
export function isStatusOnlyWrite(stored: Rec | null, req: MilestoneWriteFacts): boolean {
  if (stored === null || (req.origin !== undefined && req.origin !== null)) return false;
  if (req.projectId !== stored.projectId || req.order !== stored.order) return false;
  if (canonicalJson(req.goal ?? {}) !== canonicalJson(stored.goal ?? {})) return false;
  const have = new Set(((stored.dependsOn as string[] | undefined) ?? []).map(String));
  const want = new Set(req.dependsOn);
  return have.size === want.size && [...want].every((d) => have.has(d));
}
