import { client, compareTaskIds, contractMajors, dispatcherContract, formatTaskId, healthContract, ledgerContract, resourcesContract } from '@kimbiseo/contracts';
import type { AskView, ContractClient, HealthReport, HealthScoreSignal, LeaseView, MilestoneView, ProjectView, ResourceView, TaskView, ThreadView, Transport, TransitionRow, WaitView } from '@kimbiseo/contracts';
import type { Backend } from './backend.js';
import { parseSince } from './export-since.js';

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
  ledger: Pick<LedgerClient, 'projects' | 'milestones' | 'find' | 'asks' | 'submitRequests' | 'waits' | 'transitions' | 'thread' | 'threadSince' | 'inbox'>;
  resources: Pick<ContractClient<typeof resourcesContract>, 'resources' | 'leases'>;
  dispatcher: Pick<ContractClient<typeof dispatcherContract>, 'status'>;
  /** Only with a server: the health report is measured by the running server. */
  health?: Pick<ContractClient<typeof healthContract>, 'report'>;
}

/** The queries of a backend (a running server over its socket, or a host started in this process). */
export function sourceFromBackend(b: Pick<Backend, 'ledger' | 'resources' | 'dispatcher'>, health?: ReportSource['health']): ReportSource {
  return { ledger: b.ledger, resources: b.resources, dispatcher: b.dispatcher, ...(health ? { health } : {}) };
}

/** A transport for the web entrance: POST /api/<module>/v<major>/<op> with the owner token. */
function httpTransport(url: string, token: string): Transport {
  const majors = contractMajors([ledgerContract, resourcesContract, dispatcherContract, healthContract]);
  return {
    async call(module, op, req) {
      const major = majors(module);
      if (major === undefined) throw new Error(`no contract for module ${module}`);
      const res = await fetch(new URL(`/api/${encodeURIComponent(module)}/v${major}/${encodeURIComponent(op)}`, url), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(req ?? {}),
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; res?: unknown; error?: { message?: string } } | null;
      if (!res.ok || body === null || body.ok === false || !('res' in body)) throw new Error(body?.error?.message ?? `the call failed with HTTP ${res.status}`);
      return body.res;
    },
  };
}

/** The queries through the web entrance (`--http <url>`, the owner token in KIM_HTTP_TOKEN). The health report is read there too. */
export function sourceFromHttp(url: string, token: string): ReportSource {
  const t = httpTransport(url, token);
  return {
    ledger: client(ledgerContract, t),
    resources: client(resourcesContract, t),
    dispatcher: client(dispatcherContract, t),
    health: client(healthContract, t),
  };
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
  ({ why: 'owner'; askId: string; askKind: string } | { why: 'wait'; label: string; until: string } | { why: 'held'; heldFrom: string | null; holdUntil: string | null });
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
export interface SubmitRow {
  ref: string;
  description: string;
  taskId: string;
  title: string;
  registeredAt: string;
  new?: boolean;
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
}
/** Each category is absent when its source could not be read. */
export interface OwnerTurn {
  submit?: List<SubmitRow>;
  decide?: List<AskRow>;
  act?: List<AskRow>;
  review?: List<AskRow>;
}
export interface MachineState {
  id: string;
  resources: List<{ id: string; kind: string; present: boolean | null; available: boolean | null; busyReason: string | null; observedAt: string | null }>;
  held: List<{ leaseId: string; resourceId: string; holder: string; taskId: string | null; title: string | null; grantedAt: string | null; expiresAt: string | null; overdue: boolean }>;
  queued: List<{ leaseId: string; resourceId: string; holder: string; taskId: string | null; title: string | null; requestedAt: string; blockedReason: string | null; etaMin: number | null }>;
}

interface DocCommon {
  at: string;
  partial: boolean;
  warnings: Warning[];
}
export interface ProgressDoc extends DocCommon {
  schema: 'kim.report.progress/1';
  projects?: List<ProjectProgress>;
  owner: OwnerTurn;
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
  resources?: ResourceView[];
  /** Leases in `granted` and in `requested`. */
  leases?: LeaseView[];
}
export interface ProgressData extends BaseData {
  /** Thread entries of the last 24 hours. */
  thread?: ThreadView[];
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
  const res = await attempt(failures, 'resources', async () => ({
    resources: await src.resources.resources({}),
    leases: [...(await src.resources.leases({ state: 'granted' })), ...(await src.resources.leases({ state: 'requested' }))],
  }));
  return {
    ...(t ? { tasks: t.tasks } : {}),
    ...(pm ? { projects: pm.projects, milestones: pm.milestones } : {}),
    ...(waits ? { waits } : {}),
    ...(asks ? { asks } : {}),
    ...(submits ? { submits } : {}),
    ...(res ? { resources: res.resources, leases: res.leases } : {}),
    doneCutAt: t?.doneCutAt ?? null,
  };
}

export async function collectProgress(src: ReportSource, opts: { at: string }): Promise<ProgressData> {
  const failures: Warning[] = [];
  const { doneCutAt, ...base } = await collectBase(src, failures);
  void doneCutAt; // only the away window needs it
  const thread = await readThread(src, failures, iso(ms(opts.at) - DAY));
  return { ...base, failures, notes: [], ...(thread ? { thread } : {}) };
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
  return { ...base, failures, notes, lastInput, optionSince, ...(thread ? { thread } : {}), ...(dispatcher ? { dispatcher } : {}), ...(health !== undefined ? { health } : {}), ...(details ? { details } : {}) };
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
const goalTitle = (goal: Record<string, unknown>, fallback: string): string => (typeof goal.title === 'string' && goal.title !== '' ? goal.title : fallback);
const milestoneRef = (m: MilestoneView): MilestoneRef => ({ id: m.id, order: m.order, title: goalTitle(m.goal, m.id), status: m.status });
const threadRow = (e: ThreadView, titles: Map<string, string>): ThreadRow => ({ taskId: e.taskId, title: titles.get(e.taskId) ?? formatTaskId(e.taskId), at: e.at, by: e.by, kind: e.kind, text: oneLine(e.text, 160) });

function warnings(data: BaseData): Warning[] {
  return [...data.failures, ...data.notes];
}

/** The owner turn of 2.2. `isNew` marks the rows that appeared in the away window. */
function buildOwner(data: BaseData, limit: number, isNew: ((time: string) => boolean) | null): OwnerTurn {
  const out: OwnerTurn = {};
  const tasks = data.tasks;
  const titleOf = new Map((tasks ?? []).map((t) => [t.id, t.title]));
  const priorityOf = new Map((tasks ?? []).map((t) => [t.id, t.priority]));
  const mark = <R extends { new?: boolean }>(row: R, time: string): R => (isNew ? { ...row, new: isNew(time) } : row);

  if (data.submits && tasks) {
    const rows = [...data.submits].sort((a, b) => (priorityOf.get(b.taskId) ?? 0) - (priorityOf.get(a.taskId) ?? 0) || a.registeredAt.localeCompare(b.registeredAt) || a.ref.localeCompare(b.ref));
    out.submit = list(rows.map((s) => mark<SubmitRow>({ ref: s.ref, description: s.description, taskId: s.taskId, title: titleOf.get(s.taskId) ?? formatTaskId(s.taskId), registeredAt: s.registeredAt }, s.registeredAt)), limit);
  }
  if (data.asks && tasks) {
    // Without the milestones (their source failed) a milestone question shows its owner id and has priority 0.
    const ms_ = new Map((data.milestones ?? []).map((m) => [m.id, m]));
    // A question of a milestone takes the highest priority of the milestone's tasks.
    const milestonePriority = (id: string): number => !data.milestones ? 0 : tasks.filter((t) => t.milestone === id).reduce((m, t) => Math.max(m, t.priority), 0);
    const prepared = data.asks
      .filter((a) => a.status === 'open')
      .map((a) => {
        const own = a.ownerKind === 'milestone' && a.ownerId !== null;
        const title = own ? goalTitle(ms_.get(a.ownerId as string)?.goal ?? {}, a.ownerId as string) : a.taskId ? (titleOf.get(a.taskId) ?? formatTaskId(a.taskId)) : a.subject;
        const priority = own ? milestonePriority(a.ownerId as string) : a.taskId ? (priorityOf.get(a.taskId) ?? 0) : 0;
        const row = mark<AskRow>({ askId: a.id, taskId: a.taskId, ownerKind: a.ownerKind ?? null, ownerId: a.ownerId ?? null, title, kind: a.kind, question: a.question, options: a.options, createdAt: a.createdAt }, a.createdAt);
        return { row, priority };
      })
      .sort((a, b) => b.priority - a.priority || a.row.createdAt.localeCompare(b.row.createdAt) || a.row.askId.localeCompare(b.row.askId));
    const of = (kinds: string[]): List<AskRow> =>
      list(
        prepared.filter((p) => kinds.includes(p.row.kind)).map((p) => p.row),
        limit,
      );
    out.decide = of(['direction', 'decision', 'spec_gap']);
    out.act = of(['user_action']);
    out.review = of(['result_review']);
  }
  return out;
}

function buildMachines(data: BaseData, at: string, limit: number): MachineState[] | undefined {
  if (!data.resources || !data.leases) return undefined;
  const titleOf = new Map((data.tasks ?? []).map((t) => [t.id, t.title]));
  const prefix = (id: string): string => id.split('.')[0] ?? id;
  const machineOf = new Map(data.resources.map((r) => [r.id, r.machine ?? prefix(r.id)]));
  const groups = new Map<string, { res: ResourceView[]; held: LeaseView[]; queued: LeaseView[] }>();
  const group = (id: string) => {
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { res: [], held: [], queued: [] }));
    return g;
  };
  for (const r of data.resources) group(machineOf.get(r.id) as string).res.push(r);
  for (const l of data.leases) {
    const g = group(machineOf.get(l.resourceId) ?? prefix(l.resourceId));
    if (l.state === 'granted') g.held.push(l);
    else if (l.state === 'requested') g.queued.push(l);
  }
  const atMs = ms(at);
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, g]) => ({
      id,
      resources: { total: g.res.length, rows: g.res.sort((a, b) => a.id.localeCompare(b.id)).map((r) => ({ id: r.id, kind: r.kind, present: r.present, available: r.available, busyReason: r.busyReason, observedAt: r.observedAt })) },
      held: list(
        g.held
          .sort((a, b) => (a.grantedAt ?? '').localeCompare(b.grantedAt ?? '') || a.id.localeCompare(b.id))
          .map((l) => ({
            leaseId: l.id,
            resourceId: l.resourceId,
            holder: l.holder,
            taskId: l.taskId,
            title: l.taskId ? (titleOf.get(l.taskId) ?? null) : null,
            grantedAt: l.grantedAt,
            expiresAt: l.expiresAt,
            overdue: l.expiresAt !== null && ms(l.expiresAt) < atMs,
          })),
        limit,
      ),
      queued: list(
        g.queued
          .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt) || a.id.localeCompare(b.id))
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
      else if (t.state === 'waiting' && wait) blocked.push({ ...base, why: 'wait', label: wait.label, until: wait.until });
      else if (t.state === 'held') blocked.push({ ...base, why: 'held', heldFrom: t.heldFrom, holdUntil: t.holdUntil });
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

export function buildProgress(data: ProgressData, opts: ProgressOpts): ProgressDoc {
  const pl = opts.limit ?? 2;
  const ol = opts.limit ?? 5;
  const projects = buildProjects(data, opts.at, opts.projects ?? 5, pl);
  const machines = buildMachines(data, opts.at, ol);
  return {
    schema: 'kim.report.progress/1',
    at: opts.at,
    partial: data.failures.length > 0,
    warnings: warnings(data),
    ...(projects ? { projects } : {}),
    owner: buildOwner(data, ol, null),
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

function ownerLines(o: OwnerTurn): string[] {
  return [
    'Waits on the owner',
    ...listLines('change lists to submit', o.submit, submitLine, '  '),
    ...listLines('to decide', o.decide, askLine, '  '),
    ...listLines('to do', o.act, askLine, '  '),
    ...listLines('to review', o.review, askLine, '  '),
  ];
}

function machineLines(machines: MachineState[] | undefined): string[] {
  if (!machines) return ['Machines: not read (see warnings)'];
  const out = ['Machines (disk and memory: not measured)'];
  if (machines.length === 0) out.push('  none');
  for (const m of machines) {
    out.push(`  ${m.id}`);
    for (const r of m.resources.rows) {
      const state = r.observedAt === null ? 'not observed' : r.available === null ? 'unknown' : r.available ? 'free' : `busy${r.busyReason ? `: ${oneLine(r.busyReason, 60)}` : ''}`;
      out.push(`    ${r.id} (${r.kind}): ${r.present === false ? 'absent' : state}`);
    }
    out.push(...listLines('held', m.held, (h) => `${h.leaseId} ${h.resourceId} by ${h.holder}${h.title ? ` - ${oneLine(h.title, 50)}` : ''}${h.overdue ? ` OVERDUE since ${h.expiresAt}` : h.expiresAt ? ` until ${h.expiresAt}` : ''}`, '    '));
    out.push(...listLines('queued', m.queued, (q) => `${q.leaseId} ${q.resourceId} by ${q.holder}${q.title ? ` - ${oneLine(q.title, 50)}` : ''}, asked ${q.requestedAt}${q.blockedReason ? `, ${q.blockedReason}` : ''}${q.etaMin !== null ? `, eta ${q.etaMin} min` : ''} (not approved)`, '    '));
  }
  return out;
}

export function renderProgress(doc: ProgressDoc): string[] {
  const out = head(doc, 'Progress report');
  out.push('');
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
          (b) => `${taskLine(b)} - ${b.why === 'owner' ? `waits on the owner (${b.askKind})` : b.why === 'wait' ? `waits for ${oneLine(b.label, 50)} until ${b.until}` : `held${b.holdUntil ? ` until ${b.holdUntil}` : ''}`}`,
          '    ',
        ),
      );
      out.push(...listLines('recent', p.recent, (e) => `${e.at} ${e.kind} by ${e.by} on ${formatTaskId(e.taskId)}: ${oneLine(e.text, 80)}`, '    '));
    }
    if (doc.projects.total > doc.projects.rows.length) out.push(`  and ${doc.projects.total - doc.projects.rows.length} more projects`);
  }
  out.push('', ...ownerLines(doc.owner), '', ...machineLines(doc.machines));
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
