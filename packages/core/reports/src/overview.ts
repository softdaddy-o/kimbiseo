import { effectiveExecutor, formatTaskId, workerOf } from '@kimbiseo/contracts';
import type { RunView, TaskView, WaitView } from '@kimbiseo/contracts';

/**
 * The five questions of `kim report progress` (docs/architecture/reports.md, section 6), answered in this order: what runs now, what runs next, what waits on the owner,
 * what is stuck, what is held and by whom. Everything here is derived from rows that other modules own; nothing is stored. The text is English; the web page translates it
 * from its own string table.
 */

export interface List<T> {
  total: number;
  rows: T[];
}
const list = <T>(all: T[], limit: number): List<T> => ({ total: all.length, rows: all.slice(0, limit) });
const ms = (s: string): number => Date.parse(s);
const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
};

// ---- the rows read from other modules -----------------------------------------------------------------------------------------

export interface QueueView {
  rows: Array<{ taskId: string; title: string; project: string | null; priority: number; executor: 'kim' | 'external'; notBefore: string | null; status: 'next' | 'skipped' | 'external' | 'not-due'; reason: string | null; detail: string | null; since: string | null }>;
  total: number;
}
export interface HoldView {
  total: number;
  rows: Array<{ taskId: string; title: string; project: string | null; priority: number; heldBy: 'import' | 'owner' | 'coordinator' | 'session' | 'system'; by: string; reason: string; decider?: string; heldAt: string | null; untouched: boolean }>;
}
export interface PendingView {
  available: boolean;
  error: string | null;
  rows: Array<{ workspace: string; change: string; description: string; files: number; ready: boolean; notReady: string[]; link: string | null }>;
}
export interface OverviewData {
  /** Task states by id, for the state of the task of a question. */
  taskStates?: Map<string, string>;
  /** The report time; every time comparison uses it, never the clock of the reader. */
  at?: string;
  /** Live runs of every kind and worker (`sessions.active`). */
  runs?: RunView[];
  queue?: QueueView;
  holds?: HoldView;
  pending?: PendingView;
  /** Refs of the change lists that were ever registered in the ledger, with their task. */
  registered?: Map<string, string | null>;
  /** The newest result line of the tasks that wait for a result review, by task id. */
  resultLines?: Map<string, string>;
  /** The projects' own settings, for the effective executor of a wake. */
  projectSettings?: Map<string, { settings: { executor?: 'kim' | 'external' } }>;
}

// ---- the document -------------------------------------------------------------------------------------------------------------

export interface NowRow {
  runId: string;
  taskId: string | null;
  title: string;
  kind: 'work' | 'judgment' | 'external';
  worker: { kind: 'kimbiseo' | 'session' | 'person' | 'owner'; id: string };
  machine: string | null;
  since: string | null;
  /** A person or owner run past its due time. */
  overdue: boolean;
}
export interface NowSection {
  runs: List<NowRow>;
  /** Said when `runs` is empty: `no-live-run` means KimBiseo has no run and work that a session does without claiming a task is not recorded. */
  empty: 'no-live-run' | null;
}
export interface QueueRow {
  taskId: string;
  title: string;
  priority: number;
  project: string | null;
  executor: 'kim' | 'external';
  status: 'next' | 'skipped' | 'external' | 'not-due';
  /** The reason code of the round that passed the task over (only with `skipped`). */
  reason: string | null;
  detail: string | null;
  since: string | null;
  notBefore: string | null;
}
export interface WakeRow {
  taskId: string;
  title: string;
  state: string;
  wakeAt: string;
  everySec: number | null;
  note: string | null;
  /** What the wake does (V27): `resume` a held task, `promote` a backlog task, `reopen` a done task, `note` for an active one. */
  effect: 'resume' | 'promote' | 'reopen' | 'note';
  /** True when no KimBiseo run starts from it because the task is for an external worker. */
  external: boolean;
}
export interface WaitRow {
  taskId: string;
  title: string;
  kind: string;
  label: string;
  until: string;
  /** What happens at `until`: `judgment` (a judgment run decides), `recheck_extend`, `escalate_user` (the owner is asked at `escalateAfter`), `fail`. */
  onExpire: string;
  escalateAfter: string;
}
export interface NextSection {
  queue?: List<QueueRow>;
  wakes?: List<WakeRow>;
  waits?: List<WaitRow>;
}
export interface ChangeRow {
  change: string;
  description: string;
  /** Opened files; null for a change list the ledger knows but this workspace could not list. */
  files: number | null;
  link: string | null;
  /** In the ledger as a change of a task. False: made outside KimBiseo. */
  registered: boolean;
  taskId: string | null;
  workspace: string;
}
export interface ReviewRow {
  askId: string;
  taskId: string | null;
  title: string;
  /** The state the task is in now; null for a question that has no task. */
  state: string | null;
  /** The first line of the result the run gave; null when it could not be read. */
  summary: string | null;
  since: string;
  options: string[];
}
export interface DecisionRow {
  askId: string;
  /** The state the task is in now; null for a question that has no task. */
  state: string | null;
  taskId: string | null;
  title: string;
  kind: string;
  question: string;
  options: string[];
  since: string;
}
export interface OwnerSection {
  /** Change lists the ledger holds as ready to hand in. */
  submit?: List<ChangeRow>;
  /** All pending change lists of the owner's workspace that pass the P4 check (the owner decides which to hand in); `registered` says whether the ledger knows the change list. Absent: no workspace could list them (a warning says why). */
  outside?: List<ChangeRow>;
  /** Pending change lists that cannot be submitted yet, each with what is missing. */
  notReady?: List<ChangeRow & { notReady: string[] }>;
  /** Questions of kind `result_review`: a task whose result waits for the owner. The report names the state, not an action. */
  review?: List<ReviewRow>;
  /** Other questions that wait on the owner (direction, decision, specification gap). */
  decide?: List<DecisionRow>;
  /** Things only the owner can do. */
  act?: List<DecisionRow>;
}
export interface BlockedRow {
  taskId: string | null;
  title: string;
  /** `judgment-wait`, `passed-over`, `machine`, `held-by-system`. */
  kind: string;
  /** Why, in words from the record that says it. */
  reason: string;
  since: string | null;
  /** What happens next: `judgment-at` (a judgment run decides at `at`), `each-round` (tried every round), `owner-resume` (waits for the owner or a coordinator). */
  next: { code: 'judgment-at' | 'each-round' | 'owner-resume'; at: string | null };
}
export interface HeldGroup {
  heldBy: 'import' | 'owner' | 'coordinator' | 'session' | 'system';
  count: number;
}
export interface HeldRow {
  taskId: string;
  title: string;
  priority: number;
  heldBy: string;
  by: string;
  reason: string;
  heldAt: string | null;
}
export interface HeldSection {
  total: number;
  groups: HeldGroup[];
  /** The held tasks that somebody held on purpose (everything but the import's bulk hold). */
  rows: List<HeldRow>;
}
export interface Overview {
  now?: NowSection;
  next: NextSection;
  owner: OwnerSection;
  blocked?: List<BlockedRow>;
  held?: HeldSection;
}

// ---- builders -----------------------------------------------------------------------------------------------------------------

function buildNow(data: OverviewData, tasks: TaskView[] | undefined, limit: number): NowSection | undefined {
  if (!data.runs) return undefined;
  const titles = new Map((tasks ?? []).map((t) => [t.id, t.title]));
  const rows = [...data.runs]
    .sort((a, b) => (a.startedAt ?? a.reservedAt).localeCompare(b.startedAt ?? b.reservedAt) || a.id.localeCompare(b.id))
    .map((r): NowRow => {
      const worker: NowRow['worker'] = workerOf(r);
      return { runId: r.id, taskId: r.taskId, title: r.taskId ? (titles.get(r.taskId) ?? formatTaskId(r.taskId)) : '(no task)', kind: r.kind, worker, machine: r.machine, since: r.startedAt ?? r.reservedAt, overdue: r.due !== null && r.kind === 'external' && ms(r.due) < ms(data.at ?? new Date().toISOString()) };
    });
  return { runs: list(rows, limit), empty: rows.length === 0 ? 'no-live-run' : null };
}

/** What a wake does when it fires, from the transition table (V27). */
function wakeEffect(t: TaskView): WakeRow['effect'] {
  return t.state === 'held' ? 'resume' : t.state === 'backlog' ? 'promote' : t.state === 'done' ? 'reopen' : 'note';
}

function buildNext(data: OverviewData, tasks: TaskView[] | undefined, waits: WaitView[] | undefined, limit: number): NextSection {
  const out: NextSection = {};
  if (data.queue) {
    out.queue = list(
      data.queue.rows.map((r): QueueRow => ({ taskId: r.taskId, title: r.title, priority: r.priority, project: r.project, executor: r.executor, status: r.status, reason: r.reason, detail: r.detail, since: r.since, notBefore: r.notBefore })),
      limit,
    );
    out.queue.total = data.queue.total;
  }
  if (tasks) {
    const wakes = tasks
      .filter((t) => t.wakeAt != null)
      .sort((a, b) => (a.wakeAt as string).localeCompare(b.wakeAt as string) || a.id.localeCompare(b.id))
      .map((t): WakeRow => {
        const executor = effectiveExecutor(t, t.project ? (data.projectSettings?.get(t.project) ?? null) : null);
        return { taskId: t.id, title: t.title, state: t.state, wakeAt: t.wakeAt as string, everySec: t.wakeEverySec, note: t.wakeNote, effect: wakeEffect(t), external: executor === 'external' };
      });
    out.wakes = list(wakes, limit);
  }
  if (waits && tasks) {
    const titles = new Map(tasks.map((t) => [t.id, t.title]));
    const rows = waits
      .filter((w) => w.resolvedAt === null)
      .sort((a, b) => a.until.localeCompare(b.until) || a.id.localeCompare(b.id))
      .map((w): WaitRow => ({ taskId: w.taskId, title: titles.get(w.taskId) ?? formatTaskId(w.taskId), kind: w.kind, label: oneLine(w.label, 160), until: w.until, onExpire: w.onExpire, escalateAfter: w.escalateAfter }));
    out.waits = list(rows, limit);
  }
  return out;
}

/** The owner lists as `buildOwner` of the report ordered them (priority of the task, a milestone question by its best task, then oldest first). */
export interface AskLists {
  decide?: List<AskLine>;
  act?: List<AskLine>;
  review?: List<AskLine>;
}
export interface AskLine {
  askId: string;
  taskId: string | null;
  title: string;
  kind: string;
  question: string;
  options: string[];
  createdAt: string;
}

function buildOwnerSection(data: OverviewData & { submits?: Array<{ ref: string; taskId: string; description: string }> }, asks: AskLists, limit: number): OwnerSection {
  const out: OwnerSection = {};
  const stateOf = (id: string | null): string | null => (id !== null ? (data.taskStates?.get(id) ?? null) : null);
  const decisionOf = (a: AskLine): DecisionRow => ({ askId: a.askId, state: stateOf(a.taskId), taskId: a.taskId, title: a.title, kind: a.kind, question: oneLine(a.question, 200), options: a.options, since: a.createdAt });
  const listed = data.pending && data.pending.available ? data.pending.rows : [];
  const byChange = new Map(listed.map((p) => [p.change, p]));
  if (data.submits) {
    // To submit: what the ledger holds as ready to hand in (a deliverable that was shelved, built, tested and reviewed by someone else), with the files and the link of the workspace that lists it.
    out.submit = list(
      (data.submits ?? []).map((s): ChangeRow => {
        const p = byChange.get(s.ref);
        return { change: s.ref, description: s.description, files: p ? p.files : null, link: p ? p.link : null, registered: true, taskId: s.taskId, workspace: p ? p.workspace : '' };
      }),
      limit,
    );
  }
  if (data.pending?.available && data.registered) {
    // Made outside KimBiseo: pending, passes the P4 check (opened files, no shelved copy, nothing to resolve) and no `change` artifact exists. The check cannot tell a deliverable from a work in progress.
    const known = data.registered ?? new Map<string, string | null>();
    // All of them, never cut: the owner decides which ones to hand in.
    const inSubmit = new Set((data.submits ?? []).map((x) => x.ref));
    const mine = listed.filter((p) => p.ready && !inSubmit.has(p.change)).map((p): ChangeRow => ({ change: p.change, description: p.description, files: p.files, link: p.link, registered: known.has(p.change), taskId: known.get(p.change) ?? null, workspace: p.workspace }));
    out.outside = list(mine, Math.max(limit, mine.length));
    // A change list the ledger already holds as ready to hand in was shelved on purpose (a rule of that state): it is listed once, under `submit`.
    const submitted = new Set((data.submits ?? []).map((x) => x.ref));
    out.notReady = list(listed.filter((p) => !p.ready && !submitted.has(p.change)).map((p): ChangeRow & { notReady: string[] } => ({ change: p.change, description: p.description, files: p.files, link: p.link, registered: known.has(p.change), taskId: known.get(p.change) ?? null, workspace: p.workspace, notReady: p.notReady })), limit);
  }
  if (asks.review) {
    out.review = { total: asks.review.total, rows: asks.review.rows.map((a): ReviewRow => ({ askId: a.askId, state: stateOf(a.taskId), taskId: a.taskId, title: a.title, summary: a.taskId ? (data.resultLines?.get(a.taskId) ?? null) : null, since: a.createdAt, options: a.options })) };
  }
  if (asks.decide) out.decide = { total: asks.decide.total, rows: asks.decide.rows.map(decisionOf) };
  if (asks.act) out.act = { total: asks.act.total, rows: asks.act.rows.map(decisionOf) };
  return out;
}

/** What each pass-over code of the dispatcher means for the owner; an unknown code is shown as it is. */
export const PASS_OVER: Record<string, string> = {
  'workspace-unmapped': 'The project has no workspace on this machine (machines file).',
  'machine-full': 'The machine is at its limit of live runs.',
  'no-profile': 'No worker profile exists for the tier of the task.',
  'no-provider-with-required-capabilities': 'No provider offers what the profile needs.',
  'provider-at-limit': 'Every fitting provider is at its limit of live runs (machines file).',
  'task-has-live-run': 'The task already has a live run.',
  'start-failed': 'The run did not start.',
  'task-changed': 'The task changed while the run was starting.',
};

type Leases = { machines?: Array<{ queued: Array<{ id: string; resourceId: string; taskId: string | null; requestedAt: string; blockedReason: string | null }> }> };
function buildBlocked(data: OverviewData & Leases, tasks: TaskView[] | undefined, waits: WaitView[] | undefined, limit: number): List<BlockedRow> | undefined {
  // A part that was not read must not look like 'nothing is stuck'.
  if (!tasks || !waits || !data.queue || !data.holds) return undefined;
  const titles = new Map(tasks.map((t) => [t.id, t.title]));
  const rows: BlockedRow[] = [];
  for (const w of waits) {
    if (w.resolvedAt !== null || w.kind !== 'judgment') continue;
    rows.push({ taskId: w.taskId, title: titles.get(w.taskId) ?? formatTaskId(w.taskId), kind: 'judgment-wait', reason: oneLine(w.label, 200), since: w.createdAt, next: { code: 'judgment-at', at: w.until } });
  }
  for (const q of data.queue?.rows ?? []) {
    if (q.status !== 'skipped') continue;
    rows.push({ taskId: q.taskId, title: q.title, kind: 'passed-over', reason: PASS_OVER[q.reason ?? ''] ?? q.detail ?? q.reason ?? 'The round passed the task over.', since: q.since, next: { code: 'each-round', at: null } });
  }
  for (const h of data.holds?.rows ?? []) {
    if (h.heldBy !== 'system') continue;
    rows.push({ taskId: h.taskId, title: h.title, kind: 'held-by-system', reason: h.reason !== '' ? h.reason : 'Held by the system.', since: h.heldAt, next: { code: 'owner-resume', at: null } });
  }
  const taskTitle = (id: string | null): string => (id ? (titles.get(id) ?? formatTaskId(id)) : '(no task)');
  for (const g of data.machines ?? []) {
    for (const l of g.queued) {
      if (l.blockedReason === null || l.blockedReason === '') continue;
      rows.push({ taskId: l.taskId, title: taskTitle(l.taskId), kind: 'machine', reason: `${l.resourceId}: ${oneLine(l.blockedReason, 160)}`, since: l.requestedAt, next: { code: 'each-round', at: null } });
    }
  }
  rows.sort((a, b) => (a.since ?? '').localeCompare(b.since ?? '') || (a.taskId ?? '').localeCompare(b.taskId ?? ''));
  return list(rows, limit);
}

function buildHeld(data: OverviewData, limit: number): HeldSection | undefined {
  if (!data.holds) return undefined;
  const order: HeldGroup['heldBy'][] = ['import', 'owner', 'coordinator', 'session', 'system'];
  const groups = order.map((heldBy): HeldGroup => ({ heldBy, count: data.holds!.rows.filter((r) => r.heldBy === heldBy).length })).filter((g) => g.count > 0);
  const rows = data.holds.rows
    .filter((r) => r.heldBy !== 'import')
    .sort((a, b) => (b.heldAt ?? '').localeCompare(a.heldAt ?? '') || a.taskId.localeCompare(b.taskId))
    .map((r): HeldRow => ({ taskId: r.taskId, title: r.title, priority: r.priority, heldBy: r.heldBy, by: r.by, reason: r.reason, heldAt: r.heldAt }));
  return { total: data.holds.total, groups, rows: list(rows, limit) };
}

export function buildOverview(data: OverviewData & Leases & { submits?: Array<{ ref: string; taskId: string; description: string }> }, base: { tasks?: TaskView[]; waits?: WaitView[]; asks: AskLists }, limit: number): Overview {
  data = { ...data, taskStates: new Map((base.tasks ?? []).map((t) => [t.id, t.state])) };
  const now = buildNow(data, base.tasks, limit);
  const priority = new Map((base.tasks ?? []).map((t) => [t.id, t.priority]));
  const sorted = data.submits ? { ...data, submits: [...data.submits].sort((x, y) => (priority.get(y.taskId) ?? 0) - (priority.get(x.taskId) ?? 0) || x.ref.localeCompare(y.ref)) } : data;
  const blocked = buildBlocked(data, base.tasks, base.waits, limit);
  const held = buildHeld(data, limit);
  return { ...(now ? { now } : {}), next: buildNext(data, base.tasks, base.waits, limit), owner: buildOwnerSection(sorted, base.asks, limit), ...(blocked ? { blocked } : {}), ...(held ? { held } : {}) };
}

// ---- text ---------------------------------------------------------------------------------------------------------------------

const taskTag = (id: string | null, title: string): string => `${id ? `${formatTaskId(id)} ` : ''}${oneLine(title, 70)}`;

function section<T>(label: string, l: List<T> | undefined, fmt: (r: T) => string, indent: string, none = 'none'): string[] {
  if (!l) return [`${indent}${label}: not read (see warnings)`];
  if (l.total === 0) return [`${indent}${label}: ${none}`];
  const out = [`${indent}${label} (${l.total}):`, ...l.rows.map((r) => `${indent}  ${fmt(r)}`)];
  if (l.total > l.rows.length) out.push(`${indent}  and ${l.total - l.rows.length} more`);
  return out;
}

const WAKE_TEXT: Record<WakeRow['effect'], string> = { resume: 'The held task resumes.', promote: 'The task is promoted through the gate.', reopen: 'The task is reopened.', note: 'A note is added to the task.' };

const WORKER: Record<NowRow['worker']['kind'], string> = { kimbiseo: 'KimBiseo', session: 'session', person: 'person', owner: 'the owner' };

export function overviewLines(o: Overview): string[] {
  const out: string[] = [];
  out.push('1. Running now');
  if (!o.now) out.push('  not read (see warnings)');
  else if (o.now.runs.total === 0) out.push(`  none.${o.now.empty === 'no-live-run' ? ' No KimBiseo run is live. Work that a session does without claiming a task is not recorded here.' : ''}`);
  else {
    for (const r of o.now.runs.rows) out.push(`  ${taskTag(r.taskId, r.title)} - ${WORKER[r.worker.kind]}${r.worker.kind === 'kimbiseo' ? '' : ` ${oneLine(r.worker.id, 24)}`}${r.machine ? ` on ${r.machine}` : ''}${r.since ? `, since ${r.since}` : ''}${r.overdue ? ' (OVERDUE)' : ''}`);
    if (o.now.runs.total > o.now.runs.rows.length) out.push(`  and ${o.now.runs.total - o.now.runs.rows.length} more`);
  }
  out.push('', '2. Next');
  out.push(
    ...section(
      'ready queue',
      o.next.queue,
      (q) => `${taskTag(q.taskId, q.title)} (priority ${q.priority}) - ${q.status === 'next' ? 'takes the next free slot' : q.status === 'external' ? 'for an external worker: no KimBiseo run starts' : q.status === 'not-due' ? `not before ${q.notBefore}` : `passed over${q.since ? ` since ${q.since}` : ''}: ${PASS_OVER[q.reason ?? ''] ?? q.detail ?? q.reason ?? 'unknown'}`}`,
      '  ',
    ),
  );
  out.push(...section('scheduled wakes', o.next.wakes, (w) => `${taskTag(w.taskId, w.title)} - ${w.wakeAt}${w.everySec ? ` (every ${w.everySec} s)` : ''}: ${WAKE_TEXT[w.effect]}${w.external ? ' No KimBiseo run starts: the task is for an external worker.' : ''}`, '  '));
  out.push(...section('waits', o.next.waits, (w) => `${taskTag(w.taskId, w.title)} - ${w.kind} wait until ${w.until}: ${oneLine(w.label, 80)}. ${w.onExpire === 'judgment' ? `A judgment run decides again at ${w.until}.` : w.onExpire === 'recheck_extend' ? `Rechecked at ${w.until}.` : w.onExpire === 'escalate_user' ? `The owner is asked at ${w.escalateAfter}.` : `The task fails at ${w.until}.`}`, '  '));
  out.push('', '3. Waiting on the owner');
  const changeLine = (c: ChangeRow): string => `${c.change} ${oneLine(c.description, 80)}${c.files === null ? '' : ` (${c.files} file${c.files === 1 ? '' : 's'})`}${c.registered ? ' - registered' : ' - not registered'}${c.link ? `\n      ${c.link}` : ''}`;
  out.push(...section('change lists registered as ready', o.owner.submit, changeLine, '  '));
  out.push(...section('my pending change lists that pass the P4 check', o.owner.outside, changeLine, '  '));
  if (o.owner.notReady && o.owner.notReady.total > 0) out.push(...section('change lists not ready', o.owner.notReady, (c) => `${c.change} ${oneLine(c.description, 60)} - ${c.notReady.join(', ')}`, '  '));
  out.push(...section('results waiting for the owner', o.owner.review, (r) => `${taskTag(r.taskId, r.title)}${r.summary ? ` - ${oneLine(r.summary, 100)}` : ''} - waiting since ${r.since}`, '  '));
  out.push(...section('questions waiting for the owner', o.owner.decide, (d) => `${taskTag(d.taskId, d.title)} - ${oneLine(d.question, 100)}`, '  '));
  out.push(...section('things only the owner can do', o.owner.act, (d) => `${taskTag(d.taskId, d.title)} - ${oneLine(d.question, 100)}`, '  '));
  out.push('', '4. Stuck');
  out.push(...section('stuck', o.blocked, (b) => `${taskTag(b.taskId, b.title)} - ${b.reason}${b.since ? ` (since ${b.since})` : ''}. ${b.next.code === 'judgment-at' ? `A judgment run decides again at ${b.next.at}.` : b.next.code === 'each-round' ? 'Tried again every round; it starts when the reason is gone.' : 'Waits for the owner or a coordinator to resume it.'}`, '  '));
  out.push('', '5. Held');
  if (!o.held) out.push('  not read (see warnings)');
  else {
    out.push(`  ${o.held.total} held: ${o.held.groups.map((g) => `${g.count} ${g.heldBy === 'import' ? 'imported from Song, not sorted yet' : `held by ${g.heldBy}`}`).join('; ') || 'none'}`);
    out.push(...section('held on purpose', o.held.rows, (h) => `${taskTag(h.taskId, h.title)} - held by ${h.heldBy}${h.heldAt ? ` at ${h.heldAt}` : ''}${h.reason ? `: ${oneLine(h.reason, 60)}` : ''}`, '  '));
  }
  return out;
}
