import { canonicalJson } from '@kimbiseo/contracts';
import type { Rec } from '@kimbiseo/contracts';

// Who may write a milestone row without an import (write-requests.md 7, step 4). A session may only change the status of a milestone (`kim roadmap status`); every other change
// of the row (a new milestone, its order, goal, dependencies, or the project it belongs to) belongs to the owner and a coordinator. Pure: no I/O.

/** What a `putMilestone` call carries that this rule reads. */
export interface MilestoneWriteFacts {
  projectId: string;
  order: number;
  goal: unknown;
  dependsOn: readonly string[] | null | undefined;
  origin?: string | undefined;
}

/**
 * True when the call changes nothing of the stored milestone but its status (or nothing): the milestone exists, the call names the same project, the same order, a goal with the
 * same canonical JSON, the same set of dependencies, and no `origin` (an import is another rule). A new milestone, and any change of project, order, goal or dependencies, is false.
 */
export function isStatusOnlyWrite(stored: Rec | null, req: MilestoneWriteFacts): boolean {
  if (stored === null || (req.origin !== undefined && req.origin !== null)) return false;
  if (req.projectId !== stored.projectId || req.order !== stored.order) return false;
  // Strict on both sides: a goal or a dependency list that is null, absent or not the stored kind is a change, never "the same as empty".
  if (req.goal === null || req.goal === undefined || stored.goal === null || stored.goal === undefined) return false;
  if (canonicalJson(req.goal) !== canonicalJson(stored.goal)) return false;
  if (!Array.isArray(req.dependsOn) || !Array.isArray(stored.dependsOn)) return false;
  // Elements are compared as they are: a non-string element on either side (a number "1" against 1) is a change, never coerced to equal.
  const haves = stored.dependsOn as unknown[];
  const wants = req.dependsOn as unknown[];
  if (!haves.every((d) => typeof d === 'string') || !wants.every((d) => typeof d === 'string')) return false;
  const have = new Set(haves as string[]);
  const want = new Set(wants as string[]);
  return have.size === want.size && [...want].every((d) => have.has(d));
}
