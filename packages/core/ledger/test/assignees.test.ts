import { describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, systemClock, readSchemaVersion } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { T0 } from './helpers.js';

// A1 (assignee-model.md): who is asked to perform a task is a set of actor references. I14, the project value, the project value and the migration of the old executor.

async function boot() {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const ns = storage.namespace('ledger');
  const open = async () => {
    const ledger = await createLedger({ storage: ns, clock: fixedClock(T0, 0), ids: sequentialIds('id') });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    return client(ledgerContract, t);
  };
  const host = await open();
  let n = 0;
  const cid = () => `cmd-${++n}`;
  const mk = async (project: string | null = null): Promise<string> => {
    const r = await host.create({ commandId: cid(), title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project, blockedBy: [], origin: 'local' });
    if (!r.ok) throw new Error(r.reason);
    return r.id;
  };
  const assign = (taskId: string, assignees: string[] | null, reason = '') => host.setAssignees({ commandId: cid(), taskId, actor: 'user', assignees, reason });
  return { host, ns, cid, mk, assign, open };
}

describe('A1 set-assignees', () => {
  it('stores a named set, reads the old executor back as derived, and says so in one note and one event', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.assign(id, ['person:alice', 'person:bob'], 'two reviewers')).toMatchObject({ ok: true });
    expect(await h.host.get({ id })).toMatchObject({ assignees: ['person:alice', 'person:bob'], executor: 'external' });
    expect((await h.host.thread({ taskId: id })).map((e) => e.text)).toEqual(['assignees inherit -> person:alice, person:bob: two reviewers']);
    const ev = (await h.host.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.taskId === id && e.type === 'task.assignees.changed');
    expect(ev.map((e) => e.payload)).toMatchObject([{ from: null, to: ['person:alice', 'person:bob'] }]);
    expect(await h.assign(id, ['kimbiseo:auto'])).toMatchObject({ ok: true });
    expect(await h.host.get({ id })).toMatchObject({ assignees: ['kimbiseo:auto'], executor: 'kim' });
    expect(await h.assign(id, ['person:bob', 'person:alice'])).toMatchObject({ ok: true });
    const thread = (await h.host.thread({ taskId: id })).length;
    expect(await h.assign(id, ['person:alice', 'person:bob'])).toMatchObject({ ok: true });
    expect(await h.host.thread({ taskId: id })).toHaveLength(thread);
    expect(await h.assign(id, null)).toMatchObject({ ok: true });
    expect(await h.host.get({ id })).toMatchObject({ assignees: null, executor: null });
  });

  it('I14: a set that breaks it is refused with the named reason, and nothing changes', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.assign(id, ['kimbiseo:auto', 'person:alice'])).toMatchObject({ ok: false, reason: 'autonomous-exclusive' });
    expect(await h.assign(id, ['kimbiseo:*'])).toMatchObject({ ok: false, reason: 'class-on-autonomous' });
    expect(await h.assign(id, ['robot:r2'])).toMatchObject({ ok: false, reason: 'unknown-actor-kind' });
    expect(await h.assign(id, ['person:a', 'person:a'])).toMatchObject({ ok: false, reason: 'duplicate' });
    await expect(h.assign(id, [])).rejects.toThrow();
    expect(await h.host.get({ id })).toMatchObject({ assignees: null, executor: null });
    expect(await h.host.thread({ taskId: id })).toHaveLength(0);
  });

  it('the dispatcher start of V4 is refused unless the effective set is one autonomous actor', async () => {
    const h = await boot();
    const person = await h.mk();
    await h.assign(person, ['person:alice']);
    const t = (await h.host.get({ id: person }))!;
    expect(await h.host.transition({ commandId: h.cid(), taskId: person, event: 'run-start', rev: t.rev, actor: 'dispatcher', evidence: { runId: 'r1' } })).toMatchObject({ ok: false, reason: 'executor-external' });
    const auto = await h.mk();
    await h.assign(auto, ['kimbiseo:auto']);
    const a = (await h.host.get({ id: auto }))!;
    expect(await h.host.transition({ commandId: h.cid(), taskId: auto, event: 'run-start', rev: a.rev, actor: 'dispatcher', evidence: { runId: 'r2' } })).toMatchObject({ ok: true });
  });

  it('a project carries a set (I14 checked), the old wording is read as the set it stands for and never stored; a task inherits it', async () => {
    const h = await boot();
    const bad = await h.host.putProject({ commandId: h.cid(), id: 'p', title: 'p', status: 'active', goal: {}, settings: { assignees: ['kimbiseo:auto', 'person:alice'] } } as never);
    expect(bad).toMatchObject({ ok: false, reason: 'autonomous-exclusive' });
    expect(await h.host.putProject({ commandId: h.cid(), id: 'p', title: 'p', status: 'active', goal: {}, settings: { assignees: ['person:alice'] } } as never)).toMatchObject({ ok: true });
    expect((await h.host.projects({ id: 'p' }))[0]!.settings).toEqual({ assignees: ['person:alice'] });
    const id = await h.mk('p');
    const t = (await h.host.get({ id }))!;
    expect(await h.host.transition({ commandId: h.cid(), taskId: id, event: 'run-start', rev: t.rev, actor: 'dispatcher', evidence: { runId: 'r1' } })).toMatchObject({ ok: false, reason: 'executor-external' });
    // a caller in the old wording replaces the stored set: kim clears it, external is the class set; the old key is never stored
    await h.host.putProject({ commandId: h.cid(), id: 'p', title: 'p', status: 'active', goal: {}, settings: { assignees: ['person:alice'], executor: 'kim' } } as never);
    expect((await h.host.projects({ id: 'p' }))[0]!.settings).toEqual({});
    await h.host.putProject({ commandId: h.cid(), id: 'p', title: 'p', status: 'active', goal: {}, settings: { executor: 'external' } } as never);
    expect((await h.host.projects({ id: 'p' }))[0]!.settings).toEqual({ assignees: ['session:*', 'llm:*', 'person:*'] });
  });
});

describe('migration 13 to 14', () => {
  it('fills assignees from the old executor on tasks and projects, once', async () => {
    const h = await boot();
    const [a, b, c] = [await h.mk(), await h.mk(), await h.mk()];
    await h.ns.transaction(async (tx) => {
      await tx.update('tasks', a, { executor: 'kim' });
      await tx.update('tasks', b, { executor: 'external' });
      await tx.insert('projects', { id: 'old', title: 'old', status: 'active', goal: {}, settings: { executor: 'external', requireReview: true } });
      await tx.insert('projects', { id: 'oldkim', title: 'oldkim', status: 'active', goal: {}, settings: { executor: 'kim' } });
      await tx.update('_schema', 'ledger', { version: 13 });
    });
    const host = await h.open();
    expect(await readSchemaVersion(h.ns, 'ledger')).toBe(14);
    expect(await host.get({ id: a })).toMatchObject({ assignees: ['kimbiseo:auto'], executor: 'kim' });
    expect(((await h.ns.transaction((tx) => tx.get('tasks', a)))!).executor ?? null).toBeNull();
    expect(await host.get({ id: b })).toMatchObject({ assignees: ['session:*', 'llm:*', 'person:*'], executor: 'external' });
    expect(await host.get({ id: c })).toMatchObject({ assignees: null, executor: null });
    expect((await host.projects({ id: 'old' }))[0]!.settings).toEqual({ assignees: ['session:*', 'llm:*', 'person:*'], requireReview: true });
    expect((await host.projects({ id: 'oldkim' }))[0]!.settings).toEqual({});
    // a second start changes nothing
    const again = await h.open();
    expect(await again.get({ id: b })).toMatchObject({ assignees: ['session:*', 'llm:*', 'person:*'] });
    expect((await again.projects({ id: 'old' }))[0]!.settings).toEqual({ assignees: ['session:*', 'llm:*', 'person:*'], requireReview: true });
  });
});
