import { describe, expect, it } from 'vitest';
import { countPlan, missingProjects, parseProjectsFile, planProjects } from '../src/import-projects.js';

// The projects file of an import (roadmap MG5, finding B1): the strict reader and the plan. Pure functions, no ledger.

const file = (projects: unknown, over: Record<string, unknown> = {}) => ({ schema: 'kimbiseo.import-projects', version: 1, projects, ...over });

describe('parseProjectsFile', () => {
  it('reads the projects in file order', () => {
    const r = parseProjectsFile(file([{ id: 'P-2', title: 'Two', status: 'active' }, { id: 'P-1', title: 'One', status: 'retired' }]));
    expect(r).toEqual({ ok: true, projects: [{ id: 'P-2', title: 'Two', status: 'active' }, { id: 'P-1', title: 'One', status: 'retired' }] });
  });

  it('accepts the status done', () => {
    expect(parseProjectsFile(file([{ id: 'P-1', title: 'One', status: 'done' }]))).toEqual({ ok: true, projects: [{ id: 'P-1', title: 'One', status: 'done' }] });
  });

  it('accepts an empty list', () => {
    expect(parseProjectsFile(file([]))).toEqual({ ok: true, projects: [] });
  });

  it.each([
    ['not an object', [], /must be a JSON object/],
    ['wrong schema', file([], { schema: 'kimbiseo.import-exceptions' }), /schema must be kimbiseo.import-projects/],
    ['wrong version', file([], { version: 2 }), /version 1/],
    ['unknown top key', file([], { extra: 1 }), /unknown key extra/],
    ['projects not a list', file({}), /projects: must be a list/],
    ['entry not an object', file(['P-1']), /projects\[0\]: must be an object/],
    ['unknown entry key', file([{ id: 'P-1', title: 'One', status: 'active', goal: {} }]), /projects\[0\]: unknown key goal/],
    ['empty id', file([{ id: '', title: 'One', status: 'active' }]), /projects\[0\].id/],
    ['missing title', file([{ id: 'P-1', status: 'active' }]), /projects\[0\].title/],
    ['status outside the list', file([{ id: 'P-1', title: 'One', status: 'finished' }]), /projects\[0\].status: must be one of planned, active, parked, retired, done/],
    ['duplicate id', file([{ id: 'P-1', title: 'One', status: 'active' }, { id: 'P-1', title: 'Again', status: 'parked' }]), /projects\[1\].id: P-1 is listed twice/],
  ])('refuses %s', (_name, doc, message) => {
    const r = parseProjectsFile(doc);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(message);
  });
});

describe('planProjects', () => {
  const projects = [
    { id: 'P-1', title: 'One', status: 'active' as const },
    { id: 'P-2', title: 'Two', status: 'parked' as const },
    { id: 'P-3', title: 'Three', status: 'retired' as const },
  ];

  it('creates what is missing, leaves an equal project alone and reports a differing one without changing it', () => {
    const plan = planProjects(projects, [
      { id: 'P-2', title: 'Two', status: 'parked' },
      { id: 'P-3', title: 'Three renamed', status: 'active' },
      { id: 'P-9', title: 'Only here', status: 'active' },
    ]);
    expect(plan).toEqual([
      { id: 'P-1', action: 'create', title: 'One', status: 'active' },
      { id: 'P-2', action: 'unchanged' },
      { id: 'P-3', action: 'differs', file: { title: 'Three', status: 'retired' }, here: { title: 'Three renamed', status: 'active' } },
    ]);
    expect(countPlan(plan)).toEqual({ create: 1, unchanged: 1, differs: 1 });
  });

  it('a second plan after the creates has nothing to create', () => {
    const first = planProjects(projects, []);
    expect(countPlan(first)).toEqual({ create: 3, unchanged: 0, differs: 0 });
    const after = first.flatMap((x) => (x.action === 'create' ? [{ id: x.id, title: x.title, status: x.status }] : []));
    expect(countPlan(planProjects(projects, after))).toEqual({ create: 0, unchanged: 3, differs: 0 });
  });

  it('is pure: the same input gives the same plan and the inputs are not changed', () => {
    const existing = [{ id: 'P-2', title: 'Two', status: 'active' }];
    const copy = JSON.parse(JSON.stringify({ projects, existing })) as unknown;
    expect(planProjects(projects, existing)).toEqual(planProjects(projects, existing));
    expect({ projects, existing }).toEqual(copy);
  });
});

describe('missingProjects', () => {
  it('names each project a task names that is neither in the file nor here, once and sorted; a task with no project needs none', () => {
    expect(missingProjects(['P-3', null, 'P-1', 'P-3', 'P-2', 'P-9'], ['P-1'], ['P-2'])).toEqual(['P-3', 'P-9']);
    expect(missingProjects([null, 'P-1'], ['P-1'], [])).toEqual([]);
  });
});
