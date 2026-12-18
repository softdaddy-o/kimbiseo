import type { LeaseView, RunView, TaskView, WaitView } from '@kimbiseo/contracts';

/**
 * `occupancyOf` (docs/architecture/occupancy-v2.md, stage 0): a read-only join of the ledger tasks and waits, the sessions runs and the resources leases.
 * Pure: no I/O, no clock (the time `at` is an argument), no write. Every field of a row is derived from the stored rows at build time; nothing here is stored,
 * so there is no second copy of any state (occupancy-v2.md 1.1).
 */

export interface OccupancyInput {
  tasks: ReadonlyArray<Pick<TaskView, 'id' | 'state'>>;
  runs: ReadonlyArray<RunView>;
  leases: ReadonlyArray<LeaseView>;
  waits: ReadonlyArray<Pick<WaitView, 'id' | 'taskId' | 'resolvedAt'>>;
  /** The time the view is built for (ISO). */
  at: string;
}

/**
 * `live`: the run (or an external claim inside its lease) shows life. `unknown`: no evidence either way (a run whose machine does not answer, an external claim past its lease): never `dead`.
 * `dead`: a terminal run. `none`: no run in the row.
 */
export type Liveness = 'live' | 'unknown' | 'dead' | 'none';
/** `running`: a live run. `holding`: leases granted and no live run. `queued`: only requested leases. `waiting`: only an open ledger wait. `idle`: none of these. */
export type OccupancyPhase = 'running' | 'holding' | 'queued' | 'waiting' | 'idle';

export interface OccupancyRow {
  /** `run:<id>` for a row with a run id, else `task:<id>`. */
  key: string;
  taskId: string | null;
  runId: string | null;
  /** The request keys of the leases of the row (an alias for reading, never stored: occupancy-v2.md 1.1a `boundTo`). */
  requestKeys: string[];
  leaseIds: string[];
  waitIds: string[];
  phase: OccupancyPhase;
  liveness: Liveness;
  /** A granted lease whose run is not live, or a live run of a task that is not `running`. */
  orphaned: boolean;
  /** An external run past its `due`, or a granted lease past its `etaMin`. */
  overdue: boolean;
  /**
   * An external claim ended as `lost` (its lease ran out) and nothing took the task since: the task is `ready` with no owner and the dispatcher does not start it
   * (its executor is external), so nobody will. Derived from the run and the task, never stored (#2089 U4).
   */
  lostClaim: boolean;
}

/**
 * The end of a lease's time: its `expiresAt`, else `grantedAt` + `etaMin` (a session grant has no `expiresAt`, only the estimate), else null (no time limit of its own).
 * The one definition of "overdue" for a lease: `occupancyOf`, `kim machines`, the report and the web all read it here (#2089 U1). Derived, never stored.
 */
export function leaseDueAt(l: Pick<LeaseView, 'expiresAt' | 'grantedAt' | 'etaMin'>): string | null {
  if (l.expiresAt) return l.expiresAt;
  if (l.etaMin !== null && l.etaMin !== undefined && l.grantedAt && Number.isFinite(Date.parse(l.grantedAt))) return new Date(Date.parse(l.grantedAt) + l.etaMin * 60_000).toISOString();
  return null;
}

const LIVE_RUN: ReadonlyArray<RunView['status']> = ['reserved', 'launching', 'running'];
const TERMINAL_RUN: ReadonlyArray<RunView['status']> = ['ended', 'lost', 'cancelled'];

function livenessOf(run: RunView | undefined, atMs: number): Liveness {
  if (!run) return 'none';
  if (TERMINAL_RUN.includes(run.status)) return 'dead';
  if (run.status === 'unknown') return 'unknown';
  if (run.kind === 'external') {
    // A claim lives by its lease: the last heartbeat plus the ttl. Past it the claim is unknown, never dead (occupancy-v2.md 5.7).
    if (run.leaseTtlSec !== null && run.heartbeatAt) return Date.parse(run.heartbeatAt) + run.leaseTtlSec * 1000 > atMs ? 'live' : 'unknown';
    return 'live';
  }
  if (run.linkState === 'unreachable') return 'unknown';
  return LIVE_RUN.includes(run.status) ? 'live' : 'unknown';
}

/** The rows of the occupancy view, one per run (with its task, leases and waits) and one per task or run id that only a lease or wait names. Sorted by key. */
export function occupancyOf(input: OccupancyInput): OccupancyRow[] {
  const atMs = Date.parse(input.at);
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const runById = new Map(input.runs.map((r) => [r.id, r]));
  const rows = new Map<string, { taskId: string | null; runId: string | null; leases: LeaseView[]; waits: string[] }>();
  const rowFor = (runId: string | null, taskId: string | null) => {
    const key = runId ? `run:${runId}` : `task:${taskId ?? 'none'}`;
    let r = rows.get(key);
    if (!r) rows.set(key, (r = { taskId, runId, leases: [], waits: [] }));
    if (r.taskId === null && taskId !== null) r.taskId = taskId;
    return r;
  };
  for (const run of input.runs) rowFor(run.id, run.taskId);
  /** The run a lease belongs to: its own `runId`; else the run its `ws:<runId>` request key names; else the one live run of its task. Read-only aliases (occupancy-v2.md 1.2). */
  const joinRunOf = (lease: LeaseView): string | null => {
    if (lease.runId) return lease.runId;
    if (lease.requestKey?.startsWith('ws:') && runById.has(lease.requestKey.slice(3))) return lease.requestKey.slice(3);
    const live = lease.taskId ? input.runs.filter((r) => r.taskId === lease.taskId && LIVE_RUN.includes(r.status)) : [];
    return live.length === 1 ? live[0]!.id : null;
  };
  for (const lease of input.leases) {
    if (lease.state !== 'granted' && lease.state !== 'requested') continue;
    const runId = joinRunOf(lease);
    rowFor(runId, lease.taskId ?? (runId ? runById.get(runId)?.taskId ?? null : null)).leases.push(lease);
  }
  for (const w of input.waits) {
    if (w.resolvedAt !== null) continue;
    // A wait belongs to its task: the row of a live run of that task if there is one, else the row of the task.
    const live = input.runs.find((r) => r.taskId === w.taskId && LIVE_RUN.includes(r.status));
    rowFor(live ? live.id : null, w.taskId).waits.push(w.id);
  }
  const out: OccupancyRow[] = [];
  for (const [key, r] of rows) {
    const run = r.runId ? runById.get(r.runId) : undefined;
    const liveness = livenessOf(run, atMs);
    const granted = r.leases.filter((l) => l.state === 'granted');
    const task = r.taskId ? taskById.get(r.taskId) : undefined;
    const phase: OccupancyPhase = liveness === 'live' || liveness === 'unknown' ? 'running' : granted.length > 0 ? 'holding' : r.leases.length > 0 ? 'queued' : r.waits.length > 0 ? 'waiting' : 'idle';
    const heldByDeadRun = granted.some((l) => l.holderKind === 'run') && liveness !== 'live' && liveness !== 'unknown';
    const liveRunOfIdleTask = liveness === 'live' && run?.kind !== 'external' && task !== undefined && task.state !== 'running';
    const overdueLease = granted.some((l) => {
      const due = leaseDueAt(l);
      return due !== null && Date.parse(due) < atMs;
    });
    const overdueRun = run?.kind === 'external' && run.due !== null && Date.parse(run.due) < atMs && !TERMINAL_RUN.includes(run.status);
    // The newest run of the task decides: a later run (any kind, live or ended) means somebody took the task after the claim was lost.
    const newestOfTask = r.taskId === null ? undefined : input.runs.filter((x) => x.taskId === r.taskId).sort((a, b) => Date.parse(b.reservedAt) - Date.parse(a.reservedAt) || (a.id < b.id ? 1 : -1))[0];
    const lostClaim = run?.kind === 'external' && run.status === 'lost' && task !== undefined && task.state === 'ready' && newestOfTask?.id === run.id;
    out.push({
      key,
      taskId: r.taskId,
      runId: r.runId,
      requestKeys: [...new Set(r.leases.map((l) => l.requestKey))].filter((k) => typeof k === 'string').sort(),
      leaseIds: r.leases.map((l) => l.id).sort(),
      waitIds: [...r.waits].sort(),
      phase,
      liveness,
      orphaned: heldByDeadRun || liveRunOfIdleTask,
      overdue: overdueLease || overdueRun,
      lostClaim,
    });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}
