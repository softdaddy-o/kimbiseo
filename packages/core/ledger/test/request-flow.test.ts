import { describe, expect, it } from 'vitest';
import { SYSTEM, USER } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { boot, mk, ok } from './helpers.js';
import type { H } from './helpers.js';

// Write requests, step 2 (write-requests.md 4 and 6): R1 file, R3 reject, R4 withdraw, the dry-run that is the writer's own plan, and the derived action item.
// Each row is exercised through the transport with a bound principal: the name a request carries is never believed.

const G1 = '0f8fad5b-d9cb-469f-a165-70867728950e';
const G2 = '1f8fad5b-d9cb-469f-a165-70867728950e';
const session: Principal = { kind: 'session', id: G1, credentialId: 'c1' };
const other: Principal = { kind: 'session', id: G2, credentialId: 'c3' };
const declared: Principal = { kind: 'declared', id: G1, credentialId: null };
const coordinator: Principal = { kind: 'coordinator', id: G1, credentialId: 'c2' };
const unknown: Principal = { kind: 'unknown', id: null, credentialId: null };

async function seed() {
  const h = await boot();
  await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'Project', status: 'active', goal: { text: 'Old goal', order: 5 } }));
  await ok(h.c.putMilestone({ commandId: h.cid(), id: 'p/M1', projectId: 'p', order: 1, goal: { title: 'First', goal: 'g', deliverable: 'd', success: 's' }, origin: 'import:roadmap' }));
  const t = await mk(h);
  return { h, taskId: t.id };
}
const setArgs = { id: 'p/M1', set: { goal: 'new goal' }, expect: { goal: 'g' } };
const addArgs = { projectId: 'p', id: 'p/M2', title: 'Second', goal: 'g2', deliverable: 'd2', success: 's2', dependsOn: ['p/M1'] };
const file = (h: H, p: Principal, taskId: string, op: 'milestone.add' | 'milestone.set' | 'project.goal.set', args: Record<string, unknown>) => h.as(p).fileRequest({ commandId: h.cid(), taskId, by: 'user', op, args });
const requests = async (h: H) => h.c.artifactsList({ kind: 'request', limit: 1000 });
const events = async (h: H, type: string) => (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === type);

describe('R1: file a request', () => {
  it('is accepted from a session, a declared session, a coordinator and the owner, as the bound principal, with the writer dry-run kept', async () => {
    const { h, taskId } = await seed();
    for (const [p, by] of [[session, `session:${G1}`], [declared, `declared:${G1}`], [coordinator, `coordinator:${G1}`], [USER, 'user']] as const) {
      const r = await file(h, p, taskId, 'milestone.set', setArgs);
      expect(r).toMatchObject({ ok: true, diff: { goal: { from: 'g', to: 'new goal' } } });
      if (r.ok) expect(await h.c.artifactsGet({ id: r.id })).toMatchObject({ kind: 'request', taskId, meta: { op: 'milestone.set', by, state: 'open', resolution: null, dryRun: { ok: true, diff: { goal: { from: 'g', to: 'new goal' } } } } });
    }
    expect(await requests(h)).toHaveLength(4);
    expect(await events(h, 'request.filed')).toHaveLength(4);
  });

  it('files milestone.add with the computed order and project.goal.set with the tag diff', async () => {
    const { h, taskId } = await seed();
    expect(await file(h, session, taskId, 'milestone.add', addArgs)).toMatchObject({ ok: true, diff: { order: { from: null, to: 2 }, id: { to: 'p/M2' }, dependsOn: { to: ['p/M1'] }, title: { to: 'Second' } } });
    expect(await file(h, session, taskId, 'project.goal.set', { id: 'p', set: { addTags: ['x'] }, expect: { tags: [] } })).toMatchObject({ ok: true, diff: { tags: { from: [], to: ['x'] } } });
    // filing changes nothing: no milestone was written
    expect(await h.c.milestones({ projectId: 'p' })).toHaveLength(1);
  });

  it('is refused for the unknown caller and for the host, and nothing is stored', async () => {
    const { h, taskId } = await seed();
    expect(await file(h, unknown, taskId, 'milestone.set', setArgs)).toMatchObject({ ok: false, reason: 'identity-required' });
    // the host (no principal context): the name in the request stands, and `dispatcher` is not a requester
    expect(await h.c.fileRequest({ commandId: h.cid(), taskId, by: 'dispatcher', op: 'milestone.set', args: setArgs })).toMatchObject({ ok: false, reason: 'caller-not-allowed' });
    // the host's own code (and the command line without a server) keeps the name it gives, which must be a caller that may act; a host name such as `dispatcher` has no requester
    expect(await h.as(SYSTEM('dispatcher')).fileRequest({ commandId: h.cid(), taskId, by: 'judgment', op: 'milestone.set', args: setArgs })).toMatchObject({ ok: false, reason: 'caller-not-allowed' });
    expect(await requests(h)).toHaveLength(0);
  });

  it('writes the requester from the connection: a forged by is replaced by the bound principal', async () => {
    const { h, taskId } = await seed();
    const r = await h.as(session).fileRequest({ commandId: h.cid(), taskId, by: 'coordinator:forged', op: 'milestone.set', args: setArgs });
    if (!r.ok) throw new Error(r.reason);
    expect(await h.c.artifactsGet({ id: r.id })).toMatchObject({ meta: { by: `session:${G1}` } });
    expect(await events(h, 'request.filed')).toMatchObject([{ actor: `session:${G1}` }]);
  });

  it('a refused command is not remembered: the same command id sent again is judged again on the state then', async () => {
    const { h, taskId } = await seed();
    const req = { commandId: h.cid(), taskId, by: 'user', op: 'milestone.set' as const, args: { id: 'p/M1', set: { goal: 'x' }, expect: { goal: 'changed meanwhile' } } };
    expect(await h.as(session).fileRequest(req)).toMatchObject({ ok: false, reason: 'stale' });
    await ok(h.as(USER).editMilestone({ commandId: h.cid(), actor: 'user', id: 'p/M1', expect: { goal: 'g' }, set: { goal: 'changed meanwhile' } }));
    expect(await h.as(session).fileRequest(req)).toMatchObject({ ok: true });
    expect(await requests(h)).toHaveLength(1);
  });

  it('is refused with the writer reason when the dry-run fails, with no artifact row', async () => {
    const { h, taskId } = await seed();
    expect(await file(h, session, taskId, 'milestone.add', { ...addArgs, id: 'p/M1' })).toMatchObject({ ok: false, reason: 'milestone-exists' });
    expect(await file(h, session, taskId, 'milestone.add', { ...addArgs, projectId: 'nope' })).toMatchObject({ ok: false, reason: 'unknown-project' });
    expect(await file(h, session, taskId, 'milestone.add', { ...addArgs, dependsOn: ['p/M9'] })).toMatchObject({ ok: false, reason: 'dependsOn-unknown' });
    expect(await file(h, session, taskId, 'milestone.set', { id: 'p/M1', set: { goal: 'x' }, expect: { goal: 'stale' } })).toMatchObject({ ok: false, reason: 'stale', current: { goal: 'g' } });
    expect(await file(h, session, taskId, 'milestone.set', { id: 'p/M9', set: { goal: 'x' }, expect: { goal: 'g' } })).toMatchObject({ ok: false, reason: 'unknown' });
    expect(await file(h, session, taskId, 'project.goal.set', { id: 'p', set: { addTags: ['x'] }, expect: { tags: ['zzz'] } })).toMatchObject({ ok: false, reason: 'stale' });
    expect(await requests(h)).toHaveLength(0);
  });

  it('requires expect for every changed field and no other key, and refuses arguments outside the schema and over 8 KB', async () => {
    const { h, taskId } = await seed();
    expect(await file(h, session, taskId, 'milestone.set', { id: 'p/M1', set: { goal: 'x' }, expect: {} })).toMatchObject({ ok: false, reason: 'expect-required', current: { key: 'goal' } });
    expect(await file(h, session, taskId, 'milestone.set', { id: 'p/M1', set: { goal: 'x' }, expect: { goal: 'g', title: 'First' } })).toMatchObject({ ok: false, reason: 'expect-required' });
    expect(await file(h, session, taskId, 'project.goal.set', { id: 'p', set: { addTags: ['x'] }, expect: {} })).toMatchObject({ ok: false, reason: 'expect-required', current: { key: 'tags' } });
    expect(await file(h, session, taskId, 'milestone.set', { id: 'p/M1', set: { goal: 'x', status: 'done' }, expect: { goal: 'g' } })).toMatchObject({ ok: false, reason: 'evidence-invalid:args' });
    expect(await file(h, session, taskId, 'milestone.add', { ...addArgs, dependsOn: undefined })).toMatchObject({ ok: false, reason: 'evidence-invalid:args' });
    const big = { ...addArgs, goal: 'x'.repeat(8000), deliverable: 'y'.repeat(8000) };
    expect(await file(h, session, taskId, 'milestone.add', big)).toMatchObject({ ok: false, reason: 'args-too-large' });
    expect(await requests(h)).toHaveLength(0);
  });

  it('needs a task that exists and is not done, and caps the open requests of one requester at 20', async () => {
    const { h, taskId } = await seed();
    expect(await file(h, session, '999999', 'milestone.set', setArgs)).toMatchObject({ ok: false, reason: 'no-such-task' });
    for (let i = 0; i < 20; i++) expect(await file(h, session, taskId, 'milestone.set', setArgs)).toMatchObject({ ok: true });
    expect(await file(h, session, taskId, 'milestone.set', setArgs)).toMatchObject({ ok: false, reason: 'request-limit' });
    // the limit is per requester
    expect(await file(h, other, taskId, 'milestone.set', setArgs)).toMatchObject({ ok: true });
    await h.storage.namespace('ledger').transaction((tx) => tx.update('tasks', taskId, { state: 'done' }));
    expect(await file(h, other, taskId, 'milestone.set', setArgs)).toMatchObject({ ok: false, reason: 'task-done' });
  });

  it('answers a repeat of the same command id with the first result and stores one request', async () => {
    const { h, taskId } = await seed();
    const req = { commandId: h.cid(), taskId, by: 'user', op: 'milestone.set' as const, args: setArgs };
    const a = await h.as(session).fileRequest(req);
    const b = await h.as(session).fileRequest(req);
    expect(b).toEqual(a);
    expect(await requests(h)).toHaveLength(1);
  });
});

describe('R3 and R4: reject and withdraw', () => {
  const fileOne = async () => {
    const s = await seed();
    const r = await file(s.h, session, s.taskId, 'milestone.set', setArgs);
    if (!r.ok) throw new Error(r.reason);
    return { ...s, id: r.id };
  };

  it('R3: a session and a declared caller cannot reject; the owner and a coordinator can, with a reason that reaches the requesting task', async () => {
    const { h, taskId, id } = await fileOne();
    expect(await h.as(session).rejectRequest({ commandId: h.cid(), id, by: 'user', reason: 'no' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.as(declared).rejectRequest({ commandId: h.cid(), id, by: 'user', reason: 'no' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.c.artifactsGet({ id })).toMatchObject({ meta: { state: 'open' } });
    expect(await h.as(coordinator).rejectRequest({ commandId: h.cid(), id, by: 'user', reason: 'out of scope' })).toEqual({ ok: true, id });
    expect(await h.c.artifactsGet({ id })).toMatchObject({ meta: { state: 'rejected', resolution: { by: `coordinator:${G1}`, reason: 'out of scope', result: { ok: false, reason: 'rejected', changed: [] } } } });
    expect((await h.c.thread({ taskId })).filter((e) => e.kind === 'system').map((e) => JSON.parse(e.text) as Record<string, unknown>)).toContainEqual({ event: 'request.rejected', requestId: id, op: 'milestone.set', target: 'p/M1', by: `coordinator:${G1}`, reason: 'out of scope' });
    expect(await events(h, 'request.rejected')).toHaveLength(1);
    // the target is untouched, and a closed request is not closed again
    expect(await h.c.milestones({ projectId: 'p' })).toMatchObject([{ goal: { goal: 'g' } }]);
    expect(await h.as(USER).rejectRequest({ commandId: h.cid(), id, by: 'user', reason: 'again' })).toMatchObject({ ok: false, reason: 'not-open', current: { state: 'rejected' } });
    expect(await h.as(USER).withdrawRequest({ commandId: h.cid(), id, by: 'user' })).toMatchObject({ ok: false, reason: 'not-open' });
  });

  it('R3: the owner rejects too, and the host (system) cannot reject or withdraw', async () => {
    const { h, id } = await fileOne();
    expect(await h.c.rejectRequest({ commandId: h.cid(), id, by: 'dispatcher', reason: 'no' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.as(SYSTEM('dispatcher')).withdrawRequest({ commandId: h.cid(), id, by: 'tracker:x' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.c.artifactsGet({ id })).toMatchObject({ meta: { state: 'open' } });
    expect(await h.as(USER).rejectRequest({ commandId: h.cid(), id, by: 'user', reason: 'no thanks' })).toEqual({ ok: true, id });
    expect(await h.c.artifactsGet({ id })).toMatchObject({ meta: { state: 'rejected', resolution: { by: 'user', reason: 'no thanks' } } });
  });

  it('R4: two withdrawals with different command ids change the request once, the other answers not-open', async () => {
    const { h, id } = await fileOne();
    const [a, b] = await Promise.all([h.as(session).withdrawRequest({ commandId: h.cid(), id, by: 'user' }), h.as(USER).withdrawRequest({ commandId: h.cid(), id, by: 'user' })]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect([a, b].find((r) => !r.ok)).toMatchObject({ reason: 'not-open' });
    expect(await events(h, 'request.withdrawn')).toHaveLength(1);
  });

  it('R4: the requester, the owner and a coordinator withdraw; another session cannot', async () => {
    const { h, taskId, id } = await fileOne();
    expect(await h.as(other).withdrawRequest({ commandId: h.cid(), id, by: 'user' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.as(session).withdrawRequest({ commandId: h.cid(), id, by: 'user' })).toEqual({ ok: true, id });
    expect(await h.c.artifactsGet({ id })).toMatchObject({ meta: { state: 'withdrawn', resolution: { by: `session:${G1}`, reason: null } } });
    expect(await events(h, 'request.withdrawn')).toHaveLength(1);
    // a withdrawal leaves no note on the task
    expect((await h.c.thread({ taskId })).filter((e) => e.text.includes('request.'))).toHaveLength(0);
    for (const p of [USER, coordinator]) {
      const r = await file(h, session, taskId, 'milestone.set', setArgs);
      if (!r.ok) throw new Error(r.reason);
      expect(await h.as(p).withdrawRequest({ commandId: h.cid(), id: r.id, by: 'user' })).toMatchObject({ ok: true });
    }
  });

  it('an unknown id and an artifact of another kind are refused as unknown', async () => {
    const { h, taskId } = await seed();
    expect(await h.as(USER).rejectRequest({ commandId: h.cid(), id: 'nope', by: 'user', reason: 'x' })).toMatchObject({ ok: false, reason: 'unknown' });
    const a = await h.c.registerArtifact({ commandId: h.cid(), taskId, kind: 'evidence', path: 'e', hash: '', meta: {} } as never);
    if (!a.ok) throw new Error(a.reason);
    expect(await h.as(USER).withdrawRequest({ commandId: h.cid(), id: a.id, by: 'user' })).toMatchObject({ ok: false, reason: 'unknown' });
  });

  it('two callers with different command ids on one open request give one answer and one not-open, with one event', async () => {
    const { h, id } = await fileOne();
    const [a, b] = await Promise.all([h.as(USER).rejectRequest({ commandId: h.cid(), id, by: 'user', reason: 'one' }), h.as(coordinator).rejectRequest({ commandId: h.cid(), id, by: 'user', reason: 'two' })]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect([a, b].find((r) => !r.ok)).toMatchObject({ reason: 'not-open' });
    expect(await events(h, 'request.rejected')).toHaveLength(1);
  });

  it('a repeat of the same command id changes nothing and answers the first result', async () => {
    const { h, id } = await fileOne();
    const req = { commandId: h.cid(), id, by: 'user', reason: 'no' };
    const a = await h.as(USER).rejectRequest(req);
    expect(await h.as(USER).rejectRequest(req)).toEqual(a);
    expect(await events(h, 'request.rejected')).toHaveLength(1);
  });
});

describe('the derived action item', () => {
  it('shows an open request to the owner as request:<id>, and drops it once the request is closed', async () => {
    const { h, taskId } = await seed();
    const r = await file(h, session, taskId, 'milestone.set', setArgs);
    if (!r.ok) throw new Error(r.reason);
    const items = await h.as(USER).todo({ actor: 'person:owner', limit: 200 });
    expect(items.filter((i) => i.kind === 'request')).toMatchObject([{ id: `request:${r.id}`, taskId, targets: [{ type: 'artifact', ref: r.id }], input: { type: 'none' }, origin: { source: 'request', requestId: r.id, op: 'milestone.set', by: `session:${G1}`, target: 'p/M1' } }]);
    expect(await h.as(USER).todo({ actor: 'person:owner', kinds: ['request'], limit: 200 })).toHaveLength(1);
    await ok(h.as(USER).rejectRequest({ commandId: h.cid(), id: r.id, by: 'user', reason: 'no' }));
    expect((await h.as(USER).todo({ actor: 'person:owner', limit: 200 })).filter((i) => i.kind === 'request')).toHaveLength(0);
  });

  it('a stored row that is not a request meta gives no item and does not break the list', async () => {
    const { h, taskId } = await seed();
    // registerArtifact refuses the kind now, so the damaged row is written straight to the store, as an older program or a bad restore could leave it.
    await h.storage.namespace('ledger').transaction((tx) => tx.insert('artifacts', { id: 'damaged', taskId, projectId: null, runId: null, kind: 'request', path: 'request:x', hash: '', meta: { op: 'milestone.add', args: {}, state: 'open' }, registeredAt: '2026-12-20T00:00:00.000Z' }));
    expect((await h.as(USER).todo({ actor: 'person:owner', limit: 200 })).filter((i) => i.kind === 'request')).toHaveLength(0);
  });
});
