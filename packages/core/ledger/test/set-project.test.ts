import { describe, expect, it } from 'vitest';
import { USER, ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { T0 } from './helpers.js';

// V28 set-project: the owner or a coordinator moves a task to another project (or none). A task that a run holds, a task with a milestone and an unknown or ended project are refused.

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const session: Principal = { kind: 'session', id: GUID, credentialId: 'c1' };

async function boot() {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock: fixedClock(T0, 0), ids: sequentialIds('id') });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  let n = 0;
  const host = client(ledgerContract, t);
  const cid = () => `cmd-${++n}`;
  const as = (p: Principal) => client(ledgerContract, { call: (m, op, req) => t.call(m, op, req, { principal: p }) });
  const mk = async (project: string | null = null): Promise<string> => {
    const r = await host.create({ commandId: cid(), title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project, blockedBy: [], origin: 'local' });
    if (!r.ok) throw new Error(r.reason);
    return r.id;
  };
  const proj = async (id: string, status: 'active' | 'retired' = 'active') => {
    await host.putProject({ commandId: cid(), id, title: id, status: 'active', goal: {}, settings: {} } as never);
    if (status !== 'active') await host.putProject({ commandId: cid(), id, title: id, status, goal: {}, settings: {} } as never);
  };
  const move = (p: Principal, taskId: string, project: string | null, reason = '') => as(p).setProject({ commandId: cid(), taskId, actor: 'user', project, reason });
  return { host, mk, proj, move };
}

const coordinator: Principal = { kind: 'coordinator', id: GUID, credentialId: 'c2' };

describe('V28 set-project', () => {
  it('a coordinator may move; a task that a run holds, and a done project, are refused; the same command id replays', async () => {
    const h = await boot();
    await h.proj('p1');
    await h.proj('fin');
    await h.host.putProject({ commandId: 'fin-done', id: 'fin', title: 'fin', status: 'done', goal: {}, settings: {} } as never);
    const id = await h.mk();
    expect(await h.move(coordinator, id, 'p1')).toMatchObject({ ok: true });
    expect(await h.move(USER, id, 'fin')).toMatchObject({ ok: false, reason: 'project-ended' });
    const run = await h.mk();
    const started = await h.host.transition({ commandId: 'st', taskId: run, event: 'run-start', rev: (await h.host.get({ id: run }))!.rev, actor: 'dispatcher', evidence: { runId: 'r1' } } as never);
    expect(started.ok).toBe(true);
    expect(await h.move(USER, run, 'p1')).toMatchObject({ ok: false, reason: 'running-task' });
    const a = await h.host.setProject({ commandId: 'same', taskId: id, actor: 'user', project: null, reason: '' });
    const b = await h.host.setProject({ commandId: 'same', taskId: id, actor: 'user', project: null, reason: '' });
    expect(b).toEqual(a);
    expect(await h.host.thread({ taskId: id })).toHaveLength(2);
  });

  it('the owner moves a task and back to none: value, one note, one event, rev unchanged', async () => {
    const h = await boot();
    await h.proj('p1');
    const id = await h.mk();
    const before = (await h.host.get({ id }))!;
    expect(await h.move(USER, id, 'p1', 'own fixes')).toMatchObject({ ok: true, rev: before.rev });
    expect(await h.host.get({ id })).toMatchObject({ project: 'p1', rev: before.rev });
    expect(await h.move(USER, id, null)).toMatchObject({ ok: true });
    expect((await h.host.get({ id }))!.project).toBeNull();
    const thread = await h.host.thread({ taskId: id });
    expect(thread.map((e) => e.text)).toEqual(['project none -> p1: own fixes', 'project p1 -> none']);
    const events = (await h.host.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'task.project.changed');
    expect(events).toHaveLength(2);
  });

  it('the pin of the defaults revision is set again against the new project (revisions are counted per project)', async () => {
    const h = await boot();
    const rev = (n: number) => ({ rev: n, spec: { budget: { maxTurns: n, maxMinutes: n } } });
    await h.host.putProject({ commandId: 'a', id: 'a', title: 'a', status: 'active', goal: {}, settings: { specDefaults: [rev(1), rev(2), rev(3)] } } as never);
    await h.host.putProject({ commandId: 'b', id: 'b', title: 'b', status: 'active', goal: {}, settings: { specDefaults: [rev(1)] } } as never);
    const id = await h.mk('a');
    expect((await h.host.get({ id }))!.pin).toMatchObject({ defaultsRev: 3 });
    expect(await h.move(USER, id, 'b')).toMatchObject({ ok: true });
    expect((await h.host.get({ id }))!.pin).toMatchObject({ defaultsRev: 1 });
    expect(await h.move(USER, id, null)).toMatchObject({ ok: true });
    expect((await h.host.get({ id }))!.pin).toMatchObject({ defaultsRev: 0 });
  });

  it('the same value writes nothing', async () => {
    const h = await boot();
    await h.proj('p1');
    const id = await h.mk('p1');
    expect(await h.move(USER, id, 'p1')).toMatchObject({ ok: true });
    expect(await h.host.thread({ taskId: id })).toHaveLength(0);
  });

  it('refuses a session caller, an unknown project, an ended project and a running task', async () => {
    const h = await boot();
    await h.proj('p1');
    await h.proj('old', 'retired');
    const id = await h.mk();
    expect(await h.move(session, id, 'p1')).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.move(USER, id, 'nope')).toMatchObject({ ok: false, reason: 'no-such-project' });
    expect(await h.move(USER, id, 'old')).toMatchObject({ ok: false, reason: 'project-ended' });
    expect((await h.host.get({ id }))!.project).toBeNull();
  });
});
