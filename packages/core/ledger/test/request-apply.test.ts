import { describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import { guardOf } from '../src/request-plan.js';
import type { Principal, Tx } from '@kimbiseo/contracts';
import { STALE_COLUMNS } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { boot, mk, ok, T0 } from './helpers.js';
import type { H } from './helpers.js';

// Write requests, step 3 (write-requests.md 4 and 6): R2 apply, R5 direct, the one writer, the conditional writes of the request row and of the target.

const G1 = '0f8fad5b-d9cb-469f-a165-70867728950e';
const session: Principal = { kind: 'session', id: G1, credentialId: 'c1' };
const declared: Principal = { kind: 'declared', id: G1, credentialId: null };
const coordinator: Principal = { kind: 'coordinator', id: G1, credentialId: 'c2' };

type Seam = (tx: Tx, op: string, args: Record<string, unknown>) => Promise<void>;
async function seed(seam?: { run?: Seam }) {
  const h = await boot({ unsafeTestBeforeTargetWrite: async (tx, op, args) => void (await seam?.run?.(tx, op, args)) });
  await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'Project', status: 'active', goal: { text: 'Old goal', order: 5 } }));
  await ok(h.c.putMilestone({ commandId: h.cid(), id: 'p/M1', projectId: 'p', order: 1, goal: { title: 'First', goal: 'g', deliverable: 'd', success: 's' }, origin: 'import:roadmap' }));
  const t = await mk(h);
  return { h, taskId: t.id };
}
const setArgs = { id: 'p/M1', set: { goal: 'new goal' }, expect: { goal: 'g' } };
const addArgs = (id: string) => ({ projectId: 'p', id, title: `T ${id}`, goal: 'g2', deliverable: 'd2', success: 's2', dependsOn: ['p/M1'] });
const file = async (h: H, p: Principal, taskId: string, op: 'milestone.add' | 'milestone.set' | 'project.goal.set', args: Record<string, unknown>) => {
  const r = await h.as(p).fileRequest({ commandId: h.cid(), taskId, by: 'user', op, args });
  if (!r.ok) throw new Error(r.reason);
  return r.id;
};
const events = async (h: H, type: string) => (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === type);
const apply = (h: H, p: Principal, id: string) => h.as(p).applyRequest({ commandId: h.cid(), id, by: 'user' });
const stateOf = async (h: H, id: string) => ((await h.c.artifactsGet({ id }))?.meta as { state: string }).state;

it('names the added, edited and renamed milestones in the owner action items', async () => {
  const { h, taskId } = await seed();
  const editId = await file(h, session, taskId, 'milestone.set', setArgs);
  const addId = await file(h, session, taskId, 'milestone.add', addArgs('p/M2'));
  const renameId = await file(h, session, taskId, 'milestone.set', { id: 'p/M1', set: { title: 'Renamed' }, expect: { title: 'First' } });
  const items = await h.as(USER).todo({ actor: 'person:owner', limit: 200 });
  for (const [id, title] of [[editId, 'First'], [addId, 'T p/M2'], [renameId, 'Renamed']]) {
    expect(items.find((i) => i.id === `request:${id}`)?.origin).toMatchObject({ targetTitle: title });
  }
});

describe('R2: apply', () => {
  it('writes milestone.set through the writer, closes the request with the resolution, and removes the action item', async () => {
    const { h, taskId } = await seed();
    const id = await file(h, session, taskId, 'milestone.set', setArgs);
    expect(await apply(h, session, id)).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await apply(h, declared, id)).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await stateOf(h, id)).toBe('open');
    expect(await apply(h, coordinator, id)).toEqual({ ok: true, id, changed: ['goal'] });
    expect(await h.c.milestones({ projectId: 'p' })).toMatchObject([{ goal: { title: 'First', goal: 'new goal', deliverable: 'd', success: 's' }, importedBy: null }]);
    expect(await h.c.artifactsGet({ id })).toMatchObject({ meta: { state: 'applied', resolution: { by: `coordinator:${G1}`, reason: null, result: { ok: true, reason: null, changed: ['goal'] } } } });
    expect(await events(h, 'milestone.edited')).toMatchObject([{ actor: `coordinator:${G1}`, payload: { changes: { goal: { from: 'g', to: 'new goal' } } } }]);
    expect(await events(h, 'request.applied')).toMatchObject([{ taskId, payload: { artifactId: id, op: 'milestone.set', changes: ['goal'] } }]);
    expect((await h.as(USER).todo({ actor: 'person:owner', limit: 200 })).filter((i) => i.kind === 'request')).toHaveLength(0);
    expect(await apply(h, USER, id)).toMatchObject({ ok: false, reason: 'not-open', current: { state: 'applied' } });
  });

  it('writes milestone.add with the next order, no specification and the project pin, and project.goal.set with the tag change', async () => {
    const { h, taskId } = await seed();
    const add = await file(h, session, taskId, 'milestone.add', addArgs('p/M2'));
    expect(await apply(h, USER, add)).toMatchObject({ ok: true, changed: expect.arrayContaining(['id', 'order', 'title']) });
    expect(await h.c.milestones({ projectId: 'p' })).toMatchObject([{ id: 'p/M1' }, { id: 'p/M2', order: 2, status: 'pending', dependsOn: ['p/M1'], spec: null, specRev: 0, specState: 'draft', importedBy: null, goal: { title: 'T p/M2', goal: 'g2', deliverable: 'd2', success: 's2' } }]);
    expect(await events(h, 'milestone.added')).toMatchObject([{ taskId: 'milestone:p/M2', payload: { projectId: 'p', order: 2 } }]);
    const tags = await file(h, session, taskId, 'project.goal.set', { id: 'p', set: { addTags: ['x'], text: 'New goal' }, expect: { tags: [], text: 'Old goal' } });
    expect(await apply(h, USER, tags)).toMatchObject({ ok: true, changed: ['text', 'tags'] });
    expect(await h.c.projects({ id: 'p' })).toMatchObject([{ goal: { text: 'New goal', tags: ['x'], order: 5 } }]);
  });

  it('two milestone.add requests applied together are both applied with different, consecutive orders', async () => {
    const { h, taskId } = await seed();
    const a = await file(h, session, taskId, 'milestone.add', addArgs('p/M2'));
    const b = await file(h, session, taskId, 'milestone.add', addArgs('p/M3'));
    const [ra, rb] = await Promise.all([apply(h, USER, a), apply(h, coordinator, b)]);
    expect([ra.ok, rb.ok]).toEqual([true, true]);
    expect((await h.c.milestones({ projectId: 'p' })).map((m) => m.order).sort()).toEqual([1, 2, 3]);
  });

  it('two applies with different command ids give one applied and one not-open, and the target changes once', async () => {
    const { h, taskId } = await seed();
    const id = await file(h, session, taskId, 'milestone.set', setArgs);
    const [a, b] = await Promise.all([apply(h, USER, id), apply(h, coordinator, id)]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect([a, b].find((r) => !r.ok)).toMatchObject({ reason: 'not-open' });
    expect(await events(h, 'milestone.edited')).toHaveLength(1);
    expect(await events(h, 'request.applied')).toHaveLength(1);
  });

  it('a target that changed after filing answers stale, keeps the request open and writes nothing', async () => {
    const { h, taskId } = await seed();
    const id = await file(h, session, taskId, 'milestone.set', setArgs);
    await ok(h.as(USER).editMilestone({ commandId: h.cid(), actor: 'user', id: 'p/M1', expect: { goal: 'g' }, set: { goal: 'someone else' } }));
    const before = (await events(h, 'request.applied')).length;
    expect(await apply(h, USER, id)).toMatchObject({ ok: false, reason: 'stale', current: { goal: 'someone else' } });
    expect(await stateOf(h, id)).toBe('open');
    expect(await h.c.milestones({ projectId: 'p' })).toMatchObject([{ goal: { goal: 'someone else' } }]);
    expect(await events(h, 'request.applied')).toHaveLength(before);
    // an add whose id was taken meanwhile
    const add = await file(h, session, taskId, 'milestone.add', addArgs('p/M2'));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'p/M2', projectId: 'p', order: 2, goal: { title: 'taken' } }));
    expect(await apply(h, USER, add)).toMatchObject({ ok: false, reason: 'milestone-exists' });
    expect(await stateOf(h, add)).toBe('open');
  });

  it('replays a repeated command id with the first answer', async () => {
    const { h, taskId } = await seed();
    const id = await file(h, session, taskId, 'milestone.set', setArgs);
    const req = { commandId: h.cid(), id, by: 'user' };
    const a = await h.as(USER).applyRequest(req);
    expect(await h.as(USER).applyRequest(req)).toEqual(a);
    expect(await events(h, 'milestone.edited')).toHaveLength(1);
  });
});

describe('the conditional write of the target (a seam inside the apply transaction, not a race)', () => {
  it('milestone.set and project.goal.set: a target that differs from the value the writer read answers stale, the request stays open, the seam value stays, no event', async () => {
    const seam: { run?: Seam } = {};
    const { h, taskId } = await seed(seam);
    const m = await file(h, session, taskId, 'milestone.set', setArgs);
    const p = await file(h, session, taskId, 'project.goal.set', { id: 'p', set: { text: 'x' }, expect: { text: 'Old goal' } });
    seam.run = async (tx, op) => {
      if (op === 'milestone.set') await tx.update('milestones', 'p/M1', { goal: { title: 'First', goal: 'seam', deliverable: 'd', success: 's' } });
      if (op === 'project.goal.set') await tx.update('projects', 'p', { title: 'Seam title' });
    };
    expect(await apply(h, USER, m)).toMatchObject({ ok: false, reason: 'stale' });
    expect(await apply(h, USER, p)).toMatchObject({ ok: false, reason: 'stale' });
    expect(await stateOf(h, m)).toBe('open');
    expect(await stateOf(h, p)).toBe('open');
    expect(await h.c.milestones({ projectId: 'p' })).toMatchObject([{ goal: { goal: 'g' } }]);
    expect(await h.c.projects({ id: 'p' })).toMatchObject([{ title: 'Project' }]);
    expect(await events(h, 'request.applied')).toHaveLength(0);
    // the same request with the seam off applies once
    seam.run = undefined;
    expect(await apply(h, USER, m)).toMatchObject({ ok: true });
    expect(await events(h, 'milestone.edited')).toHaveLength(1);
  });

  it('milestone.add: the seam inserts the same id (milestone-exists) or another milestone with the computed order (milestone-order); nothing is written', async () => {
    const seam: { run?: Seam } = {};
    const { h, taskId } = await seed(seam);
    const row = (id: string, order: number) => ({ id, projectId: 'p', order, status: 'pending', goal: {}, dependsOn: [], spec: null, specRev: 0, specState: 'draft', pin: null, importedBy: null });
    const a = await file(h, session, taskId, 'milestone.add', addArgs('p/M2'));
    seam.run = async (tx) => void (await tx.insert('milestones', row('p/M2', 9)));
    expect(await apply(h, USER, a)).toMatchObject({ ok: false, reason: 'milestone-exists' });
    seam.run = async (tx) => void (await tx.insert('milestones', row('p/M7', 2)));
    expect(await apply(h, USER, a)).toMatchObject({ ok: false, reason: 'milestone-order' });
    expect(await stateOf(h, a)).toBe('open');
    expect((await h.c.milestones({ projectId: 'p' })).map((m) => m.id)).toEqual(['p/M1']);
    expect(await events(h, 'milestone.added')).toHaveLength(0);
    seam.run = undefined;
    expect(await apply(h, USER, a)).toMatchObject({ ok: true });
  });

  it('a failure inside the apply leaves the request open, the target and the events unwritten', async () => {
    const seam: { run?: Seam } = {};
    const { h, taskId } = await seed(seam);
    const id = await file(h, session, taskId, 'milestone.set', setArgs);
    seam.run = async () => {
      throw new Error('boom');
    };
    await expect(apply(h, USER, id)).rejects.toThrow('boom');
    expect(await stateOf(h, id)).toBe('open');
    expect(await h.c.milestones({ projectId: 'p' })).toMatchObject([{ goal: { goal: 'g' } }]);
    expect(await events(h, 'request.applied')).toHaveLength(0);
  });
});

describe('R5: direct write, and one writer', () => {
  it('is for the owner and a coordinator, needs a task and the same arguments, and keeps an applied request on the task', async () => {
    const { h, taskId } = await seed();
    const direct = (p: Principal, task: string, args: Record<string, unknown>, op: 'milestone.add' | 'milestone.set' | 'project.goal.set' = 'milestone.set') => h.as(p).applyDirect({ commandId: h.cid(), taskId: task, by: 'user', op, args });
    expect(await direct(session, taskId, setArgs)).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await direct(USER, '999999', setArgs)).toMatchObject({ ok: false, reason: 'no-such-task' });
    expect(await direct(USER, taskId, { id: 'p/M1', set: { goal: 'x' }, expect: {} })).toMatchObject({ ok: false, reason: 'expect-required' });
    const r = await direct(coordinator, taskId, setArgs);
    expect(r).toMatchObject({ ok: true, changed: ['goal'] });
    if (r.ok) expect(await h.c.artifactsGet({ id: r.id })).toMatchObject({ taskId, meta: { state: 'applied', by: `coordinator:${G1}`, resolution: { result: { changed: ['goal'] } } } });
    expect(await direct(USER, taskId, addArgs('p/M2'), 'milestone.add')).toMatchObject({ ok: true });
    expect(await h.c.milestones({ projectId: 'p' })).toHaveLength(2);
    // the direct write is not an open request: no action item, and it does not count against the limit
    expect((await h.as(USER).todo({ actor: 'person:owner', limit: 200 })).filter((i) => i.kind === 'request')).toHaveLength(0);
  });

  it('a direct write and an apply give the same stored rows and the same event for the same arguments', async () => {
    const a = await seed();
    const b = await seed();
    const id = await file(a.h, session, a.taskId, 'milestone.set', setArgs);
    await ok(apply(a.h, USER, id));
    await ok(b.h.as(USER).applyDirect({ commandId: b.h.cid(), taskId: b.taskId, by: 'user', op: 'milestone.set', args: setArgs }));
    expect(await b.h.c.milestones({ projectId: 'p' })).toEqual(await a.h.c.milestones({ projectId: 'p' }));
    const norm = async (h: H) => (await events(h, 'milestone.edited')).map((e) => ({ taskId: e.taskId, actor: e.actor, payload: e.payload }));
    expect(await norm(b.h)).toEqual(await norm(a.h));
    // and the same for an add
    const x = await file(a.h, session, a.taskId, 'milestone.add', addArgs('p/M2'));
    await ok(apply(a.h, USER, x));
    await ok(b.h.as(USER).applyDirect({ commandId: b.h.cid(), taskId: b.taskId, by: 'user', op: 'milestone.add', args: addArgs('p/M2') }));
    expect(await b.h.c.milestones({ projectId: 'p' })).toEqual(await a.h.c.milestones({ projectId: 'p' }));
  });
});

describe('the guard of a conditional write', () => {
  it('holds every stale column, a column read as null or absent included as null', () => {
    expect(guardOf({ title: 'T', goal: { a: 1 } }, STALE_COLUMNS.project)).toEqual({ title: 'T', goal: { a: 1 } });
    expect(guardOf({ title: 'T', goal: null }, STALE_COLUMNS.project)).toEqual({ title: 'T', goal: null });
    expect(guardOf({ title: 'T' }, STALE_COLUMNS.project)).toEqual({ title: 'T', goal: null });
    expect(guardOf({ goal: undefined }, STALE_COLUMNS.milestone)).toEqual({ goal: null });
  });

  it('a condition read as null does not overwrite a row that holds a value now', async () => {
    const { h } = await seed();
    const ns = h.storage.namespace('ledger');
    // the project goal is a value: a write conditional on "goal is null" changes nothing
    expect(await ns.transaction((tx) => tx.update('projects', 'p', { title: 'Overwritten' }, guardOf({ title: 'Project' }, STALE_COLUMNS.project)))).toBe(false);
    expect(await h.c.projects({ id: 'p' })).toMatchObject([{ title: 'Project' }]);
  });
});

describe('the test seam', () => {
  it('cannot be set outside a test run', async () => {
    const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
    const seen = { vitest: process.env.VITEST, node: process.env.NODE_ENV };
    delete process.env.VITEST;
    process.env.NODE_ENV = 'production';
    try {
      await expect(createLedger({ storage: storage.namespace('ledger'), clock: fixedClock(T0, 0), ids: sequentialIds('id'), unsafeTestBeforeTargetWrite: async () => {} })).rejects.toThrow('test seam');
    } finally {
      if (seen.vitest !== undefined) process.env.VITEST = seen.vitest;
      if (seen.node === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = seen.node;
    }
  });
});
