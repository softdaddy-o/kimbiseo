// The schedule of a project or a milestone: what is derived from planned instants, the status and the status events (docs/architecture/schedule.md, #2163 M28).
// Pure: no storage, no clock (the caller passes `nowMs`). Nothing returned here is stored (decision 3 of the design); lateness is never a column.

export type ScheduleOwnerKind = 'project' | 'milestone';
export type ScheduleState = 'unscheduled' | 'upcoming' | 'in_progress' | 'late' | 'complete' | 'dropped';
export type ReportState = 'none' | 'due-later' | 'due-now' | 'reported';
export type ScheduleFlag = 'order-conflict' | 'no-end' | 'outside-project';

/** The stored row of the `schedules` table (design 1.1). Every instant is a UTC ISO 8601 string or null. */
export interface ScheduleRow {
  plannedStartAt: string | null;
  plannedEndAt: string | null;
  reportAt: string | null;
  revision: number;
}

/** One `milestone.status_changed` event, oldest first. */
export interface StatusEvent {
  to: string;
  at: string;
}

export interface ScheduleOwnerInput {
  kind: ScheduleOwnerKind;
  /** Stored status: milestone `pending|active|done|dropped`; project `planned|active|parked|retired|done`. */
  status: string;
  schedule: ScheduleRow | null;
  /** Milestone only: its `milestone.status_changed` events, oldest first. A project passes none. */
  events?: readonly StatusEvent[];
  /** Project only: the views of its milestones (for the actual start and end of the project, rule P3). */
  children?: readonly ScheduleView[];
  /** Milestone only: the schedule row of its project, for the `outside-project` flag. */
  projectSchedule?: ScheduleRow | null;
  /** Milestone only: the rows of the milestones it depends on, for the `order-conflict` flag. */
  dependsOnSchedules?: readonly (ScheduleRow | null)[];
  /** `registeredAt` of the reports that belong to this owner (a project's reports, or those of the tasks of the milestone). Required: an omitted list must not read as "no report is missing". */
  reports: readonly string[];
  /**
   * Reports at or after this instant count as the report of `reportAt`: the previous `reportAt`, else the `updatedAt` of the row (design 1.2). Required, there is no
   * default: a missing or unreadable baseline counts no report (the state is `due-now`), never "every old report counts".
   */
  reportBaselineAt: string;
}

export interface ScheduleView {
  state: ScheduleState;
  plannedStartAt: string | null;
  plannedEndAt: string | null;
  reportAt: string | null;
  actualStartAt: string | null;
  actualEndAt: string | null;
  /** True or false for `complete` when both `actualEndAt` and `plannedEndAt` exist, else null. */
  onTime: boolean | null;
  /** Seconds past `plannedEndAt` when `state = late`, else null. */
  lateBy: number | null;
  reportState: ReportState;
  flags: ScheduleFlag[];
}

const ms = (t: string | null | undefined): number | null => {
  if (!t) return null;
  const v = Date.parse(t);
  return Number.isFinite(v) ? v : null;
};

/** The first `active` or `done` event ever recorded: a later `active -> pending -> active` does not move it. Null when there is none (created `active`: "start unknown"). */
function firstStart(events: readonly StatusEvent[]): string | null {
  for (const e of events) if (e.to === 'active' || e.to === 'done') return e.at;
  return null;
}

/** The latest `done` event, used only while the stored status is `done`; after a reopen the earlier completion stays in the events only. */
function lastDone(events: readonly StatusEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) if (events[i]!.to === 'done') return events[i]!.at;
  return null;
}

const earliest = (xs: (string | null)[]): string | null => xs.filter((x): x is string => ms(x) !== null).sort((a, b) => ms(a)! - ms(b)!)[0] ?? null;
const latest = (xs: (string | null)[]): string | null => xs.filter((x): x is string => ms(x) !== null).sort((a, b) => ms(b)! - ms(a)!)[0] ?? null;

/** The state of an owner row, first matching row of the table (design 1.2). */
export function scheduleOf(o: ScheduleOwnerInput, nowMs: number): ScheduleView {
  const s = o.schedule;
  const start = s?.plannedStartAt ?? null;
  const end = s?.plannedEndAt ?? null;
  const reportAt = s?.reportAt ?? null;
  const startMs = ms(start);
  const endMs = ms(end);

  let actualStartAt: string | null;
  let actualEndAt: string | null = null;
  if (o.kind === 'milestone') {
    actualStartAt = firstStart(o.events ?? []);
    if (o.status === 'done') actualEndAt = lastDone(o.events ?? []);
  } else {
    const kids = o.children ?? [];
    actualStartAt = earliest(kids.map((k) => k.actualStartAt));
    // P3: a project in status `done` ends when its last milestone ended; any other status has no actual end.
    if (o.status === 'done') actualEndAt = latest(kids.map((k) => k.actualEndAt));
  }

  const dropped = o.kind === 'milestone' ? o.status === 'dropped' : o.status === 'retired';
  let state: ScheduleState;
  if (dropped) state = 'dropped';
  else if (o.status === 'done') state = 'complete';
  else if (startMs === null && endMs === null) state = 'unscheduled';
  else if (endMs !== null && endMs < nowMs) state = 'late';
  else if (o.status === 'active' || (startMs !== null && startMs <= nowMs)) state = 'in_progress';
  else state = 'upcoming';

  const onTime = state === 'complete' && ms(actualEndAt) !== null && endMs !== null ? ms(actualEndAt)! <= endMs : null;
  const lateBy = state === 'late' && endMs !== null ? Math.floor((nowMs - endMs) / 1000) : null;

  let reportState: ReportState = 'none';
  const reportMs = ms(reportAt);
  if (reportMs !== null) {
    const base = ms(o.reportBaselineAt);
    const done = base !== null && o.reports.some((r) => { const t = ms(r); return t !== null && t >= base; });
    reportState = reportMs > nowMs ? 'due-later' : done ? 'reported' : 'due-now';
  }

  const flags: ScheduleFlag[] = [];
  if (startMs !== null && endMs === null) flags.push('no-end');
  if (o.kind === 'milestone' && s) {
    const p = o.projectSchedule;
    const ps = ms(p?.plannedStartAt ?? null);
    const pe = ms(p?.plannedEndAt ?? null);
    if ((startMs !== null && ps !== null && startMs < ps) || (endMs !== null && pe !== null && endMs > pe)) flags.push('outside-project');
    // SC5: a dependency that ends after this milestone starts. Only a warning: the plan may overlap on purpose.
    if (startMs !== null && (o.dependsOnSchedules ?? []).some((d) => { const de = ms(d?.plannedEndAt ?? null); return de !== null && de > startMs; })) flags.push('order-conflict');
  }

  return { state, plannedStartAt: start, plannedEndAt: end, reportAt, actualStartAt, actualEndAt, onTime, lateBy, reportState, flags };
}

export type ScheduleWriteFlaw = 'owner-kind-mismatch' | 'invalid-instant' | 'start-after-end' | 'outside-project:start' | 'outside-project:end' | 'owner-missing';

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?Z$/;

/**
 * A strict UTC instant (SC3): the form `YYYY-MM-DDTHH:MM[:SS[.fff]]Z` with every calendar field in range. `Date.parse` is not enough: it moves an impossible date such
 * as 2026-02-30 to March, so the fields are written back and compared. Hour 24 and second 60 are refused.
 */
export function isStrictInstant(v: string): boolean {
  const m = INSTANT.exec(v);
  if (!m) return false;
  const [y, mo, d, h, mi, sec] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? '0')];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d && t.getUTCHours() === h && t.getUTCMinutes() === mi && t.getUTCSeconds() === sec;
}

export const SCHEDULE_MIN_MS = Date.parse('2000-01-01T00:00:00Z');
export const SCHEDULE_MAX_MS = Date.parse('2100-01-01T00:00:00Z');

/**
 * SC1 to SC4 and the SC2 exception for the values a write would leave in the row (`next`). `kind` is the owner kind the write names; `ownerKind` is the kind
 * the stored owner of that id really has (`project` when the id is a project, `milestone` when it is a milestone, null when no such owner exists). SC2: the owner
 * must exist and be of the named kind. `projectSchedule` is the row of the project when `kind` is `milestone`. A write that clears every value is accepted for a
 * missing owner or an owner of another kind (it removes a stray row). Returns the first flaw, else null.
 */
export function scheduleFlaw(next: Pick<ScheduleRow, 'plannedStartAt' | 'plannedEndAt' | 'reportAt'>, ctx: { kind: ScheduleOwnerKind; ownerKind: ScheduleOwnerKind | null; projectSchedule?: ScheduleRow | null }): ScheduleWriteFlaw | null {
  const all = [next.plannedStartAt, next.plannedEndAt, next.reportAt];
  const clearsAll = all.every((v) => v === null);
  if (!clearsAll) {
    if (ctx.ownerKind === null) return 'owner-missing';
    if (ctx.ownerKind !== ctx.kind) return 'owner-kind-mismatch';
  }
  for (const v of all) {
    if (v === null) continue;
    const t = ms(v);
    if (t === null || !isStrictInstant(v) || t < SCHEDULE_MIN_MS || t > SCHEDULE_MAX_MS) return 'invalid-instant';
  }
  const s = ms(next.plannedStartAt);
  const e = ms(next.plannedEndAt);
  if (s !== null && e !== null && s > e) return 'start-after-end';
  if (ctx.kind === 'milestone' && ctx.projectSchedule) {
    const ps = ms(ctx.projectSchedule.plannedStartAt);
    const pe = ms(ctx.projectSchedule.plannedEndAt);
    if (s !== null && ps !== null && s < ps) return 'outside-project:start';
    if (e !== null && pe !== null && e > pe) return 'outside-project:end';
  }
  return null;
}
