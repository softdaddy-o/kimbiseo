// The nine invariants of 09 5.1. The ledger checks them at the end of every write transaction; a violation rolls the write back.
import type { Rec, Tx } from '@kimbiseo/contracts';
import type { TaskView } from '@kimbiseo/contracts';

export interface Counts {
  /** Open waits (no `resolvedAt`). */
  waits: number;
  /** Open questions (`status='open'`, not `spec_gap`: a `spec_gap` question belongs to an owner, not to a task state; 5.3b). */
  asks: number;
  /** Open `spec_gap` questions of the task (I10). */
  gaps?: number;
}

/**
 * I1..I7 as one pure function over a task and its counts. `blockedByKnown` is false when some `blockedBy` id has no task (I9).
 * I8 is about who may change which fields; it is enforced where the change is built (decide.ts) and in `externalFieldViolations`.
 */
export function violations(task: Pick<TaskView, 'id' | 'state' | 'runId' | 'blockedBy'>, c: Counts, blockedByKnown = true): string[] {
  const out: string[] = [];
  const { state } = task;
  if (c.waits > 1) out.push('I1');
  if (c.asks > 1) out.push('I2');
  if (c.waits > 0 && c.asks > 0) out.push('I3');
  if ((state === 'waiting' && c.waits !== 1) || (c.waits >= 1 && state !== 'waiting' && state !== 'held')) out.push('I4');
  if (c.asks >= 1 && state !== 'running' && state !== 'held') out.push('I5');
  if ((state === 'running' && c.asks === 0) !== (task.runId !== null)) out.push('I6');
  if ((state === 'done' || state === 'backlog' || state === 'ready') && (c.waits > 0 || c.asks > 0)) out.push('I7');
  if (!blockedByKnown || task.blockedBy.includes(task.id)) out.push('I9');
  // I10: 0 or 1 open `spec_gap` question, and none when the task is done.
  const gaps = c.gaps ?? 0;
  if (gaps > 1 || (gaps > 0 && state === 'done')) out.push('I10');
  return out;
}

// ---------------------------------------------------------------------------------------------
// I13 (vcs-conflicts.md 5): a unit (a change, a branch, a working copy) is owned by at most one task. "Task T owns unit U" is "the latest registration of U belongs to T
// and its state is `opened`, `shelved` or `submit_ready`". A registration by another task over an owned unit would silently take it, so it is refused.

export const OWNED_UNIT_STATES: readonly string[] = ['opened', 'shelved', 'submit_ready'];

/** The latest registration of a unit among `change` artifacts, by the registration counter `meta.rev` (the clock can step back). */
export function latestOfUnit(rows: readonly Rec[], unitKey: string): Rec | undefined {
  let best: Rec | undefined;
  for (const r of rows) {
    const m = r.meta as Rec | undefined;
    if (!m || m.unitKey !== unitKey) continue;
    if (best === undefined || Number(m.rev ?? 0) >= Number((best.meta as Rec).rev ?? 0)) best = r;
  }
  return best;
}

/** The task that owns the unit now, or null. */
export function unitOwner(rows: readonly Rec[], unitKey: string): string | null {
  const last = latestOfUnit(rows, unitKey);
  if (!last || !OWNED_UNIT_STATES.includes(String((last.meta as Rec).state))) return null;
  return (last.taskId as string | null) ?? null;
}

export class InvariantError extends Error {
  override name = 'InvariantError';
  constructor(
    readonly taskId: string,
    readonly ids: string[],
  ) {
    super(`task ${taskId} violates ${ids.join(',')}`);
  }
}

/** Reads the task and its open waits and questions and returns the violated invariants. */
export async function checkTask(tx: Tx, taskId: string): Promise<string[]> {
  const row = await tx.get('tasks', taskId);
  if (!row) return [];
  const task = row as unknown as TaskView;
  const waits = await tx.find('waits', { where: { taskId, resolvedAt: { isNull: true } }, limit: 10 });
  const open = await tx.find('asks', { where: { taskId, status: 'open' }, limit: 20 });
  const asks = open.filter((a) => a.kind !== 'spec_gap');
  let known = true;
  for (const id of task.blockedBy) if (!(await tx.get('tasks', id))) known = false;
  return violations(task, { waits: waits.length, asks: asks.length, gaps: open.length - asks.length }, known);
}

/** I11: a milestone has 0 or 1 open questions, and none when it is `done` or `dropped`. Returns the violated ids. */
export async function checkMilestone(tx: Tx, milestoneId: string): Promise<string[]> {
  const row = await tx.get('milestones', milestoneId);
  if (!row) return [];
  const open = await tx.find('asks', { where: { ownerId: milestoneId, status: 'open' }, limit: 20 });
  const n = open.filter((a) => a.ownerKind === 'milestone').length;
  const closed = row.status === 'done' || row.status === 'dropped';
  return n > 1 || (n > 0 && closed) ? ['I11'] : [];
}

/** Throws InvariantError (which rolls the transaction back) when the milestone breaks I11. */
export async function assertMilestone(tx: Tx, milestoneId: string): Promise<void> {
  const v = await checkMilestone(tx, milestoneId);
  if (v.length) throw new InvariantError(milestoneId, v);
}

/** Throws InvariantError (which rolls the transaction back) when the task breaks an invariant. */
export async function assertTask(tx: Tx, taskId: string): Promise<void> {
  const v = await checkTask(tx, taskId);
  if (v.length) throw new InvariantError(taskId, v);
}

export const EXTERNAL_FIELDS = ['title', 'body', 'priority'] as const;

/** I8: the fields a tracker owns may change only through V22 (and V1 at creation). V24 (the owner sets the priority) may change `priority` only, V36 (the owner renames) `title` only. */
export function externalFieldViolations(patch: Record<string, unknown>, rule: string): string[] {
  if (rule === 'V22') return [];
  // V24 may write the priority and V36 the title (the owner or a coordinator); every other rule none of them
  const own = rule === 'V24' ? 'priority' : rule === 'V36' ? 'title' : null;
  const guarded = EXTERNAL_FIELDS.filter((f) => f !== own);
  return guarded.some((f) => f in patch) ? ['I8'] : [];
}

/**
 * I12: an artifact belongs to exactly one owner, a task (`taskId`) or a project (`projectId`), and only a `report` may belong to a project.
 * Pure over the stored row; returns the violated ids.
 */
export function artifactViolations(row: { taskId?: unknown; projectId?: unknown; kind?: unknown }): string[] {
  const task = row.taskId !== null && row.taskId !== undefined;
  const project = row.projectId !== null && row.projectId !== undefined;
  if (task === project) return ['I12'];
  if (project && row.kind !== 'report') return ['I12'];
  return [];
}

/** Throws InvariantError (which rolls the transaction back) when the stored artifact breaks I12. */
export async function assertArtifact(tx: Tx, artifactId: string): Promise<void> {
  const row = await tx.get('artifacts', artifactId);
  if (!row) return;
  const v = artifactViolations(row);
  if (v.length) throw new InvariantError(artifactId, v);
}
