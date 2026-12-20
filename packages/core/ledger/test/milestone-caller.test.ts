import { describe, expect, it } from 'vitest';
import { SYSTEM, USER } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { isStatusOnlyWrite } from '@kimbiseo/ledger';
import { boot, ok } from './helpers.js';

// Write requests, step 4 (write-requests.md 7): `putMilestone` without an import is for the owner and a coordinator, except a call that changes the status only, which every caller may make
// (`kim roadmap status`). One pure function decides; the table below runs every call against every caller.

const G1 = '0f8fad5b-d9cb-469f-a165-70867728950e';
const session: Principal = { kind: 'session', id: G1, credentialId: 'c1' };
const declared: Principal = { kind: 'declared', id: G1, credentialId: null };
const coordinator: Principal = { kind: 'coordinator', id: G1, credentialId: 'c2' };
const unknown: Principal = { kind: 'unknown', id: null, credentialId: null };

const goal = { title: 'First', goal: 'g', deliverable: 'd', success: 's' };
const stored = { id: 'p/M1', projectId: 'p', order: 1, status: 'pending', goal, dependsOn: ['p/M0'] };

async function seed() {
  const h = await boot();
  for (const id of ['p', 'q']) await ok(h.c.putProject({ commandId: h.cid(), id, title: id, status: 'active' }));
  await ok(h.c.putMilestone({ commandId: h.cid(), id: 'p/M0', projectId: 'p', order: 0, goal: { title: 'Zero' } }));
  await ok(h.c.putMilestone({ commandId: h.cid(), id: 'p/M1', projectId: 'p', order: 1, goal, dependsOn: ['p/M0'] }));
  return h;
}

type Call = { name: string; statusOnly: boolean; req: Record<string, unknown> };
const same = { id: 'p/M1', projectId: 'p', order: 1, goal, dependsOn: ['p/M0'] };
const calls: Call[] = [
  { name: 'a new milestone', statusOnly: false, req: { ...same, id: 'p/M2', order: 2, dependsOn: [] } },
  { name: 'status only', statusOnly: true, req: { ...same, status: 'active' } },
  { name: 'the same values', statusOnly: true, req: { ...same } },
  { name: 'status only with the dependencies in another order', statusOnly: true, req: { ...same, status: 'active', dependsOn: ['p/M0'] } },
  { name: 'projectId changed only', statusOnly: false, req: { ...same, projectId: 'q', dependsOn: [] } },
  { name: 'status plus a changed goal', statusOnly: false, req: { ...same, status: 'active', goal: { ...goal, goal: 'other' } } },
  { name: 'a changed order', statusOnly: false, req: { ...same, order: 5 } },
  { name: 'a changed dependsOn', statusOnly: false, req: { ...same, dependsOn: [] } },
];
const callers: Array<{ name: string; principal: Principal | null; owner: boolean }> = [
  { name: 'owner', principal: USER, owner: true },
  { name: 'coordinator', principal: coordinator, owner: true },
  { name: 'host (system)', principal: SYSTEM('dispatcher'), owner: true },
  { name: 'host (no connection)', principal: null, owner: true },
  { name: 'session', principal: session, owner: false },
  { name: 'declared', principal: declared, owner: false },
  { name: 'unknown', principal: unknown, owner: false },
];

describe('isStatusOnlyWrite', () => {
  const facts = (o: Record<string, unknown> = {}) => ({ projectId: 'p', order: 1, goal, dependsOn: ['p/M0'], ...o }) as never;
  it('is true for the stored values and a status change, false for a new milestone and for any change of project, order, goal or dependencies, and for an import', () => {
    expect(isStatusOnlyWrite(stored, facts())).toBe(true);
    expect(isStatusOnlyWrite(null, facts())).toBe(false);
    expect(isStatusOnlyWrite(stored, facts({ projectId: 'q' }))).toBe(false);
    expect(isStatusOnlyWrite(stored, facts({ order: 2 }))).toBe(false);
    expect(isStatusOnlyWrite(stored, facts({ goal: { ...goal, success: 'x' } }))).toBe(false);
    expect(isStatusOnlyWrite(stored, facts({ dependsOn: [] }))).toBe(false);
    expect(isStatusOnlyWrite(stored, facts({ dependsOn: ['p/M0', 'p/M9'] }))).toBe(false);
    expect(isStatusOnlyWrite(stored, facts({ origin: 'import:roadmap' }))).toBe(false);
  });
  it('refuses what is not the same value: a null, an extra key, a missing field, and the stored null against an empty value', () => {
    const empty = { ...stored, goal: {}, dependsOn: [] as string[] };
    // a null or an absent goal or dependency list is not "empty"
    expect(isStatusOnlyWrite(empty, facts({ goal: null, dependsOn: [] }))).toBe(false);
    expect(isStatusOnlyWrite(empty, facts({ goal: {}, dependsOn: null }))).toBe(false);
    expect(isStatusOnlyWrite(empty, facts({ goal: undefined, dependsOn: [] }))).toBe(false);
    expect(isStatusOnlyWrite(empty, facts({ goal: {}, dependsOn: undefined }))).toBe(false);
    expect(isStatusOnlyWrite(empty, facts({ goal: {}, dependsOn: [] }))).toBe(true);
    // an extra key, or a key missing, in the goal
    expect(isStatusOnlyWrite(stored, facts({ goal: { ...goal, extra: 'x' } }))).toBe(false);
    expect(isStatusOnlyWrite(stored, facts({ goal: { title: 'First', goal: 'g', deliverable: 'd' } }))).toBe(false);
    expect(isStatusOnlyWrite(stored, facts({ goal: {} }))).toBe(false);
    // a stored null (a damaged row) is never the same as an empty value
    expect(isStatusOnlyWrite({ ...stored, goal: null }, facts({ goal: {} }))).toBe(false);
    expect(isStatusOnlyWrite({ ...stored, dependsOn: null }, facts({ dependsOn: [] }))).toBe(false);
    // a dependency missing from the call, or one added
    expect(isStatusOnlyWrite(stored, facts({ dependsOn: [] }))).toBe(false);
    expect(isStatusOnlyWrite(stored, facts({ dependsOn: ['p/M0', 'p/M5'] }))).toBe(false);
  });
  it('does not coerce dependency elements: a number is never the string it prints as', () => {
    const num = { ...stored, dependsOn: ['1'] };
    expect(isStatusOnlyWrite(num, facts({ dependsOn: [1 as unknown as string] }))).toBe(false);
    expect(isStatusOnlyWrite({ ...stored, dependsOn: [1] }, facts({ dependsOn: ['1'] }))).toBe(false);
    expect(isStatusOnlyWrite({ ...stored, dependsOn: [1] }, facts({ dependsOn: [1 as unknown as string] }))).toBe(false);
    expect(isStatusOnlyWrite(num, facts({ dependsOn: [null as unknown as string] }))).toBe(false);
    expect(isStatusOnlyWrite(num, facts({ dependsOn: ['1'] }))).toBe(true);
  });
  it('compares the goal as canonical JSON (key order does not matter) and the dependencies as a set', () => {
    expect(isStatusOnlyWrite(stored, facts({ goal: { success: 's', deliverable: 'd', goal: 'g', title: 'First' } }))).toBe(true);
    expect(isStatusOnlyWrite({ ...stored, dependsOn: ['a', 'b'] }, facts({ dependsOn: ['b', 'a'] }))).toBe(true);
  });
});

describe('putMilestone and putMilestones by caller', () => {
  for (const caller of callers) {
    for (const call of calls) {
      const allowed = caller.owner || call.statusOnly;
      it(`${caller.name}: ${call.name} is ${allowed ? 'allowed' : 'refused not-owner'}`, async () => {
        const h = await seed();
        const c = caller.principal === null ? h.c : h.as(caller.principal);
        const before = await h.c.milestones({ projectId: 'p' });
        const r = await c.putMilestone({ commandId: h.cid(), actor: 'user', ...(call.req as { id: string; projectId: string; order: number }) });
        if (allowed) expect(r).toMatchObject({ ok: true });
        else expect(r).toMatchObject({ ok: false, reason: 'not-owner' });
        // the batch entrance is judged by the same rule, and its refusal rolls the whole batch back
        const b = await c.putMilestones({ commandId: h.cid(), writes: [{ commandId: h.cid(), actor: 'user', ...(call.req as { id: string; projectId: string; order: number }) }] });
        if (allowed) expect(b).toMatchObject({ ok: true });
        else expect(b).toMatchObject({ ok: false, reason: 'not-owner' });
        // a refused call, alone and in a batch, leaves every milestone as it was
        if (!allowed) expect(await h.c.milestones({ projectId: 'p' })).toEqual(before);
      });
    }
  }

  it('a session status change is recorded with its principal on the status event, and an import keeps its own rule', async () => {
    const h = await seed();
    await ok(h.as(session).putMilestone({ commandId: h.cid(), actor: 'user', ...same, status: 'active' }));
    expect((await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'milestone.status_changed')).toMatchObject([{ taskId: 'milestone:p/M1', actor: `session:${G1}`, payload: { from: 'pending', to: 'active' } }]);
    // `origin` is for the host, a person or a coordinator: a session is refused by the caller binding, as before
    expect(await h.as(session).putMilestone({ commandId: h.cid(), actor: 'user', ...same, origin: 'import:x' })).toMatchObject({ ok: false, reason: 'origin-not-allowed' });
    expect(await h.as(USER).putMilestone({ commandId: h.cid(), actor: 'user', ...same, order: 7, origin: 'import:x' })).toMatchObject({ ok: true });
  });
});

describe('insertMilestone (kim roadmap add-milestone) by caller', () => {
  for (const caller of callers) {
    it(`${caller.name}: a new milestone is ${caller.owner ? 'allowed' : 'refused not-owner'}`, async () => {
      const h = await seed();
      const c = caller.principal === null ? h.c : h.as(caller.principal);
      const before = await h.c.milestones({ projectId: 'p' });
      const r = await c.insertMilestone({ commandId: h.cid(), id: 'p/M2', projectId: 'p', after: null, status: 'pending', goal: { title: 'Second' }, dependsOn: [], actor: 'user' });
      if (caller.owner) expect(r).toMatchObject({ ok: true });
      else {
        expect(r).toMatchObject({ ok: false, reason: 'not-owner' });
        expect(await h.c.milestones({ projectId: 'p' })).toEqual(before);
      }
    });
  }
});

describe('releaseImported by caller (clearing the import mark is for the owner and a coordinator)', () => {
  for (const caller of callers) {
    it(`${caller.name}: releaseImported is ${caller.owner ? 'allowed' : 'refused not-owner'}`, async () => {
      const h = await seed();
      await ok(h.c.putMilestone({ commandId: h.cid(), id: 'p/M3', projectId: 'p', order: 3, goal, dependsOn: [], origin: 'import:roadmap' }));
      const c = caller.principal === null ? h.c : h.as(caller.principal);
      const r = await c.releaseImported({ commandId: h.cid(), actor: 'user', projectIds: ['p'] });
      const marked = async () => (await h.c.milestones({ projectId: 'p' })).filter((m) => m.importedBy !== null && m.importedBy !== undefined).length;
      if (caller.owner) {
        expect(r).toMatchObject({ ok: true, released: 1 });
        expect(await marked()).toBe(0);
      } else {
        expect(r).toMatchObject({ ok: false, reason: 'not-owner' });
        // a refused call writes nothing: the mark stays and no event is appended
        expect(await marked()).toBe(1);
        expect((await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'milestones.released')).toEqual([]);
      }
    });
  }
  it('a session that repeats the command id of an owner success is refused, not given the remembered result', async () => {
    const h = await seed();
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'p/M3', projectId: 'p', order: 3, goal, dependsOn: [], origin: 'import:roadmap' }));
    const commandId = h.cid();
    expect(await h.as(USER).releaseImported({ commandId, actor: 'user', projectIds: ['p'] })).toMatchObject({ ok: true, released: 1 });
    expect(await h.as(session).releaseImported({ commandId, actor: 'user', projectIds: ['p'] })).toMatchObject({ ok: false, reason: 'not-owner' });
    // and the owner still gets its own remembered answer
    expect(await h.as(USER).releaseImported({ commandId, actor: 'user', projectIds: ['p'] })).toMatchObject({ ok: true, released: 1 });
  });
  it('a refused call is not remembered: the owner can release with the same command id afterwards', async () => {
    const h = await seed();
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'p/M3', projectId: 'p', order: 3, goal, dependsOn: [], origin: 'import:roadmap' }));
    const commandId = h.cid();
    expect(await h.as(session).releaseImported({ commandId, actor: 'user', projectIds: ['p'] })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.as(USER).releaseImported({ commandId, actor: 'user', projectIds: ['p'] })).toMatchObject({ ok: true, released: 1 });
  });
});
