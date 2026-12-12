import type { MilestoneView, ProjectView, TaskView } from '@kimbiseo/contracts';

// `kim roadmap show`: the projects of the ledger, their milestones, and the tasks linked to each milestone. Pure: the command reads
// ledger.projects, ledger.milestones and ledger.find (queries that exist for the CLI anyway) and this file shapes the answer. The web page
// reads the same three queries and shows the same facts.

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
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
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
    return { id: p.id, title: p.title, status: p.status, goal, milestones: rows, unassigned: countOf(mine.filter((t) => t.milestone === null || !owned.has(t.milestone))), tasks: countOf(mine) };
  });
}

const countText = (c: TaskCounts): string => {
  if (c.total === 0) return 'no tasks';
  const parts = TASK_STATES.filter((s) => (c.byState[s] ?? 0) > 0).map((s) => `${c.byState[s]} ${s}`);
  return `${c.total} task(s): ${parts.join(', ')}`;
};

/** The text of `kim roadmap show`: per project a header, its goal text, then one block per milestone. */
export function roadmapLines(rows: readonly ProjectRow[]): string[] {
  if (rows.length === 0) return ['no project'];
  const out: string[] = [];
  for (const p of rows) {
    out.push(`${p.id} [${p.status}] ${p.title} (${p.milestones.length} milestone(s); ${countText(p.tasks)})`);
    if (p.goal !== '') for (const l of p.goal.split('\n')) out.push(`  ${l}`);
    for (const m of p.milestones) {
      out.push(`  ${m.order}. [${m.status}] ${m.title} (${m.id}; ${countText(m.tasks)})`);
      if (m.goal !== '') out.push(`       goal: ${m.goal}`);
      if (m.deliverable !== '') out.push(`       deliverable: ${m.deliverable}`);
      if (m.success !== '') out.push(`       success: ${m.success}`);
      if (m.dependsOn.length > 0) out.push(`       depends on: ${m.dependsOn.join(', ')}`);
    }
    if (p.unassigned.total > 0 && p.milestones.length > 0) out.push(`  without a milestone: ${countText(p.unassigned)}`);
  }
  return out;
}
