// The nine invariants of 09 5.1. The ledger checks them at the end of every write transaction; a violation rolls the write back.
import type { Rec, Tx } from '@kimbiseo/contracts';
import type { TaskView } from '@kimbiseo/contracts';
import { blocksTask } from '@kimbiseo/contracts';

export interface Counts {
  /** Open waits (no `resolvedAt`). */
  waits: number;
  /** Open questions that block the task (`status='open'`; not a kind of `NON_BLOCKING_ASK_KINDS`: a `spec_gap` question belongs to an owner, a `notice` to nobody's state; 5.3b). */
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

// The reading of ownership is in `contracts` (the dispatcher attributes holders with the same one).
export { OWNED_UNIT_STATES, latestOfUnit, unitOwner } from '@kimbiseo/contracts';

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
  const asks = open.filter((a) => blocksTask(a.kind as string));
  let known = true;
  for (const id of task.blockedBy) if (!(await tx.get('tasks', id))) known = false;
  return violations(task, { waits: waits.length, asks: asks.length, gaps: open.filter((a) => a.kind === 'spec_gap').length }, known);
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

/**
 * I13: the `order` of a milestone is unique inside its project. Returns the violated ids. With `only`, just that milestone is compared with the others, so a
 * duplicate that is already stored does not block an unrelated write.
 * Storage facts this rests on (verified, #2089): one PGlite instance per data directory, held by an exclusive lock file (packages/plugins/storage/pglite/src/index.ts
 * acquireLock, create); `db.transaction` runs under PGlite's own transaction mutex (@electric-sql/pglite 0.6.1 `_runExclusiveTransaction`), so two ledger
 * transactions never interleave; the ledger is written only by the server process. The check is the in-transaction guarantee; the schema has no unique index
 * because an existing duplicate would fail the migration.
 */
export async function milestoneOrderDuplicates(tx: Tx, projectId: string, only?: string): Promise<string[]> {
  const rows = (await tx.find('milestones', { where: { projectId }, limit: 100000 })) as Array<Record<string, unknown>>;
  const byOrder = new Map<unknown, string[]>();
  for (const m of rows) byOrder.set(m.order, [...(byOrder.get(m.order) ?? []), m.id as string]);
  return [...byOrder.values()].filter((ids) => ids.length > 1 && (only === undefined || ids.includes(only))).flat().sort();
}

/** The I13 violation: `milestoneIds` are the milestones that share an order. */
export class MilestoneOrderError extends InvariantError {
  constructor(
    projectId: string,
    readonly milestoneIds: string[],
  ) {
    super(projectId, ['I13']);
  }
}

/** Throws InvariantError (rollback) when two milestones of the project share an order (I13). */
export async function assertMilestoneOrder(tx: Tx, projectId: string, only?: string): Promise<void> {
  const dup = await milestoneOrderDuplicates(tx, projectId, only);
  if (dup.length) throw new MilestoneOrderError(projectId, dup);
}

/** The dependency check of a milestone write, one definition for `putMilestone` and `insertMilestone`: every dependency is a milestone of the project, and none leads back to `id`. Returns the refusal reason or null. */
export async function dependsOnProblem(tx: Tx, projectId: string, id: string, deps: readonly string[]): Promise<'dependsOn-unknown' | 'dependsOn-cycle' | null> {
  for (const d of deps) {
    const m = await tx.get('milestones', d);
    if (!m || m.projectId !== projectId) return 'dependsOn-unknown';
  }
  if (deps.includes(id)) return 'dependsOn-cycle';
  const seen = new Set<string>();
  const stack = [...deps];
  while (stack.length) {
    const cur = stack.pop() as string;
    if (cur === id) return 'dependsOn-cycle';
    if (seen.has(cur)) continue;
    seen.add(cur);
    const m = await tx.get('milestones', cur);
    if (m) stack.push(...((m.dependsOn as string[]) ?? []));
  }
  return null;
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
  // V24 may write the priority and V36 the title and V37 the body (the owner or a coordinator; V37 only writes a task whose origin is local, `decide` refuses the rest); every other rule none of them
  const own = rule === 'V24' ? 'priority' : rule === 'V36' ? 'title' : rule === 'V37' ? 'body' : null;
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
