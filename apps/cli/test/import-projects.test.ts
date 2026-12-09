import { describe, expect, it } from 'vitest';
import { applyProjects, parseProjects, planProjects } from '../src/import-projects.js';

// The projects file of the import (roadmap MG5, B1): a strict reader and a plan that never touches a project that exists.

const doc = (projects: unknown, over: Record<string, unknown> = {}): unknown => ({ schema: 'kimbiseo.import-projects', version: 1, projects, ...over });
const p = (id: string, title = `T ${id}`, status = 'planned'): Record<string, unknown> => ({ id, title, status });

describe('parseProjects', () => {
  it('reads a valid file', () => {
    const r = parseProjects(doc([p('a', 'A', 'active'), p('b', 'B', 'retired')]));
    expect(r).toEqual({ ok: true, value: [{ id: 'a', title: 'A', status: 'active' }, { id: 'b', title: 'B', status: 'retired' }] });
  });

  it.each([
    ['not an object', [], /must be a JSON object/],
    ['wrong schema', doc([], { schema: 'x' }), /schema must be/],
    ['wrong version', doc([], { version: 2 }), /schema must be/],
    ['extra key', doc([], { extra: 1 }), /unknown key extra/],
    ['projects not a list', doc({}), /must be a list/],
    ['an entry that is not an object', doc(['a']), /projects\.0: must be an object/],
    ['an unknown key of an entry', doc([{ ...p('a'), goal: 'x' }]), /unknown key goal/],
    ['an empty id', doc([p('')]), /id must be a non-empty string/],
    ['an id with a leading space', doc([p(' a')]), /id must not start or end with a space/],
    ['a blank title', doc([p('a', '  ')]), /title must be a non-empty string/],
    ['an unknown status', doc([p('a', 'A', 'done')]), /status must be one of planned, active, parked, retired/],
    ['a missing status', doc([{ id: 'a', title: 'A' }]), /status must be one of/],
    ['a duplicate id', doc([p('a'), p('a')]), /id a appears twice/],
  ])('refuses %s', (_n, input, message) => {
    const r = parseProjects(input);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toMatch(message);
  });
});

describe('planProjects', () => {
  it('creates what is missing, leaves what exists, and lists a difference', () => {
    const entries = [
      { id: 'new', title: 'New', status: 'planned' as const },
      { id: 'same', title: 'Same', status: 'active' as const },
      { id: 'moved', title: 'Moved (file)', status: 'retired' as const },
    ];
    const here = [
      { id: 'same', title: 'Same', status: 'active' },
      { id: 'moved', title: 'Moved', status: 'active' },
    ];
    const plan = planProjects(entries, here);
    expect(plan.create.map((x) => x.id)).toEqual(['new']);
    expect(plan.existing).toEqual(['same', 'moved']);
    expect(plan.differs).toEqual([{ id: 'moved', title: { here: 'Moved', file: 'Moved (file)' }, status: { here: 'active', file: 'retired' } }]);
  });

  it('a second plan over the result of the first creates nothing', async () => {
    const entries = [{ id: 'a', title: 'A', status: 'parked' as const }];
    const store: Array<{ id: string; title: string; status: string }> = [];
    const b = { ledger: { putProject: async (r: { id: string; title: string; status: string }) => (store.push(r), { ok: true as const, id: r.id }) } };
    const first = await applyProjects(b as never, planProjects(entries, store));
    expect(first).toEqual({ created: 1, refused: [] });
    const second = planProjects(entries, store);
    expect(second.create).toEqual([]);
    expect(second.existing).toEqual(['a']);
  });

  it('a refusal of the ledger is reported, not thrown', async () => {
    const b = { ledger: { putProject: async () => ({ ok: false as const, reason: 'nope' }) } };
    const r = await applyProjects(b as never, planProjects([{ id: 'a', title: 'A', status: 'planned' }], []));
    expect(r).toEqual({ created: 0, refused: [{ id: 'a', reason: 'nope' }] });
  });
});
