import { MILESTONE_TEXT_KEYS, applyGoalChange, applyMilestoneText, checkTitle, editableOfProject, milestoneTextOf, staleOfMilestone, staleOfProject } from '@kimbiseo/contracts';
import type { ProjectExpect, Rec, RequestOp, Tx } from '@kimbiseo/contracts';
import { dependsOnProblem } from './invariants.js';

// The planning half of a roadmap text write (write-requests.md 4): what a write would change, decided from the stored rows and the arguments, with no write.
// `editProject`, `editMilestone` and the request path (the dry-run at filing, later the apply) all call these, so there is one place that says what a write does and
// when it is refused. Pure except `planMilestoneAdd`, which only reads through the transaction it is given.

/** A refusal: the reason a caller prints, and for `stale` the stored values that differ from `expect`. */
export interface Refusal {
  ok: false;
  reason: string;
  current?: Rec;
}

export type Diff = Record<string, { from: unknown; to: unknown }>;

export interface ProjectSetInput {
  title?: string;
  text?: string;
  group?: string | null;
  rank?: number | null;
  addTags?: string[];
  removeTags?: string[];
}

/** What an edit of a project would write: the new title and goal, and the changed fields with their old and new values. */
export function planProjectEdit(stored: { title: string; goal: unknown }, set: ProjectSetInput, expect: ProjectExpect): Refusal | { ok: true; title: string; goal: Rec; diff: Diff } {
  const before = editableOfProject(stored);
  const stale = staleOfProject(stored, expect);
  if (Object.keys(stale).length > 0) return { ok: false, reason: 'stale', current: stale };
  let title = stored.title;
  if (set.title !== undefined) {
    const t = checkTitle(set.title);
    if (!t.ok) return { ok: false, reason: 'evidence-invalid:title' };
    title = t.title;
  }
  const { title: _title, ...goalChange } = set;
  const changed = applyGoalChange((stored.goal ?? {}) as Rec, goalChange);
  if ('error' in changed) return { ok: false, reason: `evidence-invalid:${changed.error.slice(0, 80)}` };
  const after = editableOfProject({ title, goal: changed.goal });
  const diff: Diff = {};
  for (const k of ['title', 'text', 'group', 'rank'] as const) if (before[k] !== after[k]) diff[k] = { from: before[k], to: after[k] };
  const tagsBefore = JSON.stringify(((stored.goal as Rec | null)?.tags as unknown[] | undefined) ?? []);
  const tagsAfter = JSON.stringify((changed.goal.tags as unknown[] | undefined) ?? []);
  if (tagsBefore !== tagsAfter) diff.tags = { from: JSON.parse(tagsBefore), to: JSON.parse(tagsAfter) };
  return { ok: true, title, goal: changed.goal, diff };
}

/** What an edit of the four texts of a milestone would write. */
export function planMilestoneEdit(storedGoal: unknown, set: Partial<Record<(typeof MILESTONE_TEXT_KEYS)[number], string>>, expect: Partial<Record<(typeof MILESTONE_TEXT_KEYS)[number], string>>): Refusal | { ok: true; goal: Rec; diff: Diff } {
  const stale = staleOfMilestone(storedGoal, expect);
  if (Object.keys(stale).length > 0) return { ok: false, reason: 'stale', current: stale };
  const changed = applyMilestoneText((((storedGoal as Rec | null) ?? {}) as Rec), set);
  if ('error' in changed) return { ok: false, reason: `evidence-invalid:${'field' in changed ? changed.field : 'text'}` };
  const diff: Diff = {};
  for (const k of MILESTONE_TEXT_KEYS) {
    const from = milestoneTextOf(storedGoal, k);
    const to = milestoneTextOf(changed.goal, k);
    if (set[k] !== undefined && from !== to) diff[k] = { from, to };
  }
  return { ok: true, goal: changed.goal, diff };
}

export interface MilestoneAddInput {
  projectId: string;
  id: string;
  title: string;
  goal: string;
  deliverable: string;
  success: string;
  dependsOn: string[];
}

/**
 * What adding a milestone to a project would write: the row (its order is the largest stored order of the project plus one, read in the caller's transaction) and the
 * diff. Refused when the project is unknown (`unknown-project`), the id is taken (`milestone-exists`), a text breaks the edit rules, or a dependency is not a milestone
 * of the project or leads back (`dependsOn-unknown`, `dependsOn-cycle`).
 */
export async function planMilestoneAdd(tx: Tx, a: MilestoneAddInput): Promise<Refusal | { ok: true; row: { projectId: string; order: number; goal: Rec; dependsOn: string[] }; diff: Diff }> {
  if (!(await tx.get('projects', a.projectId))) return { ok: false, reason: 'unknown-project' };
  if (await tx.get('milestones', a.id)) return { ok: false, reason: 'milestone-exists' };
  const built = applyMilestoneText({}, { title: a.title, goal: a.goal, deliverable: a.deliverable, success: a.success });
  if ('error' in built) return { ok: false, reason: `evidence-invalid:${built.field}` };
  const deps = [...new Set(a.dependsOn)];
  const problem = await dependsOnProblem(tx, a.projectId, a.id, deps);
  if (problem) return { ok: false, reason: problem };
  let last = 0;
  for (const m of await tx.find('milestones', { where: { projectId: a.projectId }, limit: 100000 })) last = Math.max(last, m.order as number);
  const order = last + 1;
  const diff: Diff = { id: { from: null, to: a.id }, order: { from: null, to: order }, dependsOn: { from: null, to: deps } };
  for (const k of MILESTONE_TEXT_KEYS) diff[k] = { from: null, to: milestoneTextOf(built.goal, k) };
  return { ok: true, row: { projectId: a.projectId, order, goal: built.goal, dependsOn: deps }, diff };
}

/** The dry-run of a request: the writer's plan for its arguments against the stored state, as the record kept in `meta.dryRun`. */
export async function dryRunOf(tx: Tx, op: RequestOp, args: Rec): Promise<{ ok: true; diff: Diff } | Refusal> {
  if (op === 'milestone.add') {
    const r = await planMilestoneAdd(tx, args as unknown as MilestoneAddInput);
    return r.ok ? { ok: true, diff: r.diff } : r;
  }
  if (op === 'milestone.set') {
    const stored = await tx.get('milestones', args.id as string);
    if (!stored) return { ok: false, reason: 'unknown' };
    const r = planMilestoneEdit(stored.goal, args.set as never, args.expect as never);
    return r.ok ? { ok: true, diff: r.diff } : r;
  }
  const stored = await tx.get('projects', args.id as string);
  if (!stored) return { ok: false, reason: 'unknown' };
  const r = planProjectEdit({ title: stored.title as string, goal: stored.goal }, args.set as ProjectSetInput, tagsExpect(args.expect as Rec));
  return r.ok ? { ok: true, diff: r.diff } : r;
}

const tagsExpect = (e: Rec): ProjectExpect => e as ProjectExpect;

/**
 * The condition of a conditional write on a row that was read: every column the stale rule reads (`STALE_COLUMNS`), with the value read. A column that was read as null or absent is
 * in the condition as null (`IS NULL`), so a row that gained a value after the read is not overwritten.
 */
export function guardOf(row: Rec, columns: readonly string[]): Rec {
  return Object.fromEntries(columns.map((c) => [c, row[c] ?? null]));
}
