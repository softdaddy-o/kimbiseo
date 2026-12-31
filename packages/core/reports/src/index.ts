import { DEFAULT_OWNERS, renderOwnerCard, actionKindOfAsk, leaseDueAt, compareTaskIds, formatTaskId, goalTitle, ownerBuckets, localTime, parseDiskKey, pathsOverlap, stateLabel, workerOf, actorOfRun } from '@kimbiseo/contracts';
import type { ActionItem, OwnerCard, dispatcherContract, healthContract, ledgerContract, resourcesContract, sessionsContract } from '@kimbiseo/contracts';
import { buildOverview, overviewLines } from './overview.js';
import { occupancyOf } from './occupancy.js';
import { readOwnerCards } from './cards.js';
import type { RunReader } from './cards.js';
import type { HoldView, Overview, OverviewData, QueueView } from './overview.js';
export type * from './overview.js';
export { overviewDocument, renderOneView } from './oneview.js';
export type { DecideRow, MachineLine, OneViewDoc, OverviewOptions, OverviewSource, RoadmapLine } from './oneview.js';
export { readOwnerCards } from './cards.js';
export type { CardReader, RunReader } from './cards.js';
export { attachReport, readReport, reportNameInfo, reportTitleOf } from './attached.js';
export type { AttachReq, AttachResult, ReadResult, ReportFormat } from './attached.js';
import type { AskView, ContractClient, HealthReport, LabelPart, StateLabel, HealthScoreSignal, MachineView, MilestoneView, ProjectView, RunView, TaskView, ThreadView, Transport, TransitionRow, WaitView } from '@kimbiseo/contracts';

/**
 * `kim report progress` and `kim report away` (docs/architecture/reports.md): two read-only reports for the owner.
 *
 * Layers, so that each can be tested alone:
 *  1. `ReportSource`: only the read queries the reports need, over the local backend or the web entrance.
 *  2. `collect*`: reads each source in its own try/catch. A source that fails adds a warning and the report is `partial`; what it would have
 *     filled is left out of the document (absent), never shown as an empty list.
 *  3. `build*`: pure functions from the data that was read, plus the time `at`, to the JSON document. No I/O and no clock.
 *  4. `render*`: the text is a rendering of the JSON document and reads nothing else.
 * Nothing here calls a ledger or resources command, and nothing is stored: every value is derived from stored records at build time.
 */

// ---- the source ------------------------------------------------------------------------------------------------------------

type LedgerClient = ContractClient<typeof ledgerContract>;

export interface ReportSource {
  ledger: Pick<LedgerClient, 'projects' | 'milestones' | 'find' | 'asks' | 'submitRequests' | 'todo' | 'waits' | 'transitions' | 'thread' | 'threadSince' | 'inbox' | 'holds' | 'artifactsList' | 'counts' | 'attention'>;
  sessions: Pick<ContractClient<typeof sessionsContract>, 'active'>;
  resources: Pick<ContractClient<typeof resourcesContract>, 'machines'>;
  dispatcher: Pick<ContractClient<typeof dispatcherContract>, 'status' | 'queue' | 'changeLink' | 'placement'>;
  /** Only with a server: the health report is measured by the running server. */
  health?: Pick<ContractClient<typeof healthContract>, 'report'>;
}

// ---- documents -------------------------------------------------------------------------------------------------------------

export interface Warning {
  source: string;
  message: string;
}
/** A list that is cut keeps its full size. */
export interface List<T> {
  total: number;
  rows: T[];
}
export interface TaskRow {
  id: string;
  title: string;
  state: string;
  priority: number;
}
export interface ThreadRow {
  taskId: string;
  title: string;
  at: string;
  by: string;
  kind: string;
  text: string;
}
export interface MilestoneRef {
  id: string;
  order: number;
  title: string;
  status: string;
}
export type BlockedRow = TaskRow &
  ({ why: 'owner'; askId: string; askKind: string } | ({ why: 'wait'; label: string; until: string } & Status) | ({ why: 'held'; heldFrom: string | null; holdUntil: string | null; decider: string; reason: string } & Status));
/** The one wording of the state (`stateLabel`): `text` in English, `words` the locale key and its values for the web page. */
interface Status {
  text: string;
  words: LabelPart;
}
const statusOf = (l: StateLabel): Status => ({ text: l.text, words: l.words });
export interface ProjectProgress {
  id: string;
  title: string;
  milestones?: { done: number; total: number };
  current?: MilestoneRef | null;
  next?: MilestoneRef | null;
  running: List<TaskRow>;
  candidates: List<TaskRow>;
  /** Absent when the waits or the questions could not be read. */
  blocked?: List<BlockedRow>;
  /** Absent when the thread could not be read. */
  recent?: List<ThreadRow>;
}
/** One row of `projectProgress`: every project with where it stands, whatever its rank. */
export interface ProjectSummary {
  /** null: the row of the tasks that belong to no project. */
  id: string | null;
  title: string;
  status: string;
  /** `goal.group`, else the imported `goal.track`, else `-` (roadmap-view.md 1). */
  group: string;
  /** `goal.order` (smaller first); null when the owner has not ranked it. */
  rank: number | null;
  /** The place of the group in the order of `kim roadmap` (groups by the smallest rank they hold, then name, the group `-` last); 0 is first. */
  groupRank: number;
  milestones: { done: number; total: number };
  current: MilestoneRef | null;
  /** Tasks of the project by state; every state is present. */
  counts: Record<'backlog' | 'ready' | 'running' | 'waiting' | 'held' | 'done', number>;
  /** `total`: every task that is not done (held included); `rows`: the three most urgent of them, held last, each with the state it is in and its label. */
  top: List<{ taskId: string; title: string; priority: number; state: string; stateLabel: string }>;
}
export interface SubmitRow {
  ref: string;
  description: string;
  taskId: string;
  title: string;
  registeredAt: string;
  new?: boolean;
  /** The owner card of the change list (absent when the sources could not be read). */
  card?: OwnerCard;
}
export interface AskRow {
  askId: string;
  taskId: string | null;
  ownerKind: string | null;
  ownerId: string | null;
  title: string;
  kind: string;
  question: string;
  options: string[];
  createdAt: string;
  new?: boolean;
  /** The owner card of the item (owner-card.md): the rows the owner needs to act; absent when the sources could not be read. */
  card?: OwnerCard;
}
/** Each category is absent when its source could not be read. */
export interface OwnerTurn {
  submit?: List<SubmitRow>;
  decide?: List<AskRow>;
  act?: List<AskRow>;
  review?: List<AskRow>;
}
/** The measured free space of one drive, derived from the health report (`machine.disk_free_gib:<machine>:<drive>`); nothing of it is stored here. */
export interface DiskRow {
  drive: string;
  /** GiB free; null when the last sample is too old to count (`level` is then `unknown`). */
  freeGiB: number | null;
  level: string;
  /** When the value was measured. */
  sampledAt: string | null;
  /** Why the level is `unknown`, else null. */
  note: string | null;
}
export interface MachineState {
  id: string;
  /** The disks of this machine that the health report measured; absent when it measured none (the report then says "not measured"). */
  disks?: DiskRow[];
  resources: List<{ id: string; kind: string; present: boolean | null; available: boolean | null; busyReason: string | null; observedAt: string | null; /** Holders of the granted leases that overlap this resource (the same resource or an ancestor or descendant path, by the grant rule): a leased resource is in use whatever its probe says. */ heldBy: string[] }>;
  held: List<{ leaseId: string; resourceId: string; holder: string; taskId: string | null; title: string | null; grantedAt: string | null; expiresAt: string | null; dueAt: string | null; overdue: boolean; /** The liveness state of the lease's resource, when derived (gone: its process was seen absent). */ liveness?: 'alive' | 'idle' | 'gone' | 'unknown' | null; /** A granted lease whose run is not live (occupancyOf `orphaned`); absent when the runs were not read. */ orphaned?: boolean; worker?: { kind: 'kimbiseo' | 'session' | 'person' | 'llm' | 'owner'; id: string; actor: string } | null }>;
  queued: List<{ leaseId: string; resourceId: string; holder: string; taskId: string | null; title: string | null; requestedAt: string; blockedReason: string | null; etaMin: number | null }>;
}

interface DocCommon {
  at: string;
  partial: boolean;
  warnings: Warning[];
}
/**
 * The progress document answers five questions in this order (docs/architecture/reports.md, section 6): `now` (what runs, and who runs it), `next` (the ready queue,
 * wakes and waits), `owner` (what waits on the owner), `blocked` (what is stuck, why, since when), `held` (who held what). `projects` and `machines` follow.
 */
export interface ProgressDoc extends DocCommon, Overview {
  schema: 'kim.report.progress/2';
  projects?: List<ProjectProgress>;
  /** Every project (not only the busiest), with its group, rank, milestones, current milestone, task counts by state and its top open tasks. */
  projectProgress?: List<ProjectSummary>;
  machines?: MachineState[];
}

export type StalledRow =
  | (TaskRow & { reason: 'no-run' })
  | (TaskRow & { reason: 'silent'; silentMin: number })
  | (TaskRow & { reason: 'held'; heldAt: string | null; heldFrom: string | null; note: string | null })
  | { reason: 'inconsistency'; taskId: string | null; title: string | null; row: string; runId: string | null; ageSec: number; assignmentId: string | null };
export type DoneRow = TaskRow & { doneAt: string; rule: string; actor: string; result: ThreadRow | null };
export type RunningRow = TaskRow & { startedAt: string | null; startedInWindow: boolean };
export type WaitingRow = TaskRow & { waits: Array<{ kind: string; label: string; until: string; escalateAfter: string }> };
export interface ProblemRow {
  id: string;
  module: string;
  level: string;
  value: number | null;
  unit: string;
  note: string | null;
  reasons: HealthScoreSignal['reasons'];
}
export interface AwayDoc extends DocCommon {
  schema: 'kim.report.away/1';
  since: { at: string; basis: 'option' | 'last-input' | 'fallback' };
  decisions?: List<ThreadRow>;
  done?: List<DoneRow>;
  owner: OwnerTurn;
  running?: List<RunningRow>;
  stalled?: List<StalledRow>;
  waiting?: List<WaitingRow>;
  machines?: MachineState[];
  /** null: no server, so no health report (a warning says so). Absent: the health report could not be read. */
  problems?: List<ProblemRow> | null;
}

// ---- collected data --------------------------------------------------------------------------------------------------------

type SubmitView = Awaited<ReturnType<LedgerClient['submitRequests']>>[number];
type DispatcherStatus = Awaited<ReturnType<ReportSource['dispatcher']['status']>>;
interface TaskDetail {
  /** Oldest first, as the ledger keeps them. */
  transitions: TransitionRow[];
  /** Newest first, the last 50. */
  thread: ThreadView[];
}

/** What was read. A field that is `undefined` could not be read (its failure is in `failures`); it is never read as "empty". */
interface BaseData {
  /** Sources that could not be read: the report is partial. */
  failures: Warning[];
  /** Warnings that do not make the report partial. */
  notes: Warning[];
  tasks?: TaskView[];
  projects?: ProjectView[];
  /** The milestones of every project, in one list. */
  milestones?: MilestoneView[];
  waits?: WaitView[];
  asks?: AskView[];
  submits?: SubmitView[];
  /** What the owner must do, as the ledger derives it (`ledger.todo`): the one source of the owner turn; absent when that source failed. */
  todo?: ActionItem[];
  /** Resources, granted and waiting leases by machine: the one grouping the resource module makes (`resources.machines`). */
  machines?: MachineView[];
  /** The signals of module `machines` of the health report (the measured disks); absent when no report could be read. */
  disks?: HealthScoreSignal[];
  /** The owner card of each item of `todo`, by item id (read for the away report; absent when not read). */
  cards?: Map<string, OwnerCard>;
}
export interface ProgressData extends BaseData, OverviewData {
  /** Thread entries of the last 24 hours. */
  thread?: ThreadView[];
  /** Tasks per project and state (`ledger.counts`). */
  counts?: Array<{ project: string | null; state: string; n: number }>;
}
export interface AwayData extends BaseData {
  /** Thread entries since the start of the window or the last 7 days, whichever is earlier. */
  thread?: ThreadView[];
  dispatcher?: DispatcherStatus;
  /** null: no server. Undefined: could not be read. */
  health?: HealthReport | null;
  /** The newest input of the owner within 7 days, or null when none was found. */
  lastInput: string | null;
  optionSince: string | null;
  /** Per task that the sections look at (running, done in the window, held in the window). */
  details?: Map<string, TaskDetail>;
}

const PAGE = 1000;
const MAX_PAGES = 200;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OPEN_STATES = ['backlog', 'ready', 'running', 'waiting'] as const;
const ALL_STATES = ['backlog', 'ready', 'running', 'waiting', 'held', 'done'] as const;
const ms = (s: string): number => Date.parse(s);
const iso = (n: number): string => new Date(n).toISOString();
const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
};
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Runs one read; a failure becomes a warning and `undefined`. */
async function attempt<T>(failures: Warning[], source: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    failures.push({ source, message: msg(e) });
    return undefined;
  }
}

async function readTasks(src: ReportSource, failures: Warning[]): Promise<{ tasks: TaskView[]; doneCutAt: string | null } | undefined> {
  const doneCut: { at: string | null } = { at: null };
  const tasks = await attempt(failures, 'ledger.tasks', async () => {
    const all: TaskView[] = [];
    for (const state of ALL_STATES) {
      const rows = await src.ledger.find({ states: [state], order: 'updated_desc', limit: PAGE });
      all.push(...rows);
      if (rows.length < PAGE) continue;
      // The newest 1000 of a state were read. For open states that hides work; for `done` it only matters when the window reaches back that far.
      if (state === 'done') doneCut.at = rows[rows.length - 1]?.updatedAt ?? null;
      else failures.push({ source: 'ledger.tasks', message: `${PAGE} or more tasks are ${state}; only the newest ${PAGE} were read` });
    }
    return all;
  });
  return tasks ? { tasks, doneCutAt: doneCut.at } : undefined;
}

async function readThread(src: ReportSource, failures: Warning[], since: string): Promise<ThreadView[] | undefined> {
  return attempt(failures, 'ledger.thread', async () => {
    const out: ThreadView[] = [];
    let seq = 0;
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new Error(`more than ${MAX_PAGES * PAGE} thread entries since ${since}; the window is too long for this report`);
      const rows = await src.ledger.threadSince({ since, afterSeq: seq, limit: PAGE });
      for (const r of rows) seq = Math.max(seq, r.seq);
      out.push(...rows);
      if (rows.length < PAGE) return out;
    }
  });
}

async function collectBase(src: ReportSource, failures: Warning[]): Promise<Omit<BaseData, 'failures' | 'notes'> & { doneCutAt: string | null }> {
  const t = await readTasks(src, failures);
  const pm = await attempt(failures, 'ledger.projects', async () => {
    const projects = await src.ledger.projects({});
    const milestones: MilestoneView[] = [];
    for (const p of projects) milestones.push(...(await src.ledger.milestones({ projectId: p.id })));
    return { projects, milestones };
  });
  // A full page may hide rows and the queries cannot page: that is a failed source, never a quiet cut.
  const full = <T>(rows: T[], limit: number, what: string): T[] => {
    if (rows.length >= limit) throw new Error(`${limit} or more ${what}; the query cannot page, so rows may be missing`);
    return rows;
  };
  const waits = await attempt(failures, 'ledger.waits', async () => full(await src.ledger.waits({ open: true, limit: PAGE }), PAGE, 'open waits'));
  const asks = await attempt(failures, 'ledger.asks', async () => full(await src.ledger.asks({ status: 'open', limit: PAGE }), PAGE, 'open questions'));
  const submits = await attempt(failures, 'ledger.submit', async () => full(await src.ledger.submitRequests({ limit: 500 }), 500, 'change lists'));
  const todo = await attempt(failures, 'ledger.todo', async () => full(await src.ledger.todo({ actor: DEFAULT_OWNERS[0] as string, limit: 1000 }), 1000, 'action items'));
  const machines = await attempt(failures, 'resources.machines', () => src.resources.machines({}));
  return {
    ...(t ? { tasks: t.tasks } : {}),
    ...(pm ? { projects: pm.projects, milestones: pm.milestones } : {}),
    ...(waits ? { waits } : {}),
    ...(asks ? { asks } : {}),
    ...(submits ? { submits } : {}),
    ...(todo ? { todo } : {}),
    ...(machines ? { machines } : {}),
    doneCutAt: t?.doneCutAt ?? null,
  };
}

export async function collectProgress(src: ReportSource, opts: { at: string }): Promise<ProgressData> {
  const failures: Warning[] = [];
  const notes: Warning[] = [];
  const { doneCutAt, ...base } = await collectBase(src, failures);
  void doneCutAt; // only the away window needs it
  const thread = await readThread(src, failures, iso(ms(opts.at) - DAY));
  const runs = await attempt(failures, 'sessions.active', () => src.sessions.active({}));
  // The machine of a run that has none of its own is this server's machine.
  const localMachine = await attempt(failures, 'dispatcher.placement', async () => (await src.dispatcher.placement({})).machines.find((m) => m.local)?.id ?? null);
  const queue = (await attempt(failures, 'dispatcher.queue', () => src.dispatcher.queue({ limit: 500 }))) as QueueView | undefined;
  // Counts per project and state come from the ledger itself: a read of the tasks is cut at a page and would undercount a long list (done above all).
  const counts = await attempt(failures, 'ledger.counts', async () => (await src.ledger.counts({})).rows);
  const holds = (await attempt(failures, 'ledger.holds', () => src.ledger.holds({ limit: 100000 }))) as HoldView | undefined;
  // The measured disks come from the health report of a running server. A report that cannot be read leaves the disks "not measured" and a note; it does not make the report partial.
  let disks: HealthScoreSignal[] | undefined;
  if (src.health) {
    try {
      disks = (await src.health.report({})).modules.machines?.signals ?? [];
    } catch (e) {
      notes.push({ source: 'health', message: `the measured disks could not be read: ${msg(e)}` });
    }
  }
  // Where each change list is submitted: the link template of the machines file; a submit page with several workspaces is asked which one holds the change list (`dispatcher.changeLink`).
  const links = await attempt(failures, 'dispatcher.changeLink', async () => {
    const projectOf = new Map((base.tasks ?? []).map((t) => [t.id, t.project ?? null]));
    const items = (base.submits ?? []).map((s) => (projectOf.has(s.taskId) ? { ref: s.ref, project: projectOf.get(s.taskId) ?? null } : { ref: s.ref }));
    if (items.length === 0) return new Map<string, string | null>();
    return new Map((await src.dispatcher.changeLink({ items })).rows.map((r) => [r.ref, r.link] as const));
  });
  // The newest result line of each task that waits for a result review (the question names the task; the result is a thread entry).
  const resultLines = await attempt(failures, 'ledger.results', async () => {
    const m = new Map<string, string>();
    for (const a of base.asks ?? []) {
      if (a.status !== 'open' || actionKindOfAsk(a.kind) !== 'review' || !a.taskId) continue;
      const entries = await src.ledger.thread({ taskId: a.taskId, order: 'desc', limit: 20 });
      const r = entries.find((e) => e.kind === 'result');
      if (r) m.set(a.taskId, r.text.split(/\r?\n/).find((l) => l.trim() !== '') ?? '');
    }
    return m;
  });
  const projectSettings = new Map<string, { settings: { assignees?: string[] | null } }>();
  for (const p of base.projects ?? []) projectSettings.set(p.id, { settings: (p as unknown as { settings?: { assignees?: string[] | null } }).settings ?? {} });
  return { ...base, failures, notes, ...(disks ? { disks } : {}), ...(thread ? { thread } : {}), ...(runs ? { runs } : {}), ...(queue ? { queue } : {}), ...(holds ? { holds } : {}), ...(localMachine !== undefined ? { localMachine } : {}), ...(base.machines ? { machineViews: base.machines } : {}), ...(links ? { links } : {}), ...(counts ? { counts } : {}), ...(resultLines ? { resultLines } : {}), projectSettings };
}

/** The newest input of the owner in the last 7 days: an inbox entry, a thread entry or an answered question, by `user` only. */
async function readLastInput(src: ReportSource, at: string, failures: Warning[], thread: ThreadView[] | undefined): Promise<string | null> {
  const from = ms(at) - 7 * DAY;
  let best: number | null = null;
  const see = (time: string | null | undefined): void => {
    const n = time ? ms(time) : NaN;
    if (Number.isFinite(n) && n >= from && n <= ms(at) && (best === null || n > best)) best = n;
  };
  for (const e of thread ?? []) if (e.by === 'user') see(e.at);
  const inbox = await attempt(failures, 'ledger.inbox', async () => {
    const rows = await src.ledger.inbox({ statuses: ['new', 'clarifying', 'routed', 'created', 'dropped'], limit: PAGE });
    // The query has no time filter and returns the oldest first, so a full page may have hidden the newest entries.
    if (rows.length >= PAGE) throw new Error(`${PAGE} or more inbox entries; the newest cannot be reached, so the last input of the owner may be later than found`);
    return rows;
  });
  for (const e of inbox ?? []) if (e.by === 'user') see(e.at);
  const asks = await attempt(failures, 'ledger.asks', async () => {
    const rows = await src.ledger.asks({ status: 'answered', limit: PAGE });
    if (rows.length >= PAGE) throw new Error(`${PAGE} or more answered questions; the newest cannot be reached, so the last input of the owner may be later than found`);
    return rows;
  });
  for (const a of asks ?? []) if (a.answeredBy === 'user') see(a.answeredAt);
  return best === null ? null : iso(best);
}

export function resolveWindow(a: { at: string; optionSince: string | null; lastInput: string | null }): AwayDoc['since'] {
  if (a.optionSince) return { at: a.optionSince, basis: 'option' };
  if (a.lastInput) return { at: a.lastInput, basis: 'last-input' };
  return { at: iso(ms(a.at) - DAY), basis: 'fallback' };
}

export async function collectAway(src: ReportSource, opts: { at: string; since?: string | null }): Promise<AwayData> {
  const failures: Warning[] = [];
  const notes: Warning[] = [];
  const at = opts.at;
  const optionSince = opts.since ?? null;
  // The thread read starts at the option time, or 7 days back: it feeds the decisions and the lookup of the owner's last input.
  const thread = await readThread(src, failures, optionSince ?? iso(ms(at) - 7 * DAY));
  const lastInput = optionSince ? null : await readLastInput(src, at, failures, thread);
  const win = resolveWindow({ at, optionSince, lastInput });
  const sinceMs = ms(win.at);

  const { doneCutAt, ...base } = await collectBase(src, failures);
  if (doneCutAt !== null && ms(doneCutAt) >= sinceMs) failures.push({ source: 'ledger.tasks', message: `${PAGE} or more tasks are done and the oldest one read is inside the window; some finished work may be missing` });

  const dispatcher = await attempt(failures, 'dispatcher', () => src.dispatcher.status({}));
  // The owner cards are an addition to the lists: a source of them that cannot be read is a note, and the card says what is missing.
  const cards = base.todo ? await readOwnerCards(src.ledger, base.todo, (source, message) => notes.push({ source, message }), src.sessions as unknown as Partial<RunReader>) : undefined;
  let health: HealthReport | null | undefined = null;
  if (src.health) health = await attempt(failures, 'health', () => src.health!.report({}));
  else notes.push({ source: 'health', message: 'the health report needs a server (kim server start, or --http <url>); the problems section is not available' });

  let details: Map<string, TaskDetail> | undefined;
  if (base.tasks) {
    const ids = base.tasks
      .filter((t) => t.state === 'running' || (t.state === 'done' && ms(t.updatedAt) >= sinceMs) || (t.state === 'held' && t.heldAt !== null && ms(t.heldAt) >= sinceMs))
      .map((t) => t.id);
    details = await attempt(failures, 'ledger.history', async () => {
      const m = new Map<string, TaskDetail>();
      for (const id of ids) m.set(id, { transitions: await src.ledger.transitions({ taskId: id }), thread: await src.ledger.thread({ taskId: id, order: 'desc', limit: 50 }) });
      return m;
    });
  }
  return { ...base, ...(cards ? { cards } : {}), failures, notes, ...(health ? { disks: health.modules.machines?.signals ?? [] } : {}), lastInput, optionSince, ...(thread ? { thread } : {}), ...(dispatcher ? { dispatcher } : {}), ...(health !== undefined ? { health } : {}), ...(details ? { details } : {}) };
}

// ---- builders --------------------------------------------------------------------------------------------------------------

export interface ProgressOpts {
  at: string;
  /** Rows per list. Default 2 for the lists of a project, 5 for the lists of the owner and the machines. */
  limit?: number;
  /** Projects shown. Default 5. */
  projects?: number;
}
export interface AwayOpts {
  at: string;
  /** Rows per list. Default 5. */
  limit?: number;
}

const list = <T>(all: T[], limit: number): List<T> => ({ total: all.length, rows: all.slice(0, limit) });
const taskRow = (t: TaskView): TaskRow => ({ id: t.id, title: t.title, state: t.state, priority: t.priority });
const byPriorityThenId = (a: TaskView, b: TaskView): number => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt) || compareTaskIds(a.id, b.id);
const milestoneRef = (m: MilestoneView): MilestoneRef => ({ id: m.id, order: m.order, title: goalTitle(m.goal, m.id), status: m.status });
const threadRow = (e: ThreadView, titles: Map<string, string>): ThreadRow => ({ taskId: e.taskId, title: titles.get(e.taskId) ?? formatTaskId(e.taskId), at: e.at, by: e.by, kind: e.kind, text: oneLine(e.text, 160) });

function warnings(data: BaseData): Warning[] {
  return [...data.failures, ...data.notes];
}

/**
 * The owner turn of 2.2. `isNew` marks the rows that appeared in the away window. The lists are the items of `ledger.todo` for the owner, grouped by the
 * bucket of their kind (`ACTION_KINDS`): the rule of which question is listed where is written there, not here.
 */
export function buildOwner(data: BaseData, limit: number, isNew: ((time: string) => boolean) | null): OwnerTurn {
  const out: OwnerTurn = {};
  const mark = <R extends { new?: boolean }>(row: R, time: string): R => (isNew ? { ...row, new: isNew(time) } : row);
  if (!data.todo) return out;
  const items = data.todo;
  const buckets = ownerBuckets(items);
  // The owner buckets hold the items of two origins: a question of the ledger (`ask`) and a decision request (`decision`, its options are `{id, label}`), and a feedback request (`feedback`, no options). Any other origin is not an owner question and gives no row.
  const askRows = (list_: ActionItem[]): AskRow[] =>
    list_.flatMap((i): AskRow[] => {
      const o = i.origin;
      const card = data.cards?.get(i.id);
      const withCard = (r: AskRow): AskRow => (card ? { ...r, card } : r);
      if (o.source === 'ask') return [mark<AskRow>(withCard({ askId: o.askId, taskId: i.taskId, ownerKind: o.ownerKind, ownerId: o.ownerId, title: i.title, kind: o.askKind, question: o.question, options: o.options, createdAt: i.since }), i.since)];
      if (o.source === 'decision') return [mark<AskRow>(withCard({ askId: o.decisionId, taskId: i.taskId, ownerKind: null, ownerId: null, title: i.title, kind: 'decision', question: o.question, options: o.options.map((x) => x.label), createdAt: i.since }), i.since)];
      if (o.source === 'feedback') return [mark<AskRow>({ askId: o.feedbackId, taskId: i.taskId, ownerKind: null, ownerId: null, title: i.title, kind: 'feedback', question: o.title, options: [], createdAt: i.since }, i.since)];
      return [];
    });
  out.submit = list(buckets.submit.map((i) => {
    const o = i.origin as Extract<ActionItem['origin'], { source: 'change' }>;
    const card = data.cards?.get(i.id);
    return mark<SubmitRow>({ ref: o.ref, description: o.description, taskId: i.taskId as string, title: i.title, registeredAt: o.registeredAt, ...(card ? { card } : {}) }, o.registeredAt);
  }), limit);
  out.decide = list(askRows(buckets.decide), limit);
  out.act = list(askRows(buckets.act), limit);
  out.review = list(askRows(buckets.review), limit);
  return out;
}

/** The machines of `resources.machines` as the report prints them (no task titles: `kim machines` does not read the ledger). */
export function machineLinesOf(machines: MachineView[], at: string, disks?: HealthScoreSignal[], occupancy?: { runs: RunView[]; tasks?: TaskView[]; waits?: WaitView[] }): string[] {
  return machineLines(buildMachines({ machines, ...(disks ? { disks } : {}), ...(occupancy ? { runs: occupancy.runs, tasks: occupancy.tasks, waits: occupancy.waits } : {}) } as BaseData, at, 1000));
}

function buildMachines(data: BaseData, at: string, limit: number): MachineState[] | undefined {
  if (!data.machines) return undefined;
  const titleOf = new Map((data.tasks ?? []).map((t) => [t.id, t.title]));
  const atMs = ms(at);
  // Who holds a grant: the live run of the lease's task, by its worker (a lease has no run id; nothing new is stored). Absent when the runs were not read.
  const liveRuns = (data as { runs?: RunView[] }).runs;
  // One read for who holds what: occupancyOf joins a lease to its run (by run id, by its ws:<run> key, else the one live run of its task), so the worker and the orphan flag come from the same row (#2089 U2).
  const occRows = liveRuns
    ? occupancyOf({ tasks: data.tasks ?? [], runs: liveRuns, leases: data.machines.flatMap((g) => g.held), waits: data.waits ?? [], at })
    : undefined;
  const rowOfLease = (leaseId: string) => occRows?.find((r) => r.leaseIds.includes(leaseId));
  const workerOfRun = (runId: string | null): { kind: 'kimbiseo' | 'session' | 'person' | 'llm' | 'owner'; id: string; actor: string } | null => {
    const run = runId === null ? undefined : liveRuns?.find((x) => x.id === runId);
    return run ? { ...workerOf(run), actor: actorOfRun(run) } : null;
  };
  const disksOf = (machine: string): DiskRow[] | undefined => {
    const rows = (data.disks ?? []).flatMap((s): DiskRow[] => {
      const k = parseDiskKey(s.id);
      return k && k.machine === machine ? [{ drive: k.drive, freeGiB: s.value, level: s.level, sampledAt: s.sampledAt, note: s.level === 'unknown' ? s.note : null }] : [];
    });
    return rows.length > 0 ? rows.sort((a, b) => a.drive.localeCompare(b.drive)) : undefined;
  };
  // A machine that has measured disks but no resource of its own still appears: its disks are what the owner looks for.
  const known = new Set(data.machines.map((g) => g.id));
  const diskOnly = [...new Set((data.disks ?? []).map((s) => parseDiskKey(s.id)?.machine).filter((m): m is string => m !== undefined && !known.has(m)))].sort();
  const diskMachines = diskOnly.map((id): MachineView => ({ id, resources: [], held: [], queued: [] }) as unknown as MachineView);
  return [...data.machines, ...diskMachines].map((g) => ({
      id: g.id,
      ...(disksOf(g.id) ? { disks: disksOf(g.id) as DiskRow[] } : {}),
      resources: { total: g.resources.length, rows: g.resources.map((r) => ({ id: r.id, kind: r.kind, present: r.present, available: r.available, busyReason: r.busyReason, observedAt: r.observedAt, heldBy: g.held.filter((l) => pathsOverlap(l.resourceId, r.id)).map((l) => l.holder) })) },
      held: list(
        g.held
          .map((l) => ({
            leaseId: l.id,
            resourceId: l.resourceId,
            holder: l.holder,
            taskId: l.taskId,
            title: l.taskId ? (titleOf.get(l.taskId) ?? null) : null,
            grantedAt: l.grantedAt,
            expiresAt: l.expiresAt,
            dueAt: leaseDueAt(l),
            overdue: leaseDueAt(l) !== null && ms(leaseDueAt(l) as string) < atMs,
            liveness: l.liveness ?? null,
            ...(liveRuns ? { worker: workerOfRun(rowOfLease(l.id)?.runId ?? null), orphaned: rowOfLease(l.id)?.orphaned === true } : {}),
          })),
        limit,
      ),
      queued: list(
        g.queued
          .map((l) => ({ leaseId: l.id, resourceId: l.resourceId, holder: l.holder, taskId: l.taskId, title: l.taskId ? (titleOf.get(l.taskId) ?? null) : null, requestedAt: l.requestedAt, blockedReason: l.blockedReason, etaMin: l.etaMin })),
        limit,
      ),
    }));
}

function buildProjects(data: ProgressData, at: string, shown: number, limit: number): List<ProjectProgress> | undefined {
  const { tasks, projects, milestones } = data;
  if (!tasks || !projects || !milestones) return undefined;
  const atMs = ms(at);
  const titles = new Map(tasks.map((t) => [t.id, t.title]));
  const openAsks = new Map<string, AskView>();
  for (const a of data.asks ?? []) if (a.status === 'open' && a.taskId && !openAsks.has(a.taskId)) openAsks.set(a.taskId, a);
  const openWait = new Map<string, WaitView>();
  for (const w of [...(data.waits ?? [])].sort((a, b) => a.until.localeCompare(b.until))) if (w.resolvedAt === null && !openWait.has(w.taskId)) openWait.set(w.taskId, w);
  const holdOf = new Map((data.holds?.rows ?? []).map((h) => [h.taskId, h]));
  const time = localTime(atMs);

  const ranked = projects
    .filter((p) => p.status === 'active')
    .map((p) => {
      const open = tasks.filter((t) => t.project === p.id && (OPEN_STATES as readonly string[]).includes(t.state));
      return { p, top: open.reduce((m, t) => Math.max(m, t.priority), -1), newest: open.reduce((m, t) => Math.max(m, ms(t.updatedAt)), 0) };
    })
    .sort((a, b) => b.top - a.top || b.newest - a.newest || a.p.id.localeCompare(b.p.id));

  const rows = ranked.slice(0, shown).map(({ p }): ProjectProgress => {
    const own = tasks.filter((t) => t.project === p.id);
    const ms_ = milestones.filter((m) => m.projectId === p.id && m.status !== 'dropped').sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    const open = ms_.filter((m) => m.status === 'pending' || m.status === 'active');
    const current = open[0] ?? null;
    const next = open[1] ?? null;
    const pool = own.filter((t) => t.state === 'ready' || t.state === 'backlog');
    const blocked: BlockedRow[] = [];
    for (const t of [...own].sort(byPriorityThenId)) {
      const base = taskRow(t);
      const ask = openAsks.get(t.id);
      const wait = openWait.get(t.id);
      if (t.state === 'done') continue;
      if (ask) blocked.push({ ...base, why: 'owner', askId: ask.id, askKind: ask.kind });
      else if (t.state === 'waiting' && wait) blocked.push({ ...base, why: 'wait', label: wait.label, until: wait.until, ...statusOf(stateLabel({ task: t, openWait: wait, hold: null, time })) });
      else if (t.state === 'held') {
        const h = holdOf.get(t.id);
        const hold = { decider: h?.decider ?? 'owner', reason: h?.reason ?? '' };
        blocked.push({ ...base, why: 'held', heldFrom: t.heldFrom, holdUntil: t.holdUntil, ...hold, ...statusOf(stateLabel({ task: t, openWait: null, hold, time, reasonMax: 80 })) });
      }
    }
    const ownIds = new Set(own.map((t) => t.id));
    const recent = (data.thread ?? [])
      .filter((e) => ownIds.has(e.taskId) && (e.kind === 'result' || e.kind === 'decision' || e.kind === 'note') && ms(e.at) >= atMs - DAY && ms(e.at) <= atMs)
      .sort((a, b) => ms(b.at) - ms(a.at) || b.seq - a.seq);
    return {
      id: p.id,
      title: p.title,
      milestones: { done: ms_.filter((m) => m.status === 'done').length, total: ms_.length },
      current: current ? milestoneRef(current) : null,
      next: next ? milestoneRef(next) : null,
      running: list(own.filter((t) => t.state === 'running').sort(byPriorityThenId).map(taskRow), limit),
      candidates: list(
        pool
          .filter((t) => (current ? t.milestone === current.id : true))
          .sort(byPriorityThenId)
          .map(taskRow),
        limit,
      ),
      ...(data.waits && data.asks ? { blocked: list(blocked, limit) } : {}),
      ...(data.thread ? { recent: list(recent.map((e) => threadRow(e, titles)), limit) } : {}),
    };
  });
  return { total: ranked.length, rows };
}

const STATE_LABEL: Record<string, string> = { backlog: 'Backlog', ready: 'Ready', running: 'Running', waiting: 'Waiting', held: 'Held', done: 'Done' };

/** Every project, one row each: the state of a task is the state it is in, except that an open question on it names what waits (a result to look at, or a question). */
function buildProjectProgress(data: ProgressData): List<ProjectSummary> | undefined {
  const { tasks, projects, milestones } = data;
  // Without the questions a task that waits on the owner would show its plain state, so the section is left out rather than wrong.
  if (!tasks || !projects || !milestones || !data.asks || !data.counts) return undefined;
  const countRows = data.counts;
  const openAsk = new Map<string, AskView>();
  for (const a of data.asks ?? []) if (a.status === 'open' && a.taskId && !openAsk.has(a.taskId)) openAsk.set(a.taskId, a);
  const labelOf = (t: TaskView): string => {
    const a = openAsk.get(t.id);
    return a ? (actionKindOfAsk(a.kind) === 'review' ? 'In review' : 'Question open') : (STATE_LABEL[t.state] ?? t.state);
  };
  const attrs = (g: Record<string, unknown>): { group: string; rank: number | null } => {
    const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
    return { group: text(g.group) || text(g.track) || '-', rank: typeof g.order === 'number' && Number.isInteger(g.order) ? g.order : null };
  };
  const openTop = (own: TaskView[], notDone: number): List<ProjectSummary['top']['rows'][number]> => {
    const open = own.filter((t) => t.state !== 'done').sort((a, b) => (a.state === 'held' ? 1 : 0) - (b.state === 'held' ? 1 : 0) || byPriorityThenId(a, b));
    const all = list(open.map((t) => ({ taskId: t.id, title: t.title, priority: t.priority, state: t.state, stateLabel: labelOf(t) })), 3);
    // The total is the count of the ledger (the read of the tasks is cut at a page), not the rows that were read.
    return { total: Math.max(all.total, notDone), rows: all.rows };
  };
  const countsOf = (project: string | null): ProjectSummary['counts'] => {
    const counts = { backlog: 0, ready: 0, running: 0, waiting: 0, held: 0, done: 0 };
    for (const c of countRows) if (c.project === project && c.state in counts) counts[c.state as keyof typeof counts] += c.n;
    return counts;
  };
  const rows = projects.map((p): ProjectSummary => {
    const counts = countsOf(p.id);
    const ms_ = milestones.filter((m) => m.projectId === p.id && m.status !== 'dropped').sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    const current = ms_.find((m) => m.status === 'pending' || m.status === 'active') ?? null;
    return { id: p.id, title: p.title, status: p.status, ...attrs(p.goal as Record<string, unknown>), groupRank: 0, milestones: { done: ms_.filter((m) => m.status === 'done').length, total: ms_.length }, current: current ? milestoneRef(current) : null, counts, top: openTop(tasks.filter((t) => t.project === p.id), counts.backlog + counts.ready + counts.running + counts.waiting + counts.held) };
  });
  // Tasks of no project: one row, so nothing is invisible.
  const loose = tasks.filter((t) => !t.project);
  const looseCounts = countsOf(null);
  const hasLoose = Object.values(looseCounts).some((n) => n > 0);
  const byRank = (a: ProjectSummary, b: ProjectSummary): number => (a.rank === null ? (b.rank === null ? 0 : 1) : b.rank === null ? -1 : a.rank - b.rank) || (a.id === null || b.id === null ? 0 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  // The order of `kim roadmap`: groups by the smallest rank they hold (then name), the group `-` last; inside a group by rank then id.
  const best = new Map<string, number>();
  for (const r of rows) best.set(r.group, Math.min(best.get(r.group) ?? Number.MAX_SAFE_INTEGER, r.rank ?? Number.MAX_SAFE_INTEGER));
  const groups = [...best.keys()].sort((a, b) => (a === '-' ? 1 : 0) - (b === '-' ? 1 : 0) || (best.get(a) ?? 0) - (best.get(b) ?? 0) || a.localeCompare(b));
  rows.forEach((r) => { r.groupRank = groups.indexOf(r.group); });
  rows.sort((a, b) => a.groupRank - b.groupRank || byRank(a, b));
  if (hasLoose) rows.push({ id: null, title: 'Tasks of no project', status: 'none', group: '-', rank: null, groupRank: groups.includes('-') ? groups.indexOf('-') : groups.length, milestones: { done: 0, total: 0 }, current: null, counts: looseCounts, top: openTop(loose, looseCounts.backlog + looseCounts.ready + looseCounts.running + looseCounts.waiting + looseCounts.held) });
  return list(rows, rows.length);
}

export function buildProgress(data: ProgressData, opts: ProgressOpts): ProgressDoc {
  const pl = opts.limit ?? 2;
  const ol = opts.limit ?? 5;
  const projects = buildProjects(data, opts.at, opts.projects ?? 5, pl);
  const machines = buildMachines(data, opts.at, ol);
  const projectProgress = buildProjectProgress(data);
  return {
    schema: 'kim.report.progress/2',
    at: opts.at,
    partial: data.failures.length > 0,
    warnings: warnings(data),
    ...buildOverview({ ...data, at: opts.at }, { ...(data.tasks ? { tasks: data.tasks } : {}), ...(data.waits ? { waits: data.waits } : {}), asks: buildOwner(data, opts.limit ?? 8, null) }, opts.limit ?? 8),
    ...(projects ? { projects } : {}),
    ...(projectProgress ? { projectProgress } : {}),
    ...(machines ? { machines } : {}),
  };
}

export function buildAway(data: AwayData, opts: AwayOpts): AwayDoc {
  const limit = opts.limit ?? 5;
  const atMs = ms(opts.at);
  const since = resolveWindow({ at: opts.at, optionSince: data.optionSince, lastInput: data.lastInput });
  const sinceMs = ms(since.at);
  const notes = [...data.notes];
  if (since.basis === 'fallback') notes.push({ source: 'since', message: 'the last input of the owner could not be found; the window starts 24 hours before the report' });
  const tasks = data.tasks;
  const titles = new Map((tasks ?? []).map((t) => [t.id, t.title]));
  const inWindow = (time: string): boolean => ms(time) >= sinceMs;

  const owner = buildOwner(data, limit, inWindow);
  // A task is listed in one section only: owner, then stalled, done, running, waiting.
  const claimed = new Set<string>();
  // The claim of the owner section covers every owner row, not only the shown ones.
  for (const x of data.submits ?? []) claimed.add(x.taskId);
  for (const a of data.asks ?? []) if (a.status === 'open' && a.taskId) claimed.add(a.taskId);

  // stalled
  let stalled: List<StalledRow> | undefined;
  if (tasks && data.details && data.dispatcher) {
    const rows: Array<{ order: number; priority: number; row: StalledRow }> = [];
    for (const t of tasks) {
      if (claimed.has(t.id)) continue;
      const det = data.details.get(t.id);
      if (t.state === 'running') {
        if (t.runId === null) rows.push({ order: 0, priority: t.priority, row: { ...taskRow(t), reason: 'no-run' } });
        else if (det) {
          const last = Math.max(det.thread[0] ? ms(det.thread[0].at) : 0, ...det.transitions.map((x) => ms(x.at)));
          if (last > 0 && atMs - last >= 2 * HOUR) rows.push({ order: 1, priority: t.priority, row: { ...taskRow(t), reason: 'silent', silentMin: Math.floor((atMs - last) / 60_000) } });
        }
      } else if (t.state === 'held' && t.heldAt !== null && inWindow(t.heldAt)) {
        const note = det?.thread.find((e) => e.kind === 'system')?.text ?? null;
        rows.push({ order: 2, priority: t.priority, row: { ...taskRow(t), reason: 'held', heldAt: t.heldAt, heldFrom: t.heldFrom, note: note === null ? null : oneLine(note, 160) } });
      }
    }
    for (const i of data.dispatcher.inconsistencies) {
      if (i.taskId && (claimed.has(i.taskId) || rows.some((r) => r.row.reason !== 'inconsistency' && r.row.id === i.taskId))) continue;
      rows.push({ order: 3, priority: 0, row: { reason: 'inconsistency', taskId: i.taskId, title: i.taskId ? (titles.get(i.taskId) ?? null) : null, row: i.row, runId: i.runId, ageSec: i.ageSec, assignmentId: i.assignmentId } });
    }
    rows.sort((a, b) => a.order - b.order || b.priority - a.priority);
    stalled = list(
      rows.map((r) => r.row),
      limit,
    );
    for (const r of rows) {
      const id = r.row.reason === 'inconsistency' ? r.row.taskId : r.row.id;
      if (id) claimed.add(id);
    }
  }

  // done
  let done: List<DoneRow> | undefined;
  if (tasks && data.details) {
    const rows: DoneRow[] = [];
    for (const t of tasks) {
      if (t.state !== 'done' || claimed.has(t.id)) continue;
      const det = data.details.get(t.id);
      if (!det) continue;
      const last = [...det.transitions].reverse().find((x) => x.to === 'done');
      if (!last || !inWindow(last.at)) continue;
      const result = det.thread.find((e) => e.kind === 'result');
      rows.push({ ...taskRow(t), doneAt: last.at, rule: last.rule, actor: last.actor, result: result ? threadRow(result, titles) : null });
    }
    rows.sort((a, b) => ms(b.doneAt) - ms(a.doneAt) || compareTaskIds(a.id, b.id));
    done = list(rows, limit);
    for (const r of rows) claimed.add(r.id);
  }

  // running
  let running: List<RunningRow> | undefined;
  if (tasks && data.details) {
    const rows: RunningRow[] = [];
    for (const t of [...tasks].sort(byPriorityThenId)) {
      if (t.state !== 'running' || claimed.has(t.id)) continue;
      const start = [...(data.details.get(t.id)?.transitions ?? [])].reverse().find((x) => x.event === 'run-start');
      rows.push({ ...taskRow(t), startedAt: start?.at ?? null, startedInWindow: start ? inWindow(start.at) : false });
    }
    running = list(rows, limit);
    for (const r of rows) claimed.add(r.id);
  }

  // waiting
  let waiting: List<WaitingRow> | undefined;
  if (tasks && data.waits) {
    const open = data.waits.filter((w) => w.resolvedAt === null);
    const rows: WaitingRow[] = [];
    for (const t of [...tasks].sort(byPriorityThenId)) {
      if (t.state !== 'waiting' || claimed.has(t.id)) continue;
      rows.push({
        ...taskRow(t),
        waits: open
          .filter((w) => w.taskId === t.id)
          .sort((a, b) => a.until.localeCompare(b.until))
          .map((w) => ({ kind: w.kind, label: w.label, until: w.until, escalateAfter: w.escalateAfter })),
      });
    }
    waiting = list(rows, limit);
  }

  const decisions = data.thread
    ? list(
        data.thread
          .filter((e) => e.kind === 'decision' && e.by !== 'user' && inWindow(e.at) && ms(e.at) <= atMs)
          .sort((a, b) => ms(b.at) - ms(a.at) || b.seq - a.seq)
          .map((e) => threadRow(e, titles)),
        limit,
      )
    : undefined;

  let problems: AwayDoc['problems'];
  if (data.health === null) problems = null;
  else if (data.health) {
    const rows: ProblemRow[] = [];
    for (const m of Object.values(data.health.modules)) for (const s of m.signals) if (s.level === 'yellow' || s.level === 'red') rows.push({ id: s.id, module: s.module, level: s.level, value: s.value, unit: s.unit, note: s.note, reasons: s.reasons });
    rows.sort((a, b) => (a.level === b.level ? 0 : a.level === 'red' ? -1 : 1) || a.id.localeCompare(b.id));
    problems = list(rows, limit);
  }

  const machines = buildMachines(data, opts.at, limit);
  return {
    schema: 'kim.report.away/1',
    at: opts.at,
    partial: data.failures.length > 0,
    warnings: [...data.failures, ...notes],
    since,
    ...(decisions ? { decisions } : {}),
    ...(done ? { done } : {}),
    owner,
    ...(running ? { running } : {}),
    ...(stalled ? { stalled } : {}),
    ...(waiting ? { waiting } : {}),
    ...(machines ? { machines } : {}),
    ...(problems !== undefined ? { problems } : {}),
  };
}

/** 0 complete, 2 partial. (1 is a failure: nothing is printed but the error.) */
export function reportExitCode(doc: { partial: boolean }): 0 | 2 {
  return doc.partial ? 2 : 0;
}

// ---- --since ---------------------------------------------------------------------------------------------------------------

/**
 * The start of the away window from `--since`: an ISO time with a zone, a date (local midnight), or a local time of day
 * (`7`, `07`, `07:30`) that means the most recent such time that is not after `now`. Returns an ISO time, or a string starting with "error:".
 */
export function parseReportSince(text: string, now: Date): string | { error: string } {
  const s = text.trim();
  const bad = { error: '--since needs an ISO time with a zone (2029-06-02T10:00:00Z), a date (2029-06-02) or a local time of day (7, 07:30)' };
  const tod = /^(\d{1,2})(?::(\d{2}))?$/.exec(s);
  if (tod) {
    const h = Number(tod[1]);
    const m = Number(tod[2] ?? '0');
    if (h > 23 || m > 59) return bad;
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
    if (today.getTime() <= now.getTime()) return today.toISOString();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, h, m, 0, 0).toISOString();
  }
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  let at: string | null = null;
  if (date) {
    const [y, mo, d] = [Number(date[1]), Number(date[2]), Number(date[3])];
    const local = new Date(y, mo - 1, d, 0, 0, 0, 0);
    // The engine rolls Feb 30 over to March: refuse a date that does not read back the same.
    at = local.getFullYear() === y && local.getMonth() === mo - 1 && local.getDate() === d ? local.toISOString() : null;
  } else at = parseSince(s);
  if (at === null) return bad;
  if (ms(at) > now.getTime()) return { error: '--since is in the future' };
  return at;
}

// ---- text ------------------------------------------------------------------------------------------------------------------

const taskLine = (t: TaskRow): string => `${formatTaskId(t.id)} (${t.state}, ${t.priority}) ${oneLine(t.title, 70)}`;

/** The rows of a list, then "and N more". An absent list says it could not be read. */
function listLines<T>(label: string, l: List<T> | undefined, fmt: (r: T) => string, indent: string): string[] {
  if (!l) return [`${indent}${label}: not read (see warnings)`];
  if (l.total === 0) return [`${indent}${label}: none`];
  const out = [`${indent}${label} (${l.total}):`, ...l.rows.map((r) => `${indent}  ${fmt(r)}`)];
  if (l.total > l.rows.length) out.push(`${indent}  and ${l.total - l.rows.length} more`);
  return out;
}

const head = (doc: DocCommon, title: string): string[] => {
  const out = [`${title} at ${doc.at}`];
  if (doc.partial) out.push('PARTIAL: some sources could not be read; what they would show is left out, not empty.');
  for (const w of doc.warnings) out.push(`warning: ${w.source}: ${oneLine(w.message, 200)}`);
  return out;
};

const askLine = (a: AskRow): string => `${a.new ? '[new] ' : ''}${a.askId} ${a.kind} - ${oneLine(a.title, 50)}: ${oneLine(a.question, 90)}${a.options.length ? ` [${a.options.map((o) => oneLine(o, 20)).join(' | ')}]` : ''}`;
const submitLine = (s: SubmitRow): string => `${s.new ? '[new] ' : ''}${s.ref} (${formatTaskId(s.taskId)}) ${oneLine(s.description, 90)}`;

/** The line of a change list and, under it, its card. */
const submitBlock = (s: SubmitRow): string => (s.card ? [submitLine(s), ...renderOwnerCard(s.card, '    ')].join('\n  ') : submitLine(s));

/** The line of a question and, under it, its owner card: the rows the owner needs to act (the web draws the same rows). */
const askBlock = (a: AskRow): string => (a.card ? [askLine(a), ...renderOwnerCard(a.card, '    ')].join('\n  ') : askLine(a));

function ownerLines(o: OwnerTurn): string[] {
  return [
    'Waits on the owner',
    ...listLines('change lists to submit', o.submit, submitBlock, '  '),
    ...listLines('to decide', o.decide, askBlock, '  '),
    ...listLines('to do', o.act, askBlock, '  '),
    ...listLines('to review', o.review, askBlock, '  '),
  ];
}

export function machineLines(machines: MachineState[] | undefined): string[] {
  if (!machines) return ['Machines: not read (see warnings)'];
  const out = ['Machines (memory: not measured)'];
  if (machines.length === 0) out.push('  none');
  for (const m of machines) {
    out.push(`  ${m.id}`);
    if (!m.disks) out.push('    disk: not measured');
    for (const d of m.disks ?? []) out.push(`    disk ${d.drive}: ${d.freeGiB === null ? 'unknown' : `${Math.round(d.freeGiB * 10) / 10} GiB free`} (${d.level}${d.sampledAt ? `, sampled ${d.sampledAt}` : ''})${d.level === 'unknown' && d.note ? ` - ${oneLine(d.note, 160)}` : ''}`);
    for (const r of m.resources.rows) {
      const probe = r.observedAt === null ? 'not observed' : r.available === null ? 'unknown' : r.available ? 'free' : `busy${r.busyReason ? `: ${oneLine(r.busyReason, 60)}` : ''}`;
      // The probe says whether the thing can be used now; a granted lease says it is in use by a holder. Both are shown, the lease first: a leased resource is never "free".
      const heldBy = r.heldBy ?? [];
      const by = heldBy.length > 0 ? `held by ${heldBy.map((h) => oneLine(h, 40)).join(', ')}` : '';
      const state = by === '' ? probe : probe === 'free' || probe === 'unknown' || probe === 'not observed' ? by : `${by} (${probe})`;
      out.push(`    ${r.id} (${r.kind}): ${r.present === false && by === '' ? 'absent' : state}`);
    }
    if (m.held.rows.some((h) => h.overdue)) out.push('    an OVERDUE lease is ended by the manager only when its resource reclaim mode is on; the owner or a coordinator ends it now: kim grant release <lease id> --as-owner --reason "<why>"');
    out.push(...listLines('held', m.held, (h) => `${h.leaseId} ${h.resourceId} by ${h.holder}${h.title ? ` - ${oneLine(h.title, 50)}` : ''}${h.worker ? ` - worked by ${h.worker.kind === 'kimbiseo' ? 'KimBiseo' : oneLine(h.worker.actor, 24)}` : ''}${h.orphaned ? ' ORPHANED (its run is not live)' : ''}${h.liveness === 'gone' ? ' PROCESS GONE' : h.liveness === 'idle' ? ' IDLE' : ''}${h.overdue ? ` OVERDUE since ${h.dueAt}` : h.dueAt ? ` until ${h.dueAt}` : ''}`, '    '));
    out.push(...listLines('queued', m.queued, (q) => `${q.leaseId} ${q.resourceId} by ${q.holder}${q.title ? ` - ${oneLine(q.title, 50)}` : ''}, asked ${q.requestedAt}${q.blockedReason ? `, ${q.blockedReason}` : ''}${q.etaMin !== null ? `, eta ${q.etaMin} min` : ''} (not approved)`, '    '));
  }
  return out;
}

export function renderProgress(doc: ProgressDoc): string[] {
  const out = head(doc, 'Progress report');
  out.push('', ...overviewLines(doc), '');
  if (!doc.projects) out.push('Projects: not read (see warnings)');
  else {
    out.push(`Projects (${doc.projects.rows.length} of ${doc.projects.total})`);
    if (doc.projects.total === 0) out.push('  none active');
    for (const p of doc.projects.rows) {
      out.push(`  ${p.id} ${oneLine(p.title, 60)}${p.milestones ? `  milestones ${p.milestones.done}/${p.milestones.total}` : ''}`);
      const ms_ = (label: string, m: MilestoneRef | null | undefined): string => `    ${label}: ${m ? `${m.id} ${oneLine(m.title, 60)} (${m.status})` : 'none'}`;
      if (p.current !== undefined) out.push(ms_('now', p.current), ms_('next', p.next));
      out.push(...listLines('running', p.running, taskLine, '    '));
      out.push(...listLines('candidates', p.candidates, taskLine, '    '));
      out.push(
        ...listLines(
          'blocked',
          p.blocked,
          (b) => `${taskLine(b)} - ${b.why === 'owner' ? `waits on the owner (${b.askKind})` : oneLine(b.text, 120)}`,
          '    ',
        ),
      );
      out.push(...listLines('recent', p.recent, (e) => `${e.at} ${e.kind} by ${e.by} on ${formatTaskId(e.taskId)}: ${oneLine(e.text, 80)}`, '    '));
    }
    if (doc.projects.total > doc.projects.rows.length) out.push(`  and ${doc.projects.total - doc.projects.rows.length} more projects`);
  }
  if (doc.projectProgress) {
    out.push('', `All projects (${doc.projectProgress.total})`);
    for (const p of doc.projectProgress.rows) {
      const c = p.counts;
      out.push(`  ${p.rank === null ? '-' : p.rank}  ${p.id ?? '(no project)'} [${p.status}] ${oneLine(p.title, 60)} - ${p.group}; milestones ${p.milestones.done}/${p.milestones.total}${p.current ? `; now: ${oneLine(p.current.title, 50)}` : ''}; backlog ${c.backlog}, ready ${c.ready}, running ${c.running}, waiting ${c.waiting}, held ${c.held}, done ${c.done}`);
      for (const t of p.top.rows) out.push(`      ${formatTaskId(t.taskId)} ${oneLine(t.title, 70)} - ${t.stateLabel}`);
      if (p.top.total > p.top.rows.length) out.push(`      and ${p.top.total - p.top.rows.length} more tasks that are not done`);
    }
  }
  out.push('', ...machineLines(doc.machines));
  return out;
}

export function renderAway(doc: AwayDoc): string[] {
  const out = head(doc, 'Away report');
  out.push(`Window starts ${doc.since.at} (${doc.since.basis === 'option' ? 'from --since' : doc.since.basis === 'last-input' ? 'the last input of the owner' : 'fallback: 24 hours'})`, '');
  out.push('Decided for the owner', ...listLines('decisions', doc.decisions, (e) => `${e.at} by ${e.by} on ${formatTaskId(e.taskId)} (${oneLine(e.title, 40)}): ${oneLine(e.text, 100)}`, '  '), '');
  out.push('Finished', ...listLines('done', doc.done, (d) => `${taskLine(d)} at ${d.doneAt} by ${d.actor} (${d.rule})${d.result ? `: ${oneLine(d.result.text, 80)}` : ''}`, '  '), '');
  out.push(...ownerLines(doc.owner), '');
  out.push('Running', ...listLines('running', doc.running, (r) => `${taskLine(r)}${r.startedAt ? `, started ${r.startedAt}${r.startedInWindow ? ' (in the window)' : ''}` : ''}`, '  '), '');
  out.push(
    'Stalled',
    ...listLines(
      'stalled',
      doc.stalled,
      (s) => {
        switch (s.reason) {
          case 'no-run':
            return `${taskLine(s)} - running with no run`;
          case 'silent':
            return `${taskLine(s)} - no entry or transition for ${s.silentMin} min`;
          case 'held':
            return `${taskLine(s)} - held${s.heldFrom ? ` from ${s.heldFrom}` : ''}${s.heldAt ? ` at ${s.heldAt}` : ''}${s.note ? `: ${oneLine(s.note, 80)}` : ''}`;
          default:
            return `inconsistency ${s.row}${s.taskId ? ` task ${formatTaskId(s.taskId)}` : s.assignmentId ? ` assignment ${s.assignmentId}` : ''}${s.runId ? ` run ${s.runId}` : ''} for ${s.ageSec}s`;
        }
      },
      '  ',
    ),
    '',
  );
  out.push('Waiting', ...listLines('waiting', doc.waiting, (w) => `${taskLine(w)}${w.waits.length ? ` - ${w.waits.map((x) => `${x.kind} ${oneLine(x.label, 40)} until ${x.until}`).join('; ')}` : ''}`, '  '), '');
  out.push(...machineLines(doc.machines), '');
  out.push('Problems');
  if (doc.problems === null) out.push('  not available without a server');
  else out.push(...listLines('signals', doc.problems, (p) => `${p.level} ${p.id}${p.value !== null ? ` = ${Math.round(p.value * 100) / 100} ${p.unit}` : ''}${p.reasons.length ? ` (${p.reasons.length} reason${p.reasons.length === 1 ? '' : 's'}; kim health --why ${p.id})` : ''}`, '  '));
  return out;
}

// ---- the documents, as one call ---------------------------------------------------------------------------------------------

/** An ISO-8601 time with a zone that is a real calendar time (the engine would roll Feb 30 or 24:00 over silently). */
export function parseSince(s: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(s);
  if (!m || !Number.isFinite(Date.parse(s))) return null;
  const [y, mo, d, h, mi, sec, oh, om] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0', m[7] ?? '0', m[8] ?? '0'].map(Number) as [number, number, number, number, number, number, number, number];
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (mo < 1 || mo > 12 || d < 1 || d > days || h > 23 || mi > 59 || sec > 59 || oh > 23 || om > 59) return null;
  return new Date(Date.parse(s)).toISOString();
}

/** The progress document: what `kim report progress --json` prints and what the server query `server.reportProgress` answers. */
export async function progressDocument(src: ReportSource, o: { at: string; limit?: number; projects?: number }): Promise<ProgressDoc> {
  return buildProgress(await collectProgress(src, { at: o.at }), { at: o.at, ...(o.limit ? { limit: o.limit } : {}), ...(o.projects ? { projects: o.projects } : {}) });
}

/** The away document: what `kim report away --json` prints and what `server.reportAway` answers. `since` is an ISO time, or null for the last input of the owner. */
export async function awayDocument(src: ReportSource, o: { at: string; since?: string | null; limit?: number }): Promise<AwayDoc> {
  return buildAway(await collectAway(src, { at: o.at, since: o.since ?? null }), { at: o.at, ...(o.limit ? { limit: o.limit } : {}) });
}
export { occupancyOf } from './occupancy.js';
export type { Liveness, OccupancyInput, OccupancyPhase, OccupancyRow } from './occupancy.js';
