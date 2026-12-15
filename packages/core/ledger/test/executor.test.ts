import { describe, expect, it } from 'vitest';
import { USER, effectiveExecutor, ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { T0 } from './helpers.js';

// V25 (dual-execution.md, X1): the owner or a coordinator sets who works a task. A session or a declared name is refused; a task that a run holds keeps its value.

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const session: Principal = { kind: 'session', id: GUID, credentialId: 'c1' };
const declared: Principal = { kind: 'declared', id: GUID, credentialId: null };
const coordinator: Principal = { kind: 'coordinator', id: GUID, credentialId: 'c2' };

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
  const set = (p: Principal, taskId: string, executor: 'kim' | 'external' | 'session' | null, reason = '') => as(p).setExecutor({ commandId: cid(), taskId, actor: 'user', executor, reason });
  return { host, cid, mk, set };
}

describe('V25 set-executor (the old name of set-assignees, A1)', () => {
  it('the owner sets and clears it: the value, one note by the actor, one event, and no rev change', async () => {
    const h = await boot();
    const id = await h.mk();
    const before = (await h.host.get({ id }))!;
    expect(before.executor).toBeNull();
    expect(await h.set(USER, id, 'external', 'my own fix')).toMatchObject({ ok: true, taskId: id, state: before.state, rev: before.rev });
    expect(await h.host.get({ id })).toMatchObject({ executor: 'external', assignees: ['session:*', 'llm:*', 'person:*'], rev: before.rev });
    expect((await h.host.thread({ taskId: id })).map((e) => [e.by, e.kind, e.text])).toEqual([['user', 'note', 'assignees inherit -> session:*, llm:*, person:*: my own fix']]);
    const last = (await h.host.transitions({ taskId: id })).at(-1)!;
    expect(last).toMatchObject({ rule: 'V25', event: 'set-assignees', actor: 'user' });
    const events = (await h.host.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.taskId === id && e.type === 'task.assignees.changed');
    expect(events.map((e) => e.payload)).toMatchObject([{ from: null, to: ['session:*', 'llm:*', 'person:*'] }]);
    expect(await h.set(USER, id, null)).toMatchObject({ ok: true });
    expect((await h.host.get({ id }))!).toMatchObject({ executor: null, assignees: null });
  });

  it('the same value again changes nothing (no note, no event); a coordinator may set it', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.set(coordinator, id, 'kim');
    const again = await h.set(USER, id, 'kim');
    expect(again).toMatchObject({ ok: true });
    expect(await h.host.thread({ taskId: id })).toHaveLength(1);
    expect((await h.host.thread({ taskId: id }))[0]!.by).toBe(`coordinator:${GUID}`);
  });

  it('a session or a declared name is refused, and so is a bad value', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.set(session, id, 'external')).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.set(declared, id, 'external')).toMatchObject({ ok: false, reason: 'not-owner' });
    expect((await h.host.get({ id }))!.executor).toBeNull();
    await expect(h.set(USER, id, 'robot' as never)).rejects.toThrow();
  });

  it('a task that a run holds is refused; the generic transition command does not carry the event', async () => {
    const h = await boot();
    const id = await h.mk();
    const t = (await h.host.get({ id }))!;
    expect(await h.host.transition({ commandId: h.cid(), taskId: id, event: 'run-start', rev: t.rev, actor: 'dispatcher', evidence: { runId: 'r1' } })).toMatchObject({ ok: true });
    expect(await h.set(USER, id, 'external')).toMatchObject({ ok: false, reason: 'running-task' });
    await expect(h.host.transition({ commandId: h.cid(), taskId: id, event: 'set-assignees' as never, rev: 0, actor: 'user', evidence: {} })).rejects.toThrow();
  });

  it('a project carries the default and the task value wins; the effective value is derived, never stored', async () => {
    const h = await boot();
    const put = await h.host.putProject({ commandId: h.cid(), id: 'p1', title: 'own fixes', status: 'active', goal: {}, settings: { executor: 'external' } } as never);
    expect(put).toMatchObject({ ok: true });
    const project = (await h.host.projects({})).find((p) => p.id === 'p1')!;
    expect(project.settings).toMatchObject({ executor: 'external', assignees: ['session:*', 'llm:*', 'person:*'] });
    const id = await h.mk('p1');
    const task = (await h.host.get({ id }))!;
    expect(task.assignees).toBeNull();
    expect(effectiveExecutor(task, project)).toBe('external');
    await h.set(USER, id, 'kim');
    expect(effectiveExecutor((await h.host.get({ id }))!, project)).toBe('kim');
    expect(effectiveExecutor({ assignees: null }, null)).toBe('kim');
  });
});

describe('executor `session` is the old name of `external`', () => {
  it('a request that says session is stored as external, for a task and for a project', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.set(USER, id, 'session')).toMatchObject({ ok: true });
    expect(await h.host.get({ id })).toMatchObject({ executor: 'external' });
    await h.host.putProject({ commandId: h.cid(), id: 'old', title: 'old', status: 'active', goal: {}, settings: { executor: 'session' } } as never);
    expect((await h.host.projects({ id: 'old' }))[0]!.settings).toMatchObject({ executor: 'external' });
  });
});
