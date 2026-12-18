import { describe, expect, it } from 'vitest';
import { applyGoalChange, arrangeList, buildList, buildRoadmap, FIND_LIMIT, listLines, planMilestoneAdd, roadmapLines } from '../src/roadmap.js';
import type { ListOptions } from '../src/roadmap.js';

const project = (id: string, goalText = ''): never => ({ id, title: `T ${id}`, status: 'active', goal: goalText ? { text: goalText } : {}, settings: {} }) as never;
const ms = (id: string, projectId: string, order: number, goal: Record<string, unknown>, status = 'pending', dependsOn: string[] = []): never => ({ id, projectId, order, status, goal, dependsOn, spec: null, specRev: 0, specState: 'none', pin: null, importedBy: null }) as never;

describe('buildRoadmap', () => {
  it('orders milestones, reads goal keys, counts linked tasks by state and keeps the rest as unassigned', () => {
    const rows = buildRoadmap(
      [project('P-1', 'goal: x\nresult: y')],
      new Map([['P-1', [ms('P-1/M2', 'P-1', 2, { title: 'Second' }), ms('P-1/M1', 'P-1', 1, { title: 'First', goal: 'g', deliverable: 'd', success: 's' }, 'active')]]]),
      new Map([['P-1', [{ state: 'done', milestone: 'P-1/M1' }, { state: 'ready', milestone: 'P-1/M1' }, { state: 'running', milestone: null }, { state: 'held', milestone: 'P-1/GONE' }] as never]]),
    );
    expect(rows).toHaveLength(1);
    const p = rows[0]!;
    expect(p.milestones.map((m) => m.id)).toEqual(['P-1/M1', 'P-1/M2']);
    expect(p.milestones[0]).toMatchObject({ title: 'First', goal: 'g', deliverable: 'd', success: 's', status: 'active', tasks: { total: 2, open: 1, done: 1, byState: { done: 1, ready: 1 } } });
    expect(p.milestones[1]!.tasks.total).toBe(0);
    expect(p.unassigned.total).toBe(2);
    expect(p.tasks.total).toBe(4);
  });

  it('a milestone without a title shows its id; goal is free JSON of any shape', () => {
    const rows = buildRoadmap([project('P-2')], new Map([['P-2', [ms('P-2/M1', 'P-2', 1, { title: 5, goal: ['not text'] })]]]), new Map());
    expect(rows[0]!.milestones[0]).toMatchObject({ title: 'P-2/M1', goal: '' });
  });

  it('prints one block per milestone, with the fields it has', () => {
    const rows = buildRoadmap([project('P-1', 'line one')], new Map([['P-1', [ms('P-1/M1', 'P-1', 1, { title: 'First', success: 's' }, 'done', ['P-1/M0'])]]]), new Map([['P-1', [{ state: 'done', milestone: 'P-1/M1' }] as never]]));
    const text = roadmapLines(rows).join('\n');
    expect(text).toContain('P-1 [active] T P-1 (1 milestone(s); 1 task(s): 1 done)');
    expect(text).toContain('  line one');
    expect(text).toContain('1. [done] First (P-1/M1; 1 task(s): 1 done)');
    expect(text).toContain('success: s');
    expect(text).toContain('depends on: P-1/M0');
    expect(text).not.toContain('deliverable');
    expect(roadmapLines([])).toEqual(['no project']);
  });

  it('indents a multi-line goal under its label and notes a project that hit the query limit', () => {
    const many = Array.from({ length: FIND_LIMIT }, () => ({ state: 'done', milestone: null }));
    const rows = buildRoadmap([project('P-3')], new Map([['P-3', [ms('P-3/M1', 'P-3', 1, { goal: 'a\nb' })]]]), new Map([['P-3', many as never]]));
    expect(rows[0]!.truncated).toBe(true);
    const text = roadmapLines(rows).join('\n');
    expect(text).toContain('goal: a\n         b');
    expect(text).toContain('note: the project has 1000 or more tasks');
  });
});

describe('the list (roadmap-view.md)', () => {
  const proj = (id: string, status: string, goal: Record<string, unknown>): never => ({ id, title: `T ${id}`, status, goal, settings: {} }) as never;
  const mm = (id: string, projectId: string, order: number, status: string, title?: string): never => ({ id, projectId, order, status, goal: title ? { title } : {}, dependsOn: [], spec: null, specRev: 0, specState: 'none', pin: null, importedBy: null }) as never;
  const rows = buildList(
    [
      proj('a', 'active', { group: 'Work', tags: ['x', 'y'], order: 5 }),
      proj('b', 'planned', { track: 'team', order: 2 }),
      proj('c', 'active', { track: 'personal' }),
      proj('d', 'retired', { group: 'Work', order: 1 }),
      proj('e', 'active', { group: ' ', tags: ['x', 3, ''], order: 'no' }),
    ],
    new Map([['a', [mm('a/1', 'a', 1, 'done'), mm('a/2', 'a', 2, 'active', 'Two'), mm('a/3', 'a', 3, 'dropped'), mm('a/4', 'a', 4, 'pending')]]]),
    [{ project: 'a', state: 'ready', n: 1 }, { project: 'a', state: 'held', n: 1 }, { project: 'a', state: 'done', n: 1 }, { project: 'a', state: 'running', n: 1 }, { project: null, state: 'ready', n: 4 }],
  );
  const opt = (o: Partial<ListOptions> = {}): ListOptions => ({ groupBy: 'group', sort: 'rank', status: [], all: false, ...o });

  it('builds a row: effective group (group, else track, else -), tags that are text, rank, progress without dropped, current milestone, open tasks', () => {
    expect(rows.map((r) => [r.id, r.group, r.rank, r.tags])).toEqual([['a', 'Work', 5, ['x', 'y']], ['b', 'team', 2, []], ['c', 'personal', null, []], ['d', 'Work', 1, []], ['e', '-', null, ['x']]]);
    expect(rows[0]).toMatchObject({ done: 1, total: 3, current: 'Two', openTasks: 2 });
    expect(rows[1]).toMatchObject({ done: 0, total: 0, current: null, openTasks: 0 });
  });

  it('hides ended projects unless all or named, orders groups by their best rank with - last, and ties by id', () => {
    const a = arrangeList(rows, opt());
    expect(a.groups.map((g) => g.name)).toEqual(['team', 'Work', 'personal', '-']);
    expect(a.hidden).toBe(1);
    expect(a.shown).toBe(4);
    expect(arrangeList(rows, opt({ all: true })).groups.find((g) => g.name === 'Work')!.rows.map((r) => r.id)).toEqual(['d', 'a']);
    expect(arrangeList(rows, opt({ status: ['retired'] })).groups.map((g) => g.name)).toEqual(['Work']);
  });

  it('groups by tag (a project under each tag, none under -), by status or not at all, and filters by group, tag and words', () => {
    expect(arrangeList(rows, opt({ groupBy: 'tag' })).groups.map((g) => [g.name, g.rows.map((r) => r.id)])).toEqual([['x', ['a', 'e']], ['y', ['a']], ['-', ['b', 'c']]]);
    expect(arrangeList(rows, opt({ groupBy: 'status' })).groups.map((g) => g.name).sort()).toEqual(['active', 'planned']);
    expect(arrangeList(rows, opt({ groupBy: 'none' })).groups).toHaveLength(1);
    expect(arrangeList(rows, opt({ group: 'Work' })).shown).toBe(1);
    expect(arrangeList(rows, opt({ tag: 'y' })).groups[0]!.rows[0]!.id).toBe('a');
    expect(arrangeList(rows, opt({ search: 'two' })).groups[0]!.rows[0]!.id).toBe('a');
    expect(arrangeList(rows, opt({ search: 'zzz' })).shown).toBe(0);
  });

  it('sorts by title, progress or open tasks inside a group, ranked projects before unranked', () => {
    expect(arrangeList(rows, opt({ groupBy: 'none', sort: 'rank' })).groups[0]!.rows.map((r) => r.id)).toEqual(['b', 'a', 'c', 'e']);
    expect(arrangeList(rows, opt({ groupBy: 'none', sort: 'tasks' })).groups[0]!.rows[0]!.id).toBe('a');
    expect(arrangeList(rows, opt({ groupBy: 'none', sort: 'progress' })).groups[0]!.rows[0]!.id).toBe('a');
    expect(arrangeList(rows, opt({ groupBy: 'none', sort: 'title' })).groups[0]!.rows.map((r) => r.id)).toEqual(['a', 'b', 'c', 'e']);
  });

  it('lines: a heading per group, one line per project, and a hint about hidden ones', () => {
    const lines = listLines(arrangeList(rows, opt()), opt());
    expect(lines[0]).toBe('team (1)');
    expect(lines).toContain('   5  a  [active]  T a  1/3  now: Two  2 open  #x #y');
    expect(lines.at(-1)).toBe('4 project(s), 1 ended hidden (--all shows them); kim roadmap show <id> opens one');
    expect(listLines(arrangeList([], opt()), opt())).toEqual(['no project']);
  });
});

describe('applyGoalChange', () => {
  it('changes only the three keys, keeps the rest, and refuses values that break the table', () => {
    const g = { text: 'goal', track: 'team', order: 3 };
    expect(applyGoalChange(g, { group: 'G', addTags: ['a', 'a', 'b'], rank: 1 })).toEqual({ goal: { text: 'goal', track: 'team', order: 1, group: 'G', tags: ['a', 'b'] } });
    expect(applyGoalChange({ ...g, group: 'G', tags: ['a', 'b'] }, { group: null, removeTags: ['a', 'b'], rank: null })).toEqual({ goal: { text: 'goal', track: 'team' } });
    expect(applyGoalChange(g, { group: '  ' })).toHaveProperty('error');
    expect(applyGoalChange(g, { group: 'x'.repeat(41) })).toHaveProperty('error');
    expect(applyGoalChange(g, { addTags: ['x'.repeat(31)] })).toHaveProperty('error');
    expect(applyGoalChange(g, { addTags: Array.from({ length: 11 }, (_, i) => `t${i}`) })).toHaveProperty('error');
    expect(applyGoalChange(g, { rank: 1.5 })).toHaveProperty('error');
    expect(applyGoalChange(g, { group: '-' })).toHaveProperty('error');
    expect(applyGoalChange(g, { addTags: [' - '] })).toHaveProperty('error');
    expect(applyGoalChange(g, { group: ' Work ' })).toEqual({ goal: { ...g, group: 'Work' } });
    expect(applyGoalChange({ ...g, tags: ['x'] }, { addTags: ['x'], removeTags: [' x '] })).toEqual({ goal: g });
    expect(g).toEqual({ text: 'goal', track: 'team', order: 3 });
  });
});

describe('planMilestoneAdd: a stop in the middle of an insert (#2089)', () => {
  const ms = (ids: string[]): any[] => ids.map((id, i) => ({ id: `p/${id}`, projectId: 'p', order: i + 1, status: 'pending', goal: { title: id }, dependsOn: [], importedBy: null }));
  const spec = { projectId: 'p', id: 'p/NEW', after: 'p/B', status: 'pending' as const, dependsOn: [], goal: { title: 'n', goal: 'g', deliverable: 'd', success: 's' } };
  const seq = (rows: any[]) => [...rows].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)).map((m) => m.id.slice(2));
  const apply = (rows: any[], puts: any[]) => {
    const out = rows.map((r) => ({ ...r }));
    for (const p of puts) {
      const at = out.find((r) => r.id === p.id);
      if (at) at.order = p.order;
      else out.push({ id: p.id, projectId: 'p', order: p.order, status: p.status, goal: p.goal, dependsOn: p.dependsOn, importedBy: null });
    }
    return out;
  };

  it('stopping after any number of writes never reorders or duplicates the existing milestones; repeating the command finishes the insert after the anchor', () => {
    const start = ms(['A', 'B', 'C', 'D', 'E']);
    const plan = planMilestoneAdd(start, spec);
    if (!('puts' in plan)) throw new Error('no plan');
    expect(plan.puts.map((p) => p.id)).toEqual(['p/E', 'p/D', 'p/C', 'p/NEW']);
    for (let k = 0; k < plan.puts.length; k++) {
      const stopped = apply(start, plan.puts.slice(0, k));
      // the existing milestones keep their relative order and no order is used twice
      expect(seq(stopped.filter((m) => m.id !== 'p/NEW')), `after ${k} writes`).toEqual(['A', 'B', 'C', 'D', 'E']);
      expect(new Set(stopped.map((m) => m.order)).size, `unique after ${k}`).toBe(stopped.length);
      // the repeat completes it
      const again = planMilestoneAdd(stopped, spec);
      if (!('puts' in again)) throw new Error('no second plan');
      expect(seq(apply(stopped, again.puts)), `finished after ${k}`).toEqual(['A', 'B', 'NEW', 'C', 'D', 'E']);
    }
  });
  it('a milestone with the imported mark keeps it when it is moved', () => {
    const rows = ms(['A', 'B', 'C']);
    rows[2].importedBy = 'import:roadmap';
    const plan = planMilestoneAdd(rows, spec);
    if (!('puts' in plan)) throw new Error('no plan');
    expect(plan.puts.find((p) => p.id === 'p/C')?.origin).toBe('import:roadmap');
    expect(plan.puts.find((p) => p.id === 'p/NEW')?.origin).toBeNull();
  });
});
