import type { MilestoneView, ProjectView, TaskView } from '@kimbiseo/contracts';

// `kim roadmap show`: the projects of the ledger, their milestones, and the tasks linked to each milestone. Pure: the command reads
// ledger.projects, ledger.milestones and ledger.find (queries that exist for the CLI anyway) and this file shapes the answer. The web page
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
  milestones: MilestoneRow[];
  /** The tasks of the project that no milestone owns. */
  unassigned: TaskCounts;
  tasks: TaskCounts;
  /** True when the project has as many tasks as one query returns: the counts may miss older ones. */
  truncated: boolean;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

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
    return { id: p.id, title: p.title, status: p.status, goal, milestones: rows, unassigned: countOf(mine.filter((t) => t.milestone === null || !owned.has(t.milestone))), tasks: countOf(mine), truncated: mine.length >= FIND_LIMIT };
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
