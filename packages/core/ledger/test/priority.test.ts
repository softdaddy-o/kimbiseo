import { describe, expect, it } from 'vitest';
import { USER, ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { EXTERNAL_FIELDS, createLedger, externalFieldViolations } from '@kimbiseo/ledger';
import { T0 } from './helpers.js';

// V24 (core-schema 5.3): the owner or a coordinator sets a task's priority with a reason. The actor is the bound principal, so a session or a declared name is refused.

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const session: Principal = { kind: 'session', id: GUID, credentialId: 'c1' };
const declared: Principal = { kind: 'declared', id: GUID, credentialId: null };
const coordinator: Principal = { kind: 'coordinator', id: GUID, credentialId: 'c2' };
const unknown: Principal = { kind: 'unknown', id: null, credentialId: null };

async function boot() {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock: fixedClock(T0, 0), ids: sequentialIds('id') });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  let n = 0;
  const host = client(ledgerContract, t);
  const cid = () => `cmd-${++n}`;
  const as = (p: Principal) => client(ledgerContract, { call: (m, op, req) => t.call(m, op, req, { principal: p }) });
  const mk = async (state: 'backlog' | 'ready' = 'ready'): Promise<string> => {
    const r = await host.create({ commandId: cid(), title: 't', lane: 'normal', actor: 'user', ack: 'auto', state, project: null, blockedBy: [], origin: 'local' });
    if (!r.ok) throw new Error(r.reason);
    return r.id;
  };
  const set = (p: Principal, taskId: string, priority: number, reason = 'because') => as(p).setPriority({ commandId: cid(), taskId, actor: 'user', priority, reason });
  return { host, as, cid, mk, set };
}

describe('V24 set-priority', () => {
  it('the owner sets the priority: the value, one thread note by the actor, one event, and no rev change', async () => {
    const h = await boot();
    const id = await h.mk();
    const before = (await h.host.get({ id }))!;
    expect(before.priority).toBe(500);
    const r = await h.set(USER, id, 900, '  customer is waiting  ');
    expect(r).toMatchObject({ ok: true, taskId: id, state: before.state, rev: before.rev, priority: { from: 500, to: 900 } });
    expect(await h.host.get({ id })).toMatchObject({ priority: 900, rev: before.rev });
    const thread = (await h.host.thread({ taskId: id })).map((e) => [e.by, e.kind, e.text]);
    expect(thread).toEqual([['user', 'note', 'priority 500 -> 900: customer is waiting']]);
    const last = (await h.host.transitions({ taskId: id })).at(-1)!;
    expect(last).toMatchObject({ rule: 'V24', event: 'set-priority', actor: 'user' });
    const events = (await h.host.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.taskId === id && e.type === 'task.priority.changed');
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ from: 500, to: 900, reason: 'customer is waiting' });
  });

  it('a coordinator may set it and is named on the note; a done task may be changed too', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.set(coordinator, id, 100, 'low')).toMatchObject({ ok: true });
    expect((await h.host.thread({ taskId: id })).map((e) => e.by)).toEqual([`coordinator:${GUID}`]);
    await h.host.transition({ commandId: h.cid(), taskId: id, event: 'close', rev: (await h.host.get({ id }))!.rev, actor: 'user', evidence: { reason: 'done' } });
    expect(await h.set(USER, id, 200, 'after close')).toMatchObject({ ok: true, state: 'done' });
    expect((await h.host.get({ id }))!.priority).toBe(200);
  });

  it('a session, a declared name and an unknown caller are refused not-owner and nothing changes, even when the request says user', async () => {
    const h = await boot();
    const id = await h.mk();
    const before = (await h.host.get({ id }))!;
    for (const p of [session, declared, unknown]) expect(await h.set(p, id, 900), p.kind).toMatchObject({ ok: false, reason: 'not-owner' });
    // the ledger itself (no connection) judges the actor string it is given
    for (const actor of ['declared:x', 'session:x', 'unknown']) expect(await h.host.setPriority({ commandId: h.cid(), taskId: id, actor, priority: 900, reason: 'r' }), actor).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.host.setPriority({ commandId: h.cid(), taskId: id, actor: 'dispatcher', priority: 900, reason: 'r' })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    expect(await h.host.get({ id })).toEqual(before);
    expect(await h.host.thread({ taskId: id })).toEqual([]);
    expect((await h.host.transitions({ taskId: id })).map((t) => t.event)).toEqual(['create']);
  });

  it('refuses a value outside 0 to 1000, a non-integer, and an empty or long reason; nothing changes', async () => {
    const h = await boot();
    const id = await h.mk();
    const ledgerRefusal = (priority: number, reason: string) => h.host.setPriority({ commandId: h.cid(), taskId: id, actor: 'user', priority, reason });
    // the contract itself stops the range and the type; the evidence rules stop the reason
    await expect(ledgerRefusal(1001, 'r')).rejects.toThrow();
    await expect(ledgerRefusal(-1, 'r')).rejects.toThrow();
    await expect(ledgerRefusal(1.5, 'r')).rejects.toThrow();
    expect(await ledgerRefusal(10, '   ')).toMatchObject({ ok: false, reason: 'evidence-invalid:reason' });
    expect(await ledgerRefusal(10, '')).toMatchObject({ ok: false, reason: 'evidence-invalid:reason' });
    expect(await ledgerRefusal(10, 'x'.repeat(501))).toMatchObject({ ok: false, reason: 'evidence-invalid:reason' });
    expect(await ledgerRefusal(0, 'x'.repeat(500))).toMatchObject({ ok: true });
    expect(await ledgerRefusal(1000, 'top')).toMatchObject({ ok: true });
    expect((await h.host.get({ id }))!.priority).toBe(1000);
  });

  it('the generic transition command does not carry the event: only setPriority writes V24', async () => {
    const h = await boot();
    const id = await h.mk();
    await expect(h.host.transition({ commandId: h.cid(), taskId: id, event: 'set-priority' as never, rev: 0, actor: 'user', evidence: { priority: 7, reason: 'r' } })).rejects.toThrow();
    expect((await h.host.get({ id }))!.priority).toBe(500);
  });

  it('the same value again answers ok and writes no thread note and no event', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.set(USER, id, 700, 'first');
    const notes = (await h.host.thread({ taskId: id })).length;
    const events = (await h.host.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'task.priority.changed').length;
    expect(await h.set(USER, id, 700, 'again')).toMatchObject({ ok: true, priority: { from: 700, to: 700 } });
    expect((await h.host.thread({ taskId: id })).length).toBe(notes);
    expect((await h.host.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'task.priority.changed').length).toBe(events);
    expect((await h.host.get({ id }))!.priority).toBe(700);
  });

  it('a command id that is sent again answers the first result and does not write twice', async () => {
    const h = await boot();
    const id = await h.mk();
    const req = { commandId: 'same', taskId: id, actor: 'user', priority: 800, reason: 'r' };
    const a = await h.host.setPriority(req);
    const b = await h.host.setPriority(req);
    expect(b).toEqual(a);
    expect(await h.host.thread({ taskId: id })).toHaveLength(1);
  });

  it('works on a running task without discarding its run (rev is kept)', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.host.transition({ commandId: h.cid(), taskId: id, event: 'run-start', rev: (await h.host.get({ id }))!.rev, actor: 'dispatcher', evidence: { runId: 'run-1' } });
    const before = (await h.host.get({ id }))!;
    expect(await h.set(USER, id, 650, 'bump')).toMatchObject({ ok: true, state: 'running' });
    expect(await h.host.get({ id })).toMatchObject({ rev: before.rev, runId: 'run-1', priority: 650 });
  });

  it('answers no-such-task for an unknown id', async () => {
    const h = await boot();
    expect(await h.set(USER, 'nope', 1)).toMatchObject({ ok: false, reason: 'no-such-task' });
  });
});

describe('I8 with V24', () => {
  it('V22 may change every tracker field, V24 only the priority, any other rule none of them', () => {
    expect(EXTERNAL_FIELDS).toEqual(['title', 'body', 'priority']);
    expect(externalFieldViolations({ title: 'x', body: {}, priority: 1 }, 'V22')).toEqual([]);
    expect(externalFieldViolations({ priority: 1 }, 'V24')).toEqual([]);
    expect(externalFieldViolations({ title: 'x' }, 'V24')).toEqual(['I8']);
    expect(externalFieldViolations({ body: {} }, 'V24')).toEqual(['I8']);
    for (const rule of ['V2', 'V7', 'V17', 'V21', 'V23']) {
      expect(externalFieldViolations({ priority: 1 }, rule), rule).toEqual(['I8']);
      expect(externalFieldViolations({ state: 'ready' }, rule), rule).toEqual([]);
    }
  });
});
