import type { RunView, TaskView } from '@kimbiseo/contracts';

// The reconciliation decision table of the saga coordinator (09 4.14), as data. Rows are tried from the top and
// only the first match applies. Because V4 raises the task's rev, a task that runs normally has
// `task.rev = run.taskRev + 1`, so the "normal" row has to stay above the "S3" row.

export const LIVE_RUN: ReadonlyArray<RunView['status']> = ['reserved', 'launching', 'running'];
const DEAD_RUN: ReadonlyArray<RunView['status']> = ['lost', 'cancelled'];

export type ReconcileRow = 'S1-in-progress' | 'normal' | 'S3-cancel' | 'vanished' | 'S2-unapplied';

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
  | 'apply-result';

export interface ReconcileFacts {
  task: Pick<TaskView, 'state' | 'rev'>;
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
  ageBasis: 'run.reservedAt' | 'rev-raising transition at' | 'V4 at or run.endedAt' | 'run.endedAt';
  /** True for rows that are an inconsistency (they count toward `saga.inconsistency_age`). */
  inconsistent: boolean;
  matches(f: ReconcileFacts): boolean;
}

const live = (f: ReconcileFacts) => f.run !== null && LIVE_RUN.includes(f.run.status);

export const RECONCILE_TABLE: ReadonlyArray<RowDef> = [
  {
    row: 'S1-in-progress',
    action: 'repair-v4',
    ageBasis: 'run.reservedAt',
    inconsistent: true,
    matches: (f) => f.task.state === 'ready' && f.run !== null && f.task.rev === f.run.taskRev && live(f),
  },
  {
    row: 'normal',
    action: 'none',
    ageBasis: 'run.reservedAt',
    inconsistent: false,
    matches: (f) => f.task.state === 'running' && f.openAsks === 0 && f.run !== null && f.lastV4RunId === f.run.id && (f.run.status === 'launching' || f.run.status === 'running'),
  },
  {
    row: 'S3-cancel',
    action: 'cancel-run',
    ageBasis: 'rev-raising transition at',
    inconsistent: true,
    matches: (f) => live(f) && f.run !== null && (f.task.state === 'held' || f.task.state === 'done' || f.task.state === 'backlog' || f.task.rev > f.run.taskRev),
  },
  {
    row: 'vanished',
    action: 'mark-lost',
    ageBasis: 'V4 at or run.endedAt',
    inconsistent: true,
    matches: (f) => f.task.state === 'running' && f.openAsks === 0 && (f.run === null || DEAD_RUN.includes(f.run.status)),
  },
  {
    row: 'S2-unapplied',
    action: 'apply-result',
    ageBasis: 'run.endedAt',
    inconsistent: true,
    matches: (f) => f.run !== null && f.run.status === 'ended' && !f.applied,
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
  taskId: string;
  runId: string | null;
  ageMs: number;
}
