import type { MilestoneView, ProjectView, TaskView } from '@kimbiseo/contracts';

// `kim roadmap show`: the projects of the ledger, their milestones, and the tasks linked to each milestone. Pure: the command reads
// ledger.projects, ledger.milestones and ledger.counts (queries that exist for the CLI anyway) and this file shapes the answer. The web page
// reads the same three queries and shows the same facts.

/** The most tasks one `ledger.find` returns; a project with this many tasks may have more, and its counts then cover the most recently changed ones only. */
export const FIND_LIMIT = 1000;
export const TASK_STATES = ['backlog', 'ready', 'running', 'waiting', 'held', 'done'] as const;

export interface TaskCounts {
  total: number;
  open: number;
  done: number;
  byState: Record<string, number>;
}
export interface MilestoneRow {
  id: string;
  order: number;
  status: string;
  title: string;
  goal: string;
  deliverable: string;
  success: string;
  dependsOn: string[];
  tasks: TaskCounts;
}
export interface ProjectRow {
  id: string;
  title: string;
  status: string;
  goal: string;
  /** The effective group, the tags and the rank of the list (roadmap-view.md 1). */
  group: string;
  tags: string[];
  rank: number | null;
  milestones: MilestoneRow[];
  /** The tasks of the project that no milestone owns. */
  unassigned: TaskCounts;
  tasks: TaskCounts;
  /** True when the project has as many tasks as one query returns: the counts may miss older ones. */
  truncated: boolean;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);

/** The effective group, tags and rank of a project (roadmap-view.md 1). */
function attrsOf(p: ProjectView): { group: string; tags: string[]; rank: number | null } {
  const g = (p.goal ?? {}) as Record<string, unknown>;
  return { group: text(g.group).trim() || text(g.track).trim() || '-', tags: strings(g.tags), rank: typeof g.order === 'number' && Number.isInteger(g.order) ? g.order : null };
}

const countOf = (tasks: readonly Pick<TaskView, 'state'>[]): TaskCounts => {
  const byState: Record<string, number> = {};
  for (const t of tasks) byState[t.state] = (byState[t.state] ?? 0) + 1;
  const done = byState.done ?? 0;
  return { total: tasks.length, open: tasks.length - done, done, byState };
};

/** Projects (in the given order) with their milestones by `order`, each with the counts of the tasks that name it. */
export function buildRoadmap(
  projects: readonly ProjectView[],
  milestones: ReadonlyMap<string, readonly MilestoneView[]>,
  tasks: ReadonlyMap<string, readonly Pick<TaskView, 'state' | 'milestone'>[]>,
): ProjectRow[] {
  return projects.map((p) => {
    const mine = tasks.get(p.id) ?? [];
    const rows = [...(milestones.get(p.id) ?? [])]
      .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((m): MilestoneRow => {
        const g = (m.goal ?? {}) as Record<string, unknown>;
        return {
          id: m.id,
          order: m.order,
          status: m.status,
          title: text(g.title) || m.id,
          goal: text(g.goal),
          deliverable: text(g.deliverable),
          success: text(g.success),
          dependsOn: m.dependsOn,
          tasks: countOf(mine.filter((t) => t.milestone === m.id)),
        };
      });
    const owned = new Set(rows.map((r) => r.id));
    const goal = text(((p.goal ?? {}) as Record<string, unknown>).text);
    const attrs = attrsOf(p);
    return { id: p.id, title: p.title, status: p.status, goal, ...attrs, milestones: rows, unassigned: countOf(mine.filter((t) => t.milestone === null || !owned.has(t.milestone))), tasks: countOf(mine), truncated: mine.length >= FIND_LIMIT };
  });
}

const statesText = (c: TaskCounts): string => TASK_STATES.filter((s) => (c.byState[s] ?? 0) > 0).map((s) => `${c.byState[s]} ${s}`).join(', ');
const countText = (c: TaskCounts): string => (c.total === 0 ? 'no tasks' : `${c.total} task(s): ${statesText(c)}`);
/** A value that may have several lines, printed under a label with the continuation lines indented. */
const field = (label: string, v: string): string => `       ${label}: ${v.split('\n').join('\n         ')}`;

/** The text of `kim roadmap show`: per project a header, its goal text, then one block per milestone. */
export function roadmapLines(rows: readonly ProjectRow[]): string[] {
  if (rows.length === 0) return ['no project'];
  const out: string[] = [];
  for (const p of rows) {
    out.push(`${p.id} [${p.status}] ${p.title} (${p.milestones.length} milestone(s); ${countText(p.tasks)})`);
    if (p.truncated) out.push(`  note: the project has ${FIND_LIMIT} or more tasks; the counts cover the ${FIND_LIMIT} most recently changed`);
    out.push(`  group: ${p.group}; tags: ${p.tags.join(', ') || '-'}; rank: ${p.rank ?? '-'}`);
    if (p.goal !== '') for (const l of p.goal.split('\n')) out.push(`  ${l}`);
    for (const m of p.milestones) {
      out.push(`  ${m.order}. [${m.status}] ${m.title} (${m.id}; ${countText(m.tasks)})`);
      if (m.goal !== '') out.push(field('goal', m.goal));
      if (m.deliverable !== '') out.push(field('deliverable', m.deliverable));
      if (m.success !== '') out.push(field('success', m.success));
      if (m.dependsOn.length > 0) out.push(`       depends on: ${m.dependsOn.join(', ')}`);
    }
    if (p.unassigned.total > 0 && p.milestones.length > 0) out.push(`  without a milestone: ${countText(p.unassigned)}`);
  }
  return out;
}

// ---- the list (docs/architecture/roadmap-view.md) ------------------------------------------------------------

export const OPEN_TASK_STATES = ['backlog', 'ready', 'running', 'waiting'] as const;
export const ENDED_STATUSES = ['retired', 'done'] as const;

export interface ListRow {
  id: string;
  title: string;
  status: string;
  /** The effective group: `goal.group`, else the imported `goal.track`, else `-`. */
  group: string;
  tags: string[];
  /** `goal.order`: the owner's position among the roadmaps, smaller first; null when none. */
  rank: number | null;
  done: number;
  total: number;
  /** The title of the first milestone by order that is pending or active, or null. */
  current: string | null;
  openTasks: number;
}

/** One row per project: what the list shows. `counts` is the answer of `ledger.counts` (a row per project and state); only the open states are counted. */
export function buildList(
  projects: readonly ProjectView[],
  milestones: ReadonlyMap<string, readonly MilestoneView[]>,
  counts: readonly { project: string | null; state: string; n: number }[],
): ListRow[] {
  const open = new Map<string, number>();
  for (const c of counts) if (c.project !== null && (OPEN_TASK_STATES as readonly string[]).includes(c.state)) open.set(c.project, (open.get(c.project) ?? 0) + c.n);
  return projects.map((p) => {
    const attrs = attrsOf(p);
    const ms = [...(milestones.get(p.id) ?? [])].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const live = ms.filter((m) => m.status !== 'dropped');
    const cur = ms.find((m) => m.status === 'pending' || m.status === 'active');
    const curGoal = (cur?.goal ?? {}) as Record<string, unknown>;
    return {
      id: p.id,
      title: p.title,
      status: p.status,
      ...attrs,
      done: live.filter((m) => m.status === 'done').length,
      total: live.length,
      current: cur ? text(curGoal.title) || cur.id : null,
      openTasks: open.get(p.id) ?? 0,
    };
  });
}

export const LIST_SORT_KEYS = ['rank', 'title', 'progress', 'tasks'] as const;
export const GROUP_BY_KEYS = ['group', 'tag', 'status', 'none'] as const;
export type ListSort = (typeof LIST_SORT_KEYS)[number];
export type GroupBy = (typeof GROUP_BY_KEYS)[number];

export interface ListOptions {
  groupBy: GroupBy;
  sort: ListSort;
  /** Statuses to show; empty: every status except the ended ones, unless `all`. */
  status: string[];
  all: boolean;
  group?: string;
  tag?: string;
  search?: string;
}

export interface ListGroup {
  name: string;
  rows: ListRow[];
}

const byRank = (a: ListRow, b: ListRow): number => (a.rank === null ? (b.rank === null ? 0 : 1) : b.rank === null ? -1 : a.rank - b.rank) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const progress = (r: ListRow): number => (r.total === 0 ? -1 : r.done / r.total);

/** Filters, sorts and groups the list. Groups are ordered by the smallest rank they hold (then name); the group `-` is last. `hidden` counts the ended projects left out. */
export function arrangeList(rows: readonly ListRow[], o: ListOptions): { groups: ListGroup[]; shown: number; hidden: number } {
  const words = (o.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const wantStatus = o.status.length > 0 ? new Set(o.status) : null;
  let hidden = 0;
  const kept = rows.filter((r) => {
    if (wantStatus ? !wantStatus.has(r.status) : !o.all && (ENDED_STATUSES as readonly string[]).includes(r.status)) {
      if (!wantStatus && (ENDED_STATUSES as readonly string[]).includes(r.status)) hidden++;
      return false;
    }
    if (o.group !== undefined && r.group !== o.group) return false;
    if (o.tag !== undefined && !r.tags.includes(o.tag)) return false;
    const hay = `${r.id} ${r.title} ${r.group} ${r.tags.join(' ')} ${r.current ?? ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const cmp = (a: ListRow, b: ListRow): number => {
    const c = o.sort === 'title' ? a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true }) : o.sort === 'progress' ? progress(b) - progress(a) : o.sort === 'tasks' ? b.openTasks - a.openTasks : 0;
    return c !== 0 ? c : byRank(a, b);
  };
  const sorted = [...kept].sort(cmp);
  const keyOf = (r: ListRow): string[] => (o.groupBy === 'group' ? [r.group] : o.groupBy === 'status' ? [r.status] : o.groupBy === 'tag' ? (r.tags.length > 0 ? r.tags : ['-']) : ['']);
  const map = new Map<string, ListRow[]>();
  for (const r of sorted) for (const k of keyOf(r)) (map.get(k) ?? map.set(k, []).get(k)!).push(r);
  const best = (rs: ListRow[]): number => Math.min(...rs.map((r) => r.rank ?? Number.MAX_SAFE_INTEGER));
  const groups = [...map.entries()]
    .map(([name, rs]) => ({ name, rows: rs }))
    .sort((a, b) => (a.name === '-' ? 1 : b.name === '-' ? -1 : best(a.rows) - best(b.rows) || a.name.localeCompare(b.name)));
  return { groups, shown: kept.length, hidden };
}

/** The text of `kim roadmap`: a heading per group, one line per project. */
export function listLines(a: { groups: ListGroup[]; shown: number; hidden: number }, o: Pick<ListOptions, 'groupBy'>): string[] {
  if (a.shown === 0) return [a.hidden > 0 ? `no project shown (${a.hidden} ended hidden; --all shows them)` : 'no project'];
  const out: string[] = [];
  for (const g of a.groups) {
    if (o.groupBy !== 'none') out.push(`${g.name} (${g.rows.length})`);
    for (const r of g.rows) {
      const progressText = r.total === 0 ? 'no milestones' : `${r.done}/${r.total}`;
      out.push(`${o.groupBy === 'none' ? '' : '  '}${r.rank === null ? '-' : String(r.rank).padStart(2)}  ${r.id}  [${r.status}]  ${r.title}  ${progressText}${r.current ? `  now: ${r.current}` : ''}${r.openTasks > 0 ? `  ${r.openTasks} open` : ''}${r.tags.length > 0 ? `  #${r.tags.join(' #')}` : ''}`);
    }
  }
  out.push(`${a.shown} project(s)${a.hidden > 0 ? `, ${a.hidden} ended hidden (--all shows them)` : ''}; kim roadmap show <id> opens one`);
  return out;
}

/** The change `kim project set` makes to a project's `goal` (roadmap-view.md 2): only the three keys, every other key untouched; null on a value that breaks the table. */
export interface GoalChange {
  group?: string | null;
  addTags?: string[];
  removeTags?: string[];
  rank?: number | null;
}
export function applyGoalChange(goal: Record<string, unknown>, c: GoalChange): { goal: Record<string, unknown> } | { error: string } {
  const next: Record<string, unknown> = { ...goal };
  if (c.group !== undefined) {
    const group = c.group === null ? null : c.group.trim();
    if (group === null) delete next.group;
    else if (group === '' || group === '-' || group.length > 40) return { error: '--group needs 1 to 40 characters, not "-" (or none)' };
    else next.group = group;
  }
  if (c.addTags !== undefined || c.removeTags !== undefined) {
    let tags = strings(next.tags);
    for (const raw of c.addTags ?? []) {
      const t = raw.trim();
      if (t === '' || t === '-' || t.length > 30) return { error: 'a tag needs 1 to 30 characters, not "-"' };
      if (!tags.includes(t)) tags.push(t);
    }
    const drop = (c.removeTags ?? []).map((t) => t.trim());
    tags = tags.filter((t) => !drop.includes(t));
    if (tags.length > 10) return { error: 'a project has at most 10 tags' };
    if (tags.length === 0) delete next.tags;
    else next.tags = tags;
  }
  if (c.rank !== undefined) {
    if (c.rank === null) delete next.order;
    else if (!Number.isInteger(c.rank)) return { error: '--rank needs a whole number (or none)' };
    else next.order = c.rank;
  }
  return { goal: next };
}

// ---- add a milestone (kim roadmap add-milestone) ---------------------------------------------------------------------

export interface NewMilestone {
  projectId: string;
  /** The full id, `<project>/<name>`. */
  id: string;
  /** Place it right after this milestone id; null: at the end. */
  after: string | null;
  status: 'pending' | 'active';
  dependsOn: string[];
  goal: { title: string; goal: string; deliverable: string; success: string };
}

export interface MilestonePut {
  id: string;
  order: number;
  status: MilestoneView['status'];
  goal: Record<string, unknown>;
  dependsOn: string[];
  /** The import mark to keep, so that moving a milestone down by one place does not end the import's hold on it. */
  origin: string | null;
}

/**
 * The writes that insert one milestone. The orders are plain integers, so a place in the middle moves every later milestone down by one: those writes come first, from
 * the last to the first (every prefix of the writes is a valid roadmap: the existing milestones keep their relative order and no order is used twice, at worst with a gap; repeating the command finishes the insert. Tested by stopping after every write), then the new one. A milestone that exists with the same content is not
 * written again (`unchanged`). Pure: it reads the milestones it is given.
 */
export function planMilestoneAdd(existing: readonly MilestoneView[], n: NewMilestone): { error: string } | { unchanged: true } | { puts: MilestonePut[] } {
  if (!n.id.startsWith(`${n.projectId}/`) || !/^[A-Za-z0-9._-]+$/.test(n.id.slice(n.projectId.length + 1))) return { error: `the id must be ${n.projectId}/<name> with letters, digits, dot, dash or underscore` };
  const mine = existing.filter((m) => m.projectId === n.projectId);
  const same = mine.find((m) => m.id === n.id);
  const goal = { title: n.goal.title, goal: n.goal.goal, deliverable: n.goal.deliverable, success: n.goal.success };
  if (same) return (['title', 'goal', 'deliverable', 'success'] as const).every((k) => (same.goal as Record<string, unknown>)[k] === goal[k]) && same.status === n.status && JSON.stringify(same.dependsOn) === JSON.stringify(n.dependsOn) ? { unchanged: true } : { error: `milestone ${n.id} exists with other content` };
  for (const d of n.dependsOn) if (!mine.some((m) => m.id === d)) return { error: `dependsOn names no milestone of ${n.projectId}: ${d}` };
  let order: number;
  let shift: MilestoneView[] = [];
  if (n.after === null) order = mine.reduce((m, x) => Math.max(m, x.order), 0) + 1;
  else {
    const anchor = mine.find((m) => m.id === n.after) ?? mine.find((m) => m.id === `${n.projectId}/${n.after}`);
    if (!anchor) return { error: `--after names no milestone of ${n.projectId}: ${n.after}` };
    order = anchor.order + 1;
    shift = mine.filter((m) => m.order >= order).sort((a, b) => b.order - a.order || b.id.localeCompare(a.id));
  }
  const puts: MilestonePut[] = shift.map((m) => ({ id: m.id, order: m.order + 1, status: m.status, goal: m.goal as Record<string, unknown>, dependsOn: m.dependsOn, origin: m.importedBy?.startsWith('import:') ? m.importedBy : null }));
  puts.push({ id: n.id, order, status: n.status, goal, dependsOn: n.dependsOn, origin: null });
  return { puts };
}
