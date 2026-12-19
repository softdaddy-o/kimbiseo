import { ACTIVE_RUN_STATUSES } from '@kimbiseo/contracts';
import type { RunView, TaskView } from '@kimbiseo/contracts';

// The reconciliation decision table of the saga coordinator (09 4.14), as data. Rows are tried from the top and
// only the first match applies. Because V4 raises the task's rev, a task that runs normally has
// `task.rev = run.taskRev + 1`, so the "normal" row has to stay above the "S3" row.

/** The live statuses of a run: derived from the one list of the contract, so a status added there (`unknown`, a run on a linked machine) is live here too. */
export const LIVE_RUN: ReadonlyArray<RunView['status']> = ACTIVE_RUN_STATUSES;
const DEAD_RUN: ReadonlyArray<RunView['status']> = ['lost', 'cancelled'];

export type ReconcileRow = 'S1-in-progress' | 'normal' | 'S3-cancel' | 'vanished' | 'S2-unapplied' | 'S5-unfinished';

export type ReconcileAction =
  /** Nothing to do. */
  | 'none'
  /** Send V4 again with the same commandId when a receipt exists; otherwise the run's own receipt timeout rule decides. Never cancel. */
  | 'repair-v4'
  /** Cancel the run (`cancel:<runId>`) and release its reservation. */
  | 'cancel-run'
  /** Record the run as lost for the task (V10). */
  | 'mark-lost'
  /** Apply the run's result with the same commandId. */
  | 'apply-result'
  /** Send the tracker's `assign` again with the intent row's own commandId (S5). */
  | 'continue-assign';

export interface ReconcileFacts {
  /** The task the facts are about; null for the facts of an unfinished chat assignment (S5), which has no task yet. */
  task: Pick<TaskView, 'state' | 'rev'> | null;
  /** The intent row of a chat assignment (`tracker.assignments`); null for task facts. */
  assignment?: { state: 'assigning' | 'done' | 'cancelled' } | null;
  /** The run the facts are about; null when the task points at a run that has no row. */
  run: Pick<RunView, 'status' | 'taskRev' | 'id'> | null;
  /** The run id in the evidence of the task's last V4 (`run-start`), null when there is none. */
  lastV4RunId: string | null;
  openAsks: number;
  /** True when `apply:<runId>` already took effect (the ledger moved on from this run). */
  applied: boolean;
}

export interface RowDef {
  row: ReconcileRow;
  action: ReconcileAction;
  /** Where the age of the inconsistency comes from. The age is never kept in memory. */
  ageBasis: 'run.reservedAt' | 'rev-raising transition at' | 'V4 at or run.endedAt' | 'run.endedAt' | 'assignment.at';
  /** True for rows that are an inconsistency (they count toward `saga.inconsistency_age`). */
  inconsistent: boolean;
  matches(f: ReconcileFacts): boolean;
}

/**
 * The only statuses a failed start may cancel: a run this call may have launched on this machine. An `unknown` run (a linked machine that cannot
 * be reached) is never cancelled by a clean-up, because a process may exist there and nothing about it is known.
 */
/**
 * M2 (occupancy-v2.md 8b): a cancel is confirmed when the answer shows the run finished or shows no run. A run on a linked machine answers a cancel with `pendingCancel` while its process is
 * still there, and its workspace lease then stays held; the round that finds the run gone returns it (WL6).
 */
export const cancelConfirmed = (run: RunView | null | undefined): boolean => !run || run.pendingCancel !== true || !ACTIVE_RUN_STATUSES.includes(run.status);

export const cancellableAfterFailedStart = (status: RunView['status']): boolean => status === 'launching' || status === 'running';

const live = (f: ReconcileFacts) => f.run !== null && LIVE_RUN.includes(f.run.status);

export const RECONCILE_TABLE: ReadonlyArray<RowDef> = [
  {
    row: 'S1-in-progress',
    action: 'repair-v4',
    ageBasis: 'run.reservedAt',
    inconsistent: true,
    matches: (f) => f.task !== null && f.task.state === 'ready' && f.run !== null && f.task.rev === f.run.taskRev && live(f),
  },
  {
    row: 'normal',
    action: 'none',
    ageBasis: 'run.reservedAt',
    inconsistent: false,
    matches: (f) => f.task !== null && f.task.state === 'running' && f.openAsks === 0 && f.run !== null && f.lastV4RunId === f.run.id && LIVE_RUN.includes(f.run.status) && f.run.status !== 'reserved',
  },
  {
    row: 'S3-cancel',
    action: 'cancel-run',
    ageBasis: 'rev-raising transition at',
    inconsistent: true,
    matches: (f) => f.task !== null && live(f) && f.run !== null && (f.task.state === 'held' || f.task.state === 'done' || f.task.state === 'backlog' || f.task.rev > f.run.taskRev),
  },
  {
    row: 'vanished',
    action: 'mark-lost',
    ageBasis: 'V4 at or run.endedAt',
    inconsistent: true,
    matches: (f) => f.task !== null && f.task.state === 'running' && f.openAsks === 0 && (f.run === null || DEAD_RUN.includes(f.run.status)),
  },
  {
    row: 'S2-unapplied',
    action: 'apply-result',
    ageBasis: 'run.endedAt',
    inconsistent: true,
    matches: (f) => f.run !== null && f.run.status === 'ended' && !f.applied,
  },
  {
    // (no task, no run) an intent row of `tracker.assignments` is still `assigning`: the process stopped between S5 steps (core 4.14).
    row: 'S5-unfinished',
    action: 'continue-assign',
    ageBasis: 'assignment.at',
    inconsistent: true,
    matches: (f) => f.task === null && f.run === null && f.assignment?.state === 'assigning',
  },
];

export interface Decision {
  row: ReconcileRow | null;
  action: ReconcileAction;
  def: RowDef | null;
}

/** The first matching row, or no decision (`row: null`) when the facts match none. */
export function classify(f: ReconcileFacts): Decision {
  for (const def of RECONCILE_TABLE) if (def.matches(f)) return { row: def.row, action: def.action, def };
  return { row: null, action: 'none', def: null };
}

/** Actions are taken only when the inconsistency is at least `graceMs` old. */
export function due(d: Decision, ageMs: number, graceMs: number): boolean {
  return d.def !== null && d.def.inconsistent && ageMs >= graceMs;
}

export interface Inconsistency {
  row: ReconcileRow;
  /** Null for an unfinished chat assignment: no task exists yet. */
  taskId: string | null;
  /** The intent row's id (its commandId) for an unfinished chat assignment. */
  assignmentId?: string | null;
  runId: string | null;
  ageMs: number;
}
