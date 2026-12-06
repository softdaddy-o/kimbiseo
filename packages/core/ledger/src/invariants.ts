// The nine invariants of 09 5.1. The ledger checks them at the end of every write transaction; a violation rolls the write back.
import type { Tx } from '@kimbiseo/contracts';
import type { TaskView } from '@kimbiseo/contracts';

export interface Counts {
  /** Open waits (no `resolvedAt`). */
  waits: number;
  /** Open questions (`status='open'`). */
  asks: number;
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
  return out;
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
  const asks = await tx.find('asks', { where: { taskId, status: 'open' }, limit: 10 });
  let known = true;
  for (const id of task.blockedBy) if (!(await tx.get('tasks', id))) known = false;
  return violations(task, { waits: waits.length, asks: asks.length }, known);
}

/** Throws InvariantError (which rolls the transaction back) when the task breaks an invariant. */
export async function assertTask(tx: Tx, taskId: string): Promise<void> {
  const v = await checkTask(tx, taskId);
  if (v.length) throw new InvariantError(taskId, v);
}

export const EXTERNAL_FIELDS = ['title', 'body', 'priority'] as const;

/** I8: the fields a tracker owns may change only through V22 (and V1 at creation). */
export function externalFieldViolations(patch: Record<string, unknown>, rule: string): string[] {
  if (rule === 'V22') return [];
  return EXTERNAL_FIELDS.some((f) => f in patch) ? ['I8'] : [];
}
