import { describe, expect, it } from 'vitest';
import { buildRoadmap, FIND_LIMIT, roadmapLines } from '../src/roadmap.js';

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
