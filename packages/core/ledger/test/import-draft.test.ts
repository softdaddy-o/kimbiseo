import { describe, expect, it } from 'vitest';
import { boot, get, mk, ns, ok } from './helpers.js';
import type { H } from './helpers.js';

// SP1c (SV8): an imported open task gets a draft specification from its old fields; the import never asks, never refuses and never repeats the draft.

const legacy = { purpose: 'sync stays correct', detail: 'add a bounded retry', successDefinition: 'a failed sync is retried', prompt: 'continue' };

const imp = (h: H, over: Record<string, unknown> = {}) =>
  h.c.importTask({
    commandId: h.cid(),
    source: 'legacy',
    sourceId: 'L-1',
    title: 'Retry the sync',
    body: legacy,
    state: 'ready',
    createdAt: '2029-05-01T08:00:00.000Z',
    updatedAt: '2029-06-02T10:00:00.000Z',
    thread: [],
    artifacts: [],
    ...over,
  } as never);

const drafts = async (h: H) => (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'spec.draft_imported');
const gaps = async (h: H) => (await h.c.asks({})).filter((a) => a.kind === 'spec_gap');

describe('the draft of an imported task (SV8)', () => {
  it('an open task keeps its mapped state, gets a draft from purpose, detail and successDefinition marked import, and nobody is asked', async () => {
    const h = await boot();
    const r = (await imp(h)) as { ok: true; id: string; state: string };
    expect(r).toMatchObject({ ok: true, created: true, state: 'ready' });
    const t = await get(h, r.id);
    expect(t).toMatchObject({ state: 'ready', specState: 'draft', specRev: 0, milestone: null });
    expect(t.spec).toMatchObject({
      goal: 'sync stays correct',
      detail: 'add a bounded retry',
      successCriteria: [{ id: 'legacy', text: 'a failed sync is retried', required: false, check: { kind: 'none' } }],
      basis: { goal: { source: 'import' }, detail: { source: 'import' }, 'successCriteria.legacy': { source: 'import' } },
    });
    expect(await h.c.spec({ taskId: r.id })).toMatchObject({ tier: 'micro' });
    expect(await gaps(h)).toEqual([]);
    expect(await drafts(h)).toHaveLength(1);
  });

  it('a purpose is the goal, a title is the goal when only a detail is given, and a body with none of the three fields gets no draft', async () => {
    const h = await boot();
    const a = (await imp(h, { sourceId: 'L-2', body: { detail: 'only a detail' } })) as { id: string };
    expect((await get(h, a.id)).spec).toMatchObject({ goal: 'Retry the sync', detail: 'only a detail', basis: { goal: { source: 'import' } } });
    const b = (await imp(h, { sourceId: 'L-3', body: { prompt: 'just words' } })) as { id: string };
    expect((await get(h, b.id)).spec).toBeNull();
    expect(await drafts(h)).toHaveLength(1);
  });

  it('a finished task, and a task of the history profile, get no draft', async () => {
    const h = await boot();
    const d = (await imp(h, { state: 'done' })) as { id: string };
    expect((await get(h, d.id)).spec).toBeNull();
    expect(await drafts(h)).toEqual([]);
  });

  it('a repeated import adds no second draft and does not rewrite the specification', async () => {
    const h = await boot();
    const first = (await imp(h)) as { id: string };
    const again = await imp(h, { body: { ...legacy, purpose: 'changed at the source' }, updatedAt: '2029-06-03T10:00:00.000Z' });
    expect(again).toMatchObject({ ok: true, created: false });
    expect((await get(h, first.id)).spec).toMatchObject({ goal: 'sync stays correct' });
    expect(await drafts(h)).toHaveLength(1);
    expect((await ns(h, 'tasks')).length).toBe(1);
  });

  it('the draft is used when the task is later given a milestone: it is a light task with a goal and the template check, and promote passes', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1 }));
    const r = (await imp(h, { state: 'backlog', project: 'alpha' })) as { id: string };
    const t = await get(h, r.id);
    await ok(h.c.setMilestone({ commandId: h.cid(), taskId: r.id, rev: t.rev, actor: 'user', milestone: 'm1' }));
    expect(await h.c.spec({ taskId: r.id })).toMatchObject({ tier: 'light', gate: { pass: true } });
    const t2 = await get(h, r.id);
    expect(await h.c.transition({ commandId: h.cid(), taskId: r.id, event: 'promote', rev: t2.rev, actor: 'user' } as never)).toMatchObject({ ok: true, state: 'ready' });
  });
});

describe('a tracker change of the request text (V22)', () => {
  const sync = (h: H, taskId: string, fields: Record<string, unknown>) => h.c.syncUpdate({ commandId: h.cid(), taskId, actor: 'tracker:jira', fields: fields as never });
  const sourceChanged = async (h: H) => (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'spec.source_changed');

  it('writes one spec.source_changed event when the title or body changes and the task has a specification, and not otherwise', async () => {
    const h = await boot();
    const withSpec = await mk(h, { actor: 'tracker:jira', origin: 'tracker:jira' });
    const without = await mk(h, { actor: 'tracker:jira', origin: 'tracker:jira' });
    await ok(h.c.setSpec({ commandId: h.cid(), ownerKind: 'task', ownerId: withSpec.id, spec: { goal: 'g', basis: { goal: { source: 'import' } } }, expectSpecRev: 0, actor: 'user' } as never));
    await ok(sync(h, withSpec.id, { priority: 900 }));
    expect(await sourceChanged(h)).toEqual([]);
    await ok(sync(h, without.id, { title: 'renamed' }));
    expect(await sourceChanged(h)).toEqual([]);
    await ok(sync(h, withSpec.id, { title: 'renamed at the tracker' }));
    expect(await sourceChanged(h)).toMatchObject([{ taskId: withSpec.id, payload: { fields: ['title'], specRev: 1 } }]);
    expect((await get(h, withSpec.id)).spec).toMatchObject({ goal: 'g' });
  });

  it('compares the body by content (the same body in another key order is no change) and lists only the fields that changed', async () => {
    const h = await boot();
    const t = await mk(h, { actor: 'tracker:jira', origin: 'tracker:jira' });
    await ok(sync(h, t.id, { body: { a: 1, b: { x: 1, y: 2 } } }));
    await ok(h.c.setSpec({ commandId: h.cid(), ownerKind: 'task', ownerId: t.id, spec: { goal: 'g' }, expectSpecRev: 0, actor: 'user' } as never));
    await ok(sync(h, t.id, { body: { b: { y: 2, x: 1 }, a: 1 } }));
    expect(await sourceChanged(h)).toEqual([]);
    const before = await get(h, t.id);
    await ok(sync(h, t.id, { title: before.title, body: { a: 2, b: { x: 1, y: 2 } } }));
    expect(await sourceChanged(h)).toMatchObject([{ payload: { fields: ['body'] } }]);
  });
});
