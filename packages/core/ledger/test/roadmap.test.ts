import { describe, expect, it } from 'vitest';
import { artifactViolations } from '@kimbiseo/ledger';
import { boot, mk, ok } from './helpers.js';

describe('project status done and the transition table', () => {
  it('done is accepted and ends the project; retired may only become done', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'a', title: 'A', status: 'active' }));
    await ok(h.c.putProject({ commandId: h.cid(), id: 'a', title: 'A', status: 'done' }));
    expect(await h.c.projects({ id: 'a' })).toMatchObject([{ status: 'done' }]);
    expect(await h.c.putProject({ commandId: h.cid(), id: 'a', title: 'A', status: 'active' })).toMatchObject({ ok: false, reason: 'project-status-terminal' });
    // a title change with the same status is not a status change
    await ok(h.c.putProject({ commandId: h.cid(), id: 'a', title: 'A2', status: 'done' }));

    await ok(h.c.putProject({ commandId: h.cid(), id: 'r', title: 'R', status: 'retired' }));
    expect(await h.c.putProject({ commandId: h.cid(), id: 'r', title: 'R', status: 'parked' })).toMatchObject({ ok: false, reason: 'project-status-terminal' });
    await ok(h.c.putProject({ commandId: h.cid(), id: 'r', title: 'R', status: 'done' }));
    expect(await h.c.projects({ id: 'r' })).toMatchObject([{ status: 'done' }]);
  });

  it('a project that is not ended moves between the other statuses', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P' }));
    for (const s of ['active', 'parked', 'planned', 'active', 'retired'] as const) await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: s }));
  });
});

describe('reports of a project (I12)', () => {
  it('a report may belong to a project, is listed by projectId, and carries no task', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P' }));
    await ok(h.c.putProject({ commandId: h.cid(), id: 'q', title: 'Q' }));
    const t = await mk(h);
    const r = await ok(h.c.registerArtifact({ commandId: h.cid(), projectId: 'p', kind: 'report', path: 'https://example.test/doc', meta: { legacyId: '1', refKind: 'url' } }));
    await ok(h.c.registerArtifact({ commandId: h.cid(), projectId: 'q', kind: 'report', path: '/a/b.md' }));
    await ok(h.c.registerArtifact({ commandId: h.cid(), taskId: t.id, kind: 'report', path: '/c.md' }));
    const mine = await h.c.artifactsList({ projectId: 'p' });
    expect(mine).toMatchObject([{ id: r.id, taskId: null, projectId: 'p', kind: 'report', path: 'https://example.test/doc', hash: '' }]);
    expect(await h.c.artifactsGet({ id: r.id as string })).toMatchObject({ taskId: null, projectId: 'p' });
    expect(await h.c.artifactsList({ taskId: t.id })).toMatchObject([{ taskId: t.id, projectId: null }]);
    expect(await h.c.artifactsList({ kind: 'report' })).toHaveLength(3);
  });

  it('exactly one owner, a known owner, and only a report for a project', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P' }));
    const t = await mk(h);
    const reg = (o: Record<string, unknown>) => h.c.registerArtifact({ commandId: h.cid(), path: 'x', kind: 'report', ...o } as never);
    expect(await reg({})).toMatchObject({ ok: false, reason: 'artifact-owner-missing' });
    expect(await reg({ taskId: t.id, projectId: 'p' })).toMatchObject({ ok: false, reason: 'artifact-owner-both' });
    expect(await reg({ projectId: 'p', kind: 'evidence' })).toMatchObject({ ok: false, reason: 'artifact-project-needs-report' });
    expect(await reg({ projectId: 'nope' })).toMatchObject({ ok: false, reason: 'no-such-project' });
    expect(await reg({ taskId: 'nope' })).toMatchObject({ ok: false, reason: 'no-such-task' });
    expect(await h.c.artifactsList({})).toHaveLength(0);
  });

  it('the invariant is a pure function of the row', () => {
    expect(artifactViolations({ taskId: '1', projectId: null, kind: 'result' })).toEqual([]);
    expect(artifactViolations({ taskId: null, projectId: 'p', kind: 'report' })).toEqual([]);
    expect(artifactViolations({ taskId: null, projectId: null, kind: 'report' })).toEqual(['I12']);
    expect(artifactViolations({ taskId: '1', projectId: 'p', kind: 'report' })).toEqual(['I12']);
    expect(artifactViolations({ taskId: null, projectId: 'p', kind: 'change' })).toEqual(['I12']);
  });
});

describe('a milestone goal with null parts', () => {
  it('stores and returns a goal whose goal and deliverable are null', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P' }));
    const goal = { title: 'Ship', goal: null, deliverable: null, success: 'works' };
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm', projectId: 'p', order: 1, goal }));
    expect(await h.c.milestones({ projectId: 'p' })).toMatchObject([{ id: 'm', goal }]);
  });
});


describe('J4 drafting and imported milestones', () => {
  const ids = async (h: Awaited<ReturnType<typeof boot>>) => (await h.c.specDrafts({})).map((d) => d.ownerId);

  it('a milestone of a retired, done or parked project is not drafted', async () => {
    const h = await boot();
    for (const [id, status] of [['pa', 'active'], ['pr', 'retired'], ['pd', 'done'], ['pp', 'parked'], ['pl', 'planned']] as const) {
      await ok(h.c.putProject({ commandId: h.cid(), id, title: id, status }));
      await ok(h.c.putMilestone({ commandId: h.cid(), id: `${id}/m`, projectId: id, order: 1, goal: { title: id } }));
    }
    expect((await ids(h)).sort()).toEqual(['pa/m', 'pl/m']);
  });

  it('an imported milestone is not drafted; any other write of it clears the mark and it is drafted', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: 'active' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm', projectId: 'p', order: 1, goal: { title: 'M' }, origin: 'import:roadmap' }));
    expect((await h.c.milestones({ projectId: 'p' }))[0]).toMatchObject({ importedBy: 'import:roadmap' });
    expect(await ids(h)).toEqual([]);
    // an import write keeps the mark
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm', projectId: 'p', order: 2, goal: { title: 'M' }, origin: 'import:roadmap' }));
    expect(await ids(h)).toEqual([]);
    // a status change or edit without the mark clears it
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm', projectId: 'p', order: 2, status: 'active', goal: { title: 'M' } }));
    expect((await h.c.milestones({ projectId: 'p' }))[0]).toMatchObject({ importedBy: null });
    expect(await ids(h)).toEqual(['m']);
  });

  it('a specification write clears the mark', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: 'active' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm', projectId: 'p', order: 1, goal: { title: 'M' }, origin: 'import:roadmap' }));
    await ok(h.c.setSpec({ commandId: h.cid(), ownerKind: 'milestone', ownerId: 'm', spec: { goal: 'edited' }, expectSpecRev: 0, actor: 'user' }));
    expect((await h.c.milestones({ projectId: 'p' }))[0]).toMatchObject({ importedBy: null });
  });

  it('releaseImported clears the mark of the chosen projects only', async () => {
    const h = await boot();
    for (const id of ['a', 'b']) {
      await ok(h.c.putProject({ commandId: h.cid(), id, title: id, status: 'active' }));
      await ok(h.c.putMilestone({ commandId: h.cid(), id: `${id}1`, projectId: id, order: 1, goal: { title: id }, origin: 'import:roadmap' }));
    }
    const r = await h.c.releaseImported({ commandId: h.cid(), projectIds: ['a'] });
    expect(r).toMatchObject({ ok: true, released: 1 });
    expect(await ids(h)).toEqual(['a1']);
    expect(await h.c.releaseImported({ commandId: h.cid(), projectIds: ['a'] })).toMatchObject({ ok: true, released: 0 });
  });
});

describe('the actor of an import write', () => {
  it('the event of a report registered with an import origin has that actor; otherwise ledger', async () => {
    const h = await boot();
    const t = await mk(h);
    await ok(h.c.registerArtifact({ commandId: h.cid(), taskId: t.id, kind: 'report', path: '/a.md', origin: 'import:roadmap' }));
    await ok(h.c.registerArtifact({ commandId: h.cid(), taskId: t.id, kind: 'report', path: '/b.md' }));
    const ev = (await h.c.events({ afterSeq: 0 })).filter((e) => e.type === 'artifact.registered');
    expect(ev.map((e) => e.actor)).toEqual(['import:roadmap', 'ledger']);
    expect(await h.c.registerArtifact({ commandId: h.cid(), taskId: t.id, kind: 'report', path: '/c.md', origin: 'worker' } as never).catch((e: Error) => e.message)).toBeDefined();
  });
});

describe('J4 candidates are chosen before the marked ones are dropped', () => {
  it('an active imported milestone and a pending unmarked one: nothing is drafted', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: 'active' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'p', order: 1, status: 'active', goal: { title: 'one' }, origin: 'import:roadmap' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm9', projectId: 'p', order: 9, status: 'pending', goal: { title: 'nine' } }));
    expect((await h.c.specDrafts({})).map((d) => d.ownerId)).toEqual([]);
  });

  it('a draft written for a marked milestone is refused as imported and writes nothing', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: 'active' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm', projectId: 'p', order: 1, goal: { title: 'one' }, origin: 'import:roadmap' }));
    const r = await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm', expectSpecRev: 0, spec: { goal: 'x' }, recommend: {} }] } as never);
    expect(r.results[0]).toMatchObject({ op: 'draft', ok: false, reason: 'imported' });
    expect((await h.c.milestones({ projectId: 'p' }))[0]).toMatchObject({ importedBy: 'import:roadmap', specRev: 0, specState: 'draft' });
    expect((await h.c.asks({})).filter((a) => a.kind === 'spec_gap')).toEqual([]);
  });

  it('releaseImported reports unknown projects and writes an event per released project', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'a', title: 'a', status: 'active' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'a1', projectId: 'a', order: 1, goal: {}, origin: 'import:roadmap' }));
    const r = await h.c.releaseImported({ commandId: h.cid(), actor: 'user', projectIds: ['a', 'nope'] });
    expect(r).toEqual({ ok: true, released: 1, unknown: ['nope'] });
    const ev = (await h.c.events({ afterSeq: 0, limit: 100 })).filter((e) => e.type === 'milestones.released');
    expect(ev).toMatchObject([{ actor: 'user', taskId: 'project:a', payload: { projectId: 'a', released: 1 } }]);
  });
});

describe('insertMilestone: one transaction (#2089)', () => {
  const goal = { title: 'N', goal: 'g', deliverable: 'd', success: 's' };
  const seed = async (h: Awaited<ReturnType<typeof boot>>) => {
    await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: 'active' }));
    for (const [i, name] of ['A', 'B', 'C'].entries()) await ok(h.c.putMilestone({ commandId: h.cid(), id: `p/${name}`, projectId: 'p', order: i + 1, goal: { title: name }, origin: 'import:roadmap' }));
  };
  const seq = async (h: Awaited<ReturnType<typeof boot>>) => [...(await h.c.milestones({ projectId: 'p' }))].sort((a, b) => a.order - b.order).map((m) => `${m.id.slice(2)}:${m.order}`);

  it('inserts right after the anchor, moves the later ones down by one, keeps their import mark, and writes the new row', async () => {
    const h = await boot();
    await seed(h);
    const r = await h.c.insertMilestone({ commandId: h.cid(), id: 'p/N', projectId: 'p', after: 'p/A', goal });
    expect(r).toMatchObject({ ok: true, order: 2, moved: 2, unchanged: false });
    expect(await seq(h)).toEqual(['A:1', 'N:2', 'B:3', 'C:4']);
    const ms = await h.c.milestones({ projectId: 'p' });
    expect(ms.find((m) => m.id === 'p/C')).toMatchObject({ importedBy: 'import:roadmap' });
    expect(ms.find((m) => m.id === 'p/N')).toMatchObject({ importedBy: null, status: 'pending', goal });
  });
  it('without an anchor it goes to the end; an anchor without the project prefix is read in the project', async () => {
    const h = await boot();
    await seed(h);
    expect(await h.c.insertMilestone({ commandId: h.cid(), id: 'p/E', projectId: 'p', goal })).toMatchObject({ ok: true, order: 4, moved: 0 });
    expect(await h.c.insertMilestone({ commandId: h.cid(), id: 'p/F', projectId: 'p', after: 'B', goal })).toMatchObject({ ok: true, order: 3 });
    expect(await seq(h)).toEqual(['A:1', 'B:2', 'F:3', 'C:4', 'E:5']);
  });
  it('two inserts after the same anchor never take the same place', async () => {
    const h = await boot();
    await seed(h);
    await Promise.all([
      h.c.insertMilestone({ commandId: h.cid(), id: 'p/X', projectId: 'p', after: 'p/A', goal }),
      h.c.insertMilestone({ commandId: h.cid(), id: 'p/Y', projectId: 'p', after: 'p/A', goal }),
    ]);
    const orders = (await h.c.milestones({ projectId: 'p' })).map((m) => m.order);
    expect(new Set(orders).size).toBe(5);
    expect((await seq(h)).map((x) => x.split(':')[0]).filter((x) => x === 'A' || x === 'B' || x === 'C')).toEqual(['A', 'B', 'C']);
  });
  it('the same content again is unchanged (dependencies compared as a set); other content, a bad id, an unknown dependency or anchor are refused and move nothing', async () => {
    const h = await boot();
    await seed(h);
    const first = await h.c.insertMilestone({ commandId: h.cid(), id: 'p/N', projectId: 'p', after: 'p/A', goal, dependsOn: ['p/A', 'p/B'] });
    expect(first).toMatchObject({ ok: true });
    expect(await h.c.insertMilestone({ commandId: h.cid(), id: 'p/N', projectId: 'p', after: 'p/A', goal, dependsOn: ['p/B', 'p/A'] })).toMatchObject({ ok: true, unchanged: true, moved: 0 });
    const before = await seq(h);
    expect(await h.c.insertMilestone({ commandId: h.cid(), id: 'p/N', projectId: 'p', goal: { ...goal, title: 'other' }, dependsOn: ['p/A', 'p/B'] })).toMatchObject({ ok: false, reason: 'exists-other-content' });
    expect(await h.c.insertMilestone({ commandId: h.cid(), id: 'q/N', projectId: 'p', goal })).toMatchObject({ ok: false, reason: 'bad-id' });
    expect(await h.c.insertMilestone({ commandId: h.cid(), id: 'p/Z', projectId: 'p', after: 'p/A', goal, dependsOn: ['p/NOPE'] })).toMatchObject({ ok: false, reason: 'dependsOn-unknown' });
    expect(await h.c.insertMilestone({ commandId: h.cid(), id: 'p/Z', projectId: 'p', after: 'nope', goal })).toMatchObject({ ok: false, reason: 'after-unknown' });
    expect(await h.c.insertMilestone({ commandId: h.cid(), id: 'p/Z', projectId: 'nope', goal })).toMatchObject({ ok: false, reason: 'no-such-project' });
    expect(await seq(h)).toEqual(before);
  });
  it('the same command id answers the first answer (a retry after a lost reply moves nothing twice)', async () => {
    const h = await boot();
    await seed(h);
    const id = h.cid();
    const a = await h.c.insertMilestone({ commandId: id, id: 'p/N', projectId: 'p', after: 'p/A', goal });
    const b = await h.c.insertMilestone({ commandId: id, id: 'p/N', projectId: 'p', after: 'p/A', goal });
    expect(b).toEqual(a);
    expect(await seq(h)).toEqual(['A:1', 'N:2', 'B:3', 'C:4']);
  });
  it('I13: a write that would give two milestones of a project the same order is refused and rolled back', async () => {
    const h = await boot();
    await seed(h);
    await expect(h.c.putMilestone({ commandId: h.cid(), id: 'p/D', projectId: 'p', order: 2, goal: { title: 'D' } })).rejects.toMatchObject({ ids: ['I13'] });
    expect(await h.c.get('milestones', 'p/D').catch(() => null)).toBeFalsy();
    expect(await seq(h)).toEqual(['A:1', 'B:2', 'C:3']);
    await expect(h.c.putMilestone({ commandId: h.cid(), id: 'p/C', projectId: 'p', order: 1, goal: { title: 'C' } })).rejects.toMatchObject({ ids: ['I13'] });
    expect(await seq(h)).toEqual(['A:1', 'B:2', 'C:3']);
  });
  it('insertMilestone refuses a dependency that is not in the project, with the same check as putMilestone', async () => {
    const h = await boot();
    await seed(h);
    expect(await h.c.insertMilestone({ commandId: h.cid(), id: 'p/N', projectId: 'p', dependsOn: ['p/N'], goal })).toMatchObject({ ok: false, reason: 'dependsOn-unknown' });
    expect(await seq(h)).toEqual(['A:1', 'B:2', 'C:3']);
  });
  it('putMilestones: a swap of two orders is judged by its final result and succeeds; a batch that ends with a duplicate or a refusal writes nothing (I13)', async () => {
    const h = await boot();
    await seed(h);
    const w = (id: string, order: number, extra: Record<string, unknown> = {}) => ({ commandId: h.cid(), id: `p/${id}`, projectId: 'p', order, goal: { title: id }, origin: 'import:roadmap', ...extra });
    expect(await h.c.putMilestones({ commandId: h.cid(), writes: [w('A', 2), w('B', 1)] } as never)).toMatchObject({ ok: true, written: 2 });
    expect(await seq(h)).toEqual(['B:1', 'A:2', 'C:3']);
    expect(await h.c.putMilestones({ commandId: h.cid(), writes: [w('A', 3), w('B', 3)] } as never)).toMatchObject({ ok: false, reason: 'order-not-unique', id: 'p/A', ids: ['p/A', 'p/B', 'p/C'] });
    expect(await seq(h)).toEqual(['B:1', 'A:2', 'C:3']);
    expect(await h.c.putMilestones({ commandId: h.cid(), writes: [w('A', 1), w('Z', 9, { dependsOn: ['p/NOPE'] })] } as never)).toMatchObject({ ok: false, reason: 'dependsOn-unknown', id: 'p/Z' });
    expect(await seq(h)).toEqual(['B:1', 'A:2', 'C:3']);
  });
  it('two concurrent putMilestones batches that want the same order on one project: one wins, the final state is unique', async () => {
    const h = await boot();
    await seed(h);
    const w = (id: string, order: number) => ({ commandId: h.cid(), id: `p/${id}`, projectId: 'p', order, goal: { title: id } });
    const [a, b] = await Promise.all([h.c.putMilestones({ commandId: h.cid(), writes: [w('X', 7)] } as never), h.c.putMilestones({ commandId: h.cid(), writes: [w('Y', 7)] } as never)]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    const loser = [a, b].find((r) => !r.ok);
    expect(loser).toMatchObject({ reason: 'order-not-unique' });
    const orders = (await h.c.milestones({ projectId: 'p' })).map((m) => m.order);
    expect(new Set(orders).size).toBe(orders.length);
    expect(orders).toHaveLength(4);
  });
});
