import { ACTION_KIND_NAMES, DEFAULT_OWNERS, compareTaskIds, goalTitle, hasMachineWord, tagsOfProject } from '@kimbiseo/contracts';
import type { ActionItem, ContractClient, LabelPart, LeaseView, MachineView, MilestoneView, OverviewSettings, OverviewSort, ProjectView, TaskView, ThreadView, ledgerContract, resourcesContract } from '@kimbiseo/contracts';
import type { Warning } from './index.js';

/**
 * `kim overview` and `server.overview` (docs/architecture/overview-page.md): what the owner decides, the active roadmaps with their current step, and who uses which
 * machine until when. One document, derived on every read; nothing is stored and nothing is answered here.
 *
 * With `company` only company work is in the document. The rule is one: a row is company work when its project is in a group that the installation names
 * (`overview.json`). A row whose project is not known is personal. A read that fails leaves its part without data (null), never empty.
 */

const PAGE = 1000;
const HOUR = 3_600_000;
/** How far back the threads are read for the newest entry of a roadmap, and after how long without one its work counts as quiet. */
export const ACTIVITY_DAYS = 7;
export const QUIET_HOURS = 24;
const ACTIVITY_PAGES = 20;
const OPEN_STATES = ['backlog', 'ready', 'running', 'waiting', 'held'] as const;

type LedgerClient = ContractClient<typeof ledgerContract>;
/** The reads of the overview; no command is among them. */
export interface OverviewSource {
  ledger: Pick<LedgerClient, 'todo' | 'projects' | 'milestones' | 'find' | 'get' | 'threadSince' | 'stateLabels'>;
  resources: Pick<ContractClient<typeof resourcesContract>, 'machines'>;
}

export interface OverviewOptions {
  at: string;
  /** Only company work. */
  company?: boolean;
  /** Which roadmap groups are company work and which are personal (`overview.json`); null: the installation does not say. */
  settings?: OverviewSettings | null;
  tag?: string | undefined;
  sort?: OverviewSort | undefined;
}

/** `plan`: approve a plan, nothing else is open in it. `values`: a plan that needs answers first. `result`: accept a result. `wait`: a task whose wait did not end as planned. */
export type FixedQuestion = 'plan' | 'values' | 'result' | 'wait';
export interface DecideRow {
  /** The item of `kim todo`; it is answered there. */
  id: string;
  kind: ActionItem['kind'];
  /** A question KimBiseo itself asks, always the same one: each surface has its own words for it. Null: somebody's own question, or no question. */
  fixed: FixedQuestion | null;
  /** What is decided: the sentence written for the owner, else the asker's own question; null for an item without such words. */
  question: string | null;
  title: string;
  taskId: string | null;
  project: { id: string; title: string } | null;
  since: string;
  dueAt: string | null;
  overdue: boolean;
}
export interface LatestEntry {
  taskId: string;
  title: string;
  at: string;
  /** The first line of the entry, cut to one short line. */
  line: string;
}
export interface StoppedTask {
  taskId: string;
  title: string;
  /** Why it stands still, as everywhere (`ledger.stateLabels`): the parts for a translated surface and the English text. Null: it could not be read, or it holds words of the machinery; the page of the task has it. */
  words: LabelPart | null;
  text: string | null;
}
export interface RoadmapLine {
  id: string;
  title: string;
  tags: string[];
  steps: { done: number; total: number };
  /** The first step that is not finished. */
  current: { id: string; title: string } | null;
  /** A task of it is being worked on by a run, or holds a machine whose time is not over. Null: the tasks could not be read. */
  running: boolean | null;
  /** The newest entry that a person or an agent wrote in a thread of its tasks in the last `ACTIVITY_DAYS`; null when there is none, or when the threads could not be read (`OneViewDoc.activityRead`). */
  latest: LatestEntry | null;
  /** Nothing runs and nobody wrote for `QUIET_HOURS`. Null: not known. */
  quiet: boolean | null;
  /** Its tasks that are held or waiting while nobody wrote in their threads for `QUIET_HOURS`. A held task that somebody writes about is worked on outside KimBiseo's runs. Null: not known. */
  stopped: StoppedTask[] | null;
  /** The last change of an open task of it; null when it has none or the tasks could not be read. */
  changedAt: string | null;
  /** Whose work it is, by its group. `unknown`: the installation names its group in no list. Null: the installation has no lists. */
  side: 'company' | 'personal' | 'unknown' | null;
}
export interface MachineUse {
  taskId: string | null;
  /** The title of the task; null when the reservation names none or the task is not known. */
  title: string | null;
  holder: string;
  resources: string[];
  /** The earliest end of its reservations; null when none was given. */
  until: string | null;
  overdue: boolean;
}
export interface MachineLine {
  id: string;
  uses: MachineUse[];
  /** Requests that wait. */
  waiting: number;
  /** The machine has a reservation or a request that this view leaves out. */
  more: boolean;
}
export interface OneViewDoc {
  schema: 'kim.overview/1';
  at: string;
  view: 'all' | 'company';
  /** False: only company work was asked for and the installation names no company group. Then no part has data. */
  ready: boolean;
  partial: boolean;
  warnings: Warning[];
  /** The view leaves rows out, because they are personal or their project is not known. No count is given. */
  rowsLeftOut: boolean;
  /** An active roadmap has a group that is in no list of the installation. The company view leaves it out; the whole view shows which one it is (`side`). */
  unknownRoadmaps: boolean;
  /** False: the threads could not be read, so no roadmap has its newest entry and no work is called stopped. */
  activityRead: boolean;
  /** What the overview does not show. */
  notShown: Array<'work-without-roadmap'>;
  /** null: not read. */
  decide: DecideRow[] | null;
  roadmaps: RoadmapLine[] | null;
  roadmapTags: string[];
  machines: MachineLine[] | null;
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
/** The group of a roadmap as `kim roadmap` shows it (roadmap-view.md 1). */
const groupOf = (p: ProjectView): string => {
  const g = (p.goal && typeof p.goal === 'object' ? p.goal : {}) as Record<string, unknown>;
  return text(g.group) || text(g.track);
};
/** Read from the properties of the question, never from its text (`words`: action-items.md 3.1). */
function fixedOf(i: ActionItem): FixedQuestion | null {
  if (i.origin.source !== 'ask') return null;
  if (i.kind === 'answer' && i.origin.options.includes('accept-recommended')) return 'plan';
  return i.origin.words === 'spec' ? 'values' : i.origin.words === 'review' ? 'result' : i.origin.words === 'wait' ? 'wait' : null;
}

/** The project a roadmap request changes: its target is a project or a step of one (`<project>/<step>`). */
const requestProject = (target: string): string => target.split('/')[0] as string;

function questionOf(i: ActionItem): string | null {
  const o = i.origin;
  if (o.source === 'ask') return i.brief?.brief?.state === 'ready' ? i.brief.brief.what : fixedOf(i) ? null : text(o.question) || null;
  if (o.source === 'decision') return text(o.question) || null;
  if (o.source === 'change') return text(o.description) || null;
  return null;
}

/** Decisions first, then what only the owner can do, then results to check; plans to approve last. */
const KIND_ORDER: ReadonlyArray<ActionItem['kind']> = ['decide', 'act', 'feedback', 'answer', 'review', 'submit', 'request', 'read', 'work'];
const rankOf = (r: DecideRow): number => {
  if (r.fixed === 'plan') return KIND_ORDER.length + ACTION_KIND_NAMES.length;
  const n = KIND_ORDER.indexOf(r.kind);
  return n < 0 ? KIND_ORDER.length : n;
};

export async function overviewDocument(src: OverviewSource, o: OverviewOptions): Promise<OneViewDoc> {
  const company = o.company === true;
  const settings = o.settings ?? null;
  const warnings: Warning[] = [];
  const doc = (d: Partial<OneViewDoc>): OneViewDoc => ({
    schema: 'kim.overview/1', at: o.at, view: company ? 'company' : 'all', ready: true, partial: warnings.length > 0, warnings, rowsLeftOut: false, unknownRoadmaps: false,
    activityRead: true, notShown: ['work-without-roadmap'], decide: null, roadmaps: null, roadmapTags: [], machines: null, ...d,
  });
  if (company && !settings) {
    warnings.push({ source: 'overview.json', message: 'no roadmap group is named as company work, so nothing can be shown' });
    return doc({ ready: false, partial: true });
  }
  /** One read; a failure is a warning. In the company view its own words are left out: they can name personal work. */
  const read = async <T>(source: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (e) {
      warnings.push({ source, message: company ? 'could not be read' : e instanceof Error ? e.message : String(e) });
      return undefined;
    }
  };
  const cut = (source: string, n: number, what: string): void => {
    // The number holds the personal rows too, so the company view does not give it.
    if (n >= PAGE) warnings.push({ source, message: company ? 'the list was too long to be read in full' : `${PAGE} or more ${what}` });
  };

  const atMs = Date.parse(o.at);
  const todo = await read('ledger.todo', () => src.ledger.todo({ actor: DEFAULT_OWNERS[0] as string, limit: PAGE }));
  cut('ledger.todo', todo?.length ?? 0, 'items wait for the owner');
  const machines = await read('resources.machines', () => src.resources.machines({}));
  cut('resources.machines', (machines ?? []).reduce((n, m) => n + m.held.length, 0), 'reservations');
  cut('resources.machines', (machines ?? []).reduce((n, m) => n + m.queued.length, 0), 'waiting requests');
  const open = await read('ledger.tasks', () => src.ledger.find({ states: [...OPEN_STATES], order: 'updated_desc', limit: PAGE, summary: true }));
  cut('ledger.tasks', open?.length ?? 0, 'tasks are open; the order of the roadmaps can be wrong');
  const taskOf = new Map((open ?? []).map((t) => [t.id, t]));
  // The task of a reservation can be done, or older than the open ones that were read.
  const leases = (machines ?? []).flatMap((m) => [...m.held, ...m.queued]);
  for (const id of new Set(leases.flatMap((l) => (l.taskId !== null && !taskOf.has(l.taskId) ? [l.taskId] : [])))) {
    const t = await read('ledger.tasks', () => src.ledger.get({ id }));
    if (t) taskOf.set(id, t);
  }
  const entries = await read('ledger.thread', () => newestEntries(src, new Date(atMs - ACTIVITY_DAYS * 24 * HOUR).toISOString()));
  for (const id of entries?.keys() ?? []) {
    if (taskOf.has(id)) continue; // a task that is done
    const t = await read('ledger.tasks', () => src.ledger.get({ id }));
    if (t) taskOf.set(id, t);
  }
  const still = entries && open ? open.filter((t) => t.project !== null && (t.state === 'held' || t.state === 'waiting') && !isFresh(entries.get(t.id)?.at, atMs)) : undefined;
  const labels = still?.length ? await read('ledger.stateLabels', () => src.ledger.stateLabels({ taskIds: still.map((t) => t.id) })) : [];
  const labelOf = new Map((labels ?? []).filter((l) => !hasMachineWord(l.text)).map((l) => [l.taskId, l]));
  const activity: Activity = {
    entries,
    stopped: still?.map((t) => ({ project: t.project as string, row: { taskId: t.id, title: t.title, words: labelOf.get(t.id)?.words ?? null, text: labelOf.get(t.id)?.text ?? null } })),
  };
  // The projects are read after the rows, so a row is judged by the group its project has now.
  const projects = await read('ledger.projects', () => src.ledger.projects({}));
  const projectOf = new Map((projects ?? []).map((p) => [p.id, p]));
  if (company && !projects) return doc({}); // nothing can be judged, so nothing is shown
  const sideOf = (p: ProjectView): RoadmapLine['side'] =>
    !settings ? null : settings.companyGroups.includes(groupOf(p)) ? 'company' : settings.personalGroups.includes(groupOf(p)) ? 'personal' : 'unknown';
  const mine = (projectId: string | null | undefined): boolean => {
    if (!company) return true;
    const p = projectId ? projectOf.get(projectId) : undefined;
    return p !== undefined && sideOf(p) === 'company';
  };
  const active = (projects ?? []).filter((p) => p.status === 'active' && mine(p.id));
  const steps = projects ? await read('ledger.milestones', async () => {
    const out = new Map<string, MilestoneView[]>();
    for (const p of active) out.set(p.id, await src.ledger.milestones({ projectId: p.id }));
    return out;
  }) : undefined;

  const keep = (i: ActionItem): boolean => mine(i.projectId) && (i.origin.source !== 'request' || mine(requestProject(i.origin.target)));
  const leaseIn = (l: LeaseView): boolean => mine(l.taskId === null ? null : taskOf.get(l.taskId)?.project);
  const tag = o.tag;
  const roadmaps = steps ? roadmapLines(active, sideOf, steps, open, machines, taskOf, activity, atMs, o.sort) : null;
  return doc({
    partial: warnings.length > 0, activityRead: entries !== undefined,
    rowsLeftOut: (todo ?? []).some((i) => !keep(i)) || leases.some((l) => !leaseIn(l)),
    unknownRoadmaps: (projects ?? []).some((p) => p.status === 'active' && sideOf(p) === 'unknown'),
    decide: todo ? decideRows(todo.filter(keep), projectOf, atMs) : null,
    roadmaps: tag ? roadmaps?.filter((r) => r.tags.includes(tag)) ?? null : roadmaps,
    roadmapTags: [...new Set(roadmaps?.flatMap((r) => r.tags))].sort((a, b) => a.localeCompare(b)),
    machines: machines ? machines.map((m) => machineLine(m, leaseIn, taskOf, atMs)) : null,
  });
}

function decideRows(items: readonly ActionItem[], projectOf: ReadonlyMap<string, ProjectView>, atMs: number): DecideRow[] {
  const nameOf = (id: string | null): DecideRow['project'] => (id === null ? null : { id, title: projectOf.get(id)?.title ?? id });
  const rows = items.map((i): DecideRow => {
    const request = i.origin.source === 'request' ? i.origin : null;
    const project = nameOf(request ? requestProject(request.target) : i.projectId);
    const title = request?.op === 'project.goal.set' ? project?.title ?? i.title : request?.targetTitle ?? request?.target ?? i.title;
    return {
      id: i.id, kind: i.kind, fixed: fixedOf(i), question: questionOf(i), title,
      taskId: i.taskId, project, since: i.since, dueAt: i.dueAt, overdue: i.dueAt !== null && Date.parse(i.dueAt) <= atMs,
    };
  });
  // The sort is stable: inside a kind the order of `kim todo` stays, with the overdue ones first.
  return rows.sort((a, b) => rankOf(a) - rankOf(b) || Number(b.overdue) - Number(a.overdue));
}

function roadmapLines(
  active: readonly ProjectView[], sideOf: (p: ProjectView) => RoadmapLine['side'], steps: ReadonlyMap<string, readonly MilestoneView[]>, open: readonly TaskView[] | undefined, machines: readonly MachineView[] | undefined,
  taskOf: ReadonlyMap<string, TaskView>, activity: Activity, atMs: number, sort: OverviewSort = 'activity',
): RoadmapLine[] {
  const latest = new Map<string, LatestEntry>();
  for (const [taskId, e] of activity.entries ?? []) {
    const t = taskOf.get(taskId);
    const seen = t?.project ? latest.get(t.project) : undefined;
    if (t?.project && (!seen || Date.parse(e.at) > Date.parse(seen.at))) latest.set(t.project, { taskId, title: t.title, at: e.at, line: firstLine(e.text) });
  }
  const running = new Set<string>();
  const changed = new Map<string, string>();
  for (const t of open ?? []) {
    if (!t.project) continue;
    if (t.state === 'running') running.add(t.project);
    const seen = changed.get(t.project);
    if (seen === undefined || Date.parse(t.updatedAt) > Date.parse(seen)) changed.set(t.project, t.updatedAt);
  }
  for (const l of (machines ?? []).flatMap((m) => m.held)) {
    const project = l.taskId === null ? null : taskOf.get(l.taskId)?.project;
    if (project && !isOver(l.dueAt, atMs)) running.add(project);
  }
  const rows = active.map((p): RoadmapLine => {
    const live = (steps.get(p.id) ?? []).filter((m) => m.status !== 'dropped').sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    const now = live.find((m) => m.status === 'pending' || m.status === 'active');
    const works = open ? running.has(p.id) : null;
    const newest = latest.get(p.id) ?? null;
    return {
      latest: newest, quiet: isFresh(newest?.at, atMs) || works === true ? false : activity.entries && open ? true : null,
      stopped: activity.stopped?.filter((s) => s.project === p.id).map((s) => s.row) ?? null,
      id: p.id, title: p.title, tags: tagsOfProject(p.goal), steps: { done: live.filter((m) => m.status === 'done').length, total: live.length }, current: now ? { id: now.id, title: goalTitle(now.goal, now.id) } : null,
      running: works, changedAt: changed.get(p.id) ?? null, side: sideOf(p),
    };
  });
  const when = (r: RoadmapLine): number => (r.latest ? Date.parse(r.latest.at) : 0);
  const byTag = new Map(rows.map((r) => [r.id, [...r.tags].sort((a, b) => a.localeCompare(b))[0]]));
  const sortTag = (a: RoadmapLine, b: RoadmapLine): number => {
    const first = byTag.get(a.id);
    const second = byTag.get(b.id);
    return first === undefined ? Number(second !== undefined) : second === undefined ? -1 : first.localeCompare(second);
  };
  const first = sort === 'tag' ? sortTag : sort === 'running' ? (a: RoadmapLine, b: RoadmapLine) => Number(b.running === true) - Number(a.running === true) : () => 0;
  return rows.sort((a, b) => first(a, b) || when(b) - when(a) || Number(b.running) - Number(a.running) || Date.parse(b.changedAt ?? '1970-01-01T00:00:00Z') - Date.parse(a.changedAt ?? '1970-01-01T00:00:00Z') || a.id.localeCompare(b.id));
}

interface Activity {
  /** The newest entry of each task; undefined: the threads could not be read. */
  entries: ReadonlyMap<string, ThreadView> | undefined;
  stopped: Array<{ project: string; row: StoppedTask }> | undefined;
}
/** Authors that are parts of KimBiseo: what they write is a record of the engine, not work. */
const ENGINE: ReadonlySet<string> = new Set(['dispatcher', 'audit', 'ledger', 'server', 'system']);
/** `system` and `note` entries are records of commands (a file attached, a field changed). */
const isWork = (e: ThreadView): boolean => e.kind !== 'system' && e.kind !== 'note' && !ENGINE.has(e.by);
async function newestEntries(src: OverviewSource, since: string): Promise<Map<string, ThreadView>> {
  const out = new Map<string, ThreadView>();
  let seq = 0;
  for (let page = 0; page < ACTIVITY_PAGES; page++) {
    const rows = await src.ledger.threadSince({ since, afterSeq: seq, limit: PAGE });
    for (const e of rows) {
      seq = Math.max(seq, e.seq);
      if (isWork(e)) out.set(e.taskId, e);
    }
    if (rows.length < PAGE) return out;
  }
  throw new Error(`more than ${ACTIVITY_PAGES * PAGE} thread entries since ${since}`);
}
const isFresh = (at: string | undefined, atMs: number): boolean => at !== undefined && atMs - Date.parse(at) < QUIET_HOURS * HOUR;
/** The first line with words, without the marks of a heading, a list or bold text. */
function firstLine(text: string): string {
  const line = text.split('\n').map((l) => l.replace(/^[\s#>*-]+/, '').replace(/\*\*/g, '').trim()).find((l) => l !== '') ?? '';
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

const isOver = (dueAt: string | null, atMs: number): boolean => dueAt !== null && Date.parse(dueAt) < atMs;

function machineLine(m: MachineView, leaseIn: (l: LeaseView) => boolean, taskOf: ReadonlyMap<string, TaskView>, atMs: number): MachineLine {
  const uses = new Map<string, MachineUse>();
  for (const l of m.held.filter(leaseIn)) {
    // A task and a holder are never taken for one, also when they have the same name; two holders for one task are two uses, each with its own end.
    const key = JSON.stringify([l.taskId, l.holder]);
    const u = uses.get(key);
    if (!u) {
      uses.set(key, { taskId: l.taskId, title: l.taskId === null ? null : (taskOf.get(l.taskId)?.title ?? null), holder: l.holder, resources: [l.resourceId], until: l.dueAt, overdue: isOver(l.dueAt, atMs) });
      continue;
    }
    u.resources.push(l.resourceId);
    u.overdue ||= isOver(l.dueAt, atMs);
    if (l.dueAt !== null && (u.until === null || Date.parse(l.dueAt) < Date.parse(u.until))) u.until = l.dueAt;
  }
  // A request for several resources waits with one lease for each; it is one request.
  const waiting = new Set(m.queued.filter(leaseIn).map((l) => l.requestKey)).size;
  const rows = [...uses.values()].sort((a, b) => compareTaskIds(a.taskId ?? '', b.taskId ?? '') || a.holder.localeCompare(b.holder));
  return { id: m.id, uses: rows, waiting, more: [...m.held, ...m.queued].some((l) => !leaseIn(l)) };
}

// ---- the text --------------------------------------------------------------------------------------------------------------

const NOT_READ = '  could not be read; see the warnings';
const FIXED_WORDS: Record<FixedQuestion, string> = { plan: 'plan to approve', values: 'plan that needs answers', result: 'result to accept', wait: 'a wait did not end as planned; what should happen' };
const KIND_WORDS: Record<ActionItem['kind'], string> = {
  decide: 'decision', answer: 'question', review: 'result to check', submit: 'change to submit', act: 'something to do by hand', read: 'notice', work: 'work', request: 'roadmap change to approve', feedback: 'documents to write about',
};
const NOT_SHOWN: Record<OneViewDoc['notShown'][number], string> = { 'work-without-roadmap': 'work without a roadmap' };

/** The text of `kim overview`: a rendering of the document; it reads nothing else. `time` writes a time for the reader. */
export function renderOneView(doc: OneViewDoc, time: (iso: string) => string = (iso) => iso, showTags = false): string[] {
  const out = [`Overview, ${time(doc.at)}${doc.view === 'company' ? ', company work only' : ''}`];
  if (!doc.ready) return [...out, 'Company work is not set up: name the roadmap groups in overview.json of the config folder. Nothing is shown.'];
  if (doc.partial) out.push('Something could not be read in full, so rows can be missing:', ...doc.warnings.map((w) => `  ${w.source}: ${w.message}`));
  if (doc.rowsLeftOut) out.push('Some rows are not shown: they are personal, or their roadmap is not known.');
  if (doc.unknownRoadmaps && doc.view === 'company') out.push('An active roadmap has a group that is not known to be company or personal work, so it is not shown. `kim overview` names it.');

  out.push('', `To decide${doc.decide ? `: ${doc.decide.length}` : ''}`);
  if (!doc.decide) out.push(NOT_READ);
  for (const r of doc.decide ?? []) {
    out.push(`  ${r.fixed ? FIXED_WORDS[r.fixed] : KIND_WORDS[r.kind]}: ${r.question ?? r.title}`);
    const roadmap = r.kind === 'request' && r.project && r.project.title !== r.title ? `${r.project.title}, ` : '';
    out.push(`    ${roadmap}${r.question ? `${r.title}${r.taskId ? ` (#${r.taskId})` : ''}, ` : r.taskId ? `#${r.taskId}, ` : ''}since ${time(r.since)}${r.dueAt ? `, due ${time(r.dueAt)}${r.overdue ? ' (overdue)' : ''}` : ''}; kim todo show ${r.id}`);
  }
  out.push('', `Active roadmaps${doc.roadmaps ? `: ${doc.roadmaps.length}` : ''}`);
  if (!doc.roadmaps) out.push(NOT_READ);
  for (const r of doc.roadmaps ?? []) {
    out.push(`  ${r.title} (${r.id})${r.running ? ', work is running' : ''}${r.side === 'unknown' ? ', group unknown' : ''}`, `    ${r.current ? `now: ${r.current.title}` : 'no open step'}; ${r.steps.done} of ${r.steps.total} steps done`);
    if (showTags && r.tags.length > 0) out.push(`    tags: ${r.tags.join(', ')}`);
    if (r.latest) out.push(`    newest entry ${time(r.latest.at)}, #${r.latest.taskId}: ${r.latest.line}`);
    else if (doc.activityRead) out.push(`    no entry in ${ACTIVITY_DAYS} days`);
    for (const s of r.stopped ?? []) out.push(`    stopped: ${s.title} (#${s.taskId}): ${s.text ?? 'see the task for the reason'}`);
  }
  out.push('', 'Machines');
  if (!doc.machines) out.push(NOT_READ);
  for (const m of doc.machines ?? []) {
    if (m.uses.length === 0) out.push(`  ${m.id}: ${m.more ? 'only reservations or requests that are not shown here' : 'no KimBiseo reservation'}`);
    for (const u of m.uses) {
      const who = u.taskId === null ? u.holder : `${u.title ?? 'task'} (#${u.taskId}), ${u.holder}`;
      out.push(`  ${m.id}: ${who}; ${u.resources.join(', ')}; ${u.until ? `until ${time(u.until)}${u.overdue ? ' (that time is over)' : ''}` : 'no end time was given'}`);
    }
    if (m.uses.length > 0 && m.more) out.push('    and more that is not shown here');
    if (m.waiting > 0) out.push(`    ${m.waiting} waiting`);
  }
  out.push('', `Not shown: ${doc.notShown.map((k) => NOT_SHOWN[k]).join(', ')}.`);
  return out;
}
