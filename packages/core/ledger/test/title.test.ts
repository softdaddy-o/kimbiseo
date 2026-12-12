import { describe, expect, it } from 'vitest';
import { USER, ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger, externalFieldViolations } from '@kimbiseo/ledger';
import { T0 } from './helpers.js';

// V36 (core-schema 5.3): the owner or a coordinator renames a task. The actor is the bound principal, so a session or a declared name is refused.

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
  const mk = async (title = 'Old title'): Promise<string> => {
    const r = await host.create({ commandId: cid(), title, lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: null, blockedBy: [], origin: 'local' });
    if (!r.ok) throw new Error(r.reason);
    return r.id;
  };
  const set = (p: Principal, taskId: string, title: string, reason?: string) => as(p).setTitle({ commandId: cid(), taskId, actor: 'user', title, ...(reason !== undefined ? { reason } : {}) });
  return { host, as, cid, mk, set };
}

describe('V36 set-title', () => {
  it('the owner renames a task: the title, one thread note with the old and the new title, one event, and no rev change', async () => {
    const h = await boot();
    const id = await h.mk();
    const before = (await h.host.get({ id }))!;
    const r = await h.set(USER, id, '  New title  ', ' clearer ');
    expect(r).toMatchObject({ ok: true, taskId: id, state: before.state, rev: before.rev, title: { from: 'Old title', to: 'New title' } });
    expect(await h.host.get({ id })).toMatchObject({ title: 'New title', rev: before.rev });
    expect((await h.host.thread({ taskId: id })).map((e) => [e.by, e.kind, e.text])).toEqual([['user', 'note', 'title "Old title" -> "New title": clearer']]);
    expect((await h.host.transitions({ taskId: id })).at(-1)).toMatchObject({ rule: 'V36', event: 'set-title', actor: 'user' });
    const events = (await h.host.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.taskId === id && e.type === 'task.title.changed');
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ from: 'Old title', to: 'New title', reason: 'clearer' });
  });

  it('the reason is optional; the task list reads the new title at once', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.set(USER, id, 'Renamed')).toMatchObject({ ok: true });
    expect((await h.host.thread({ taskId: id })).map((e) => e.text)).toEqual(['title "Old title" -> "Renamed"']);
    expect((await h.host.find({ limit: 10, summary: true })).find((t) => t.id === id)!.title).toBe('Renamed');
  });

  it('a coordinator may rename and is named on the note; a done task and a running task may be renamed too, the run kept', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.set(coordinator, id, 'By the coordinator')).toMatchObject({ ok: true });
    expect((await h.host.thread({ taskId: id })).map((e) => e.by)).toEqual([`coordinator:${GUID}`]);
    await h.host.transition({ commandId: h.cid(), taskId: id, event: 'run-start', rev: (await h.host.get({ id }))!.rev, actor: 'dispatcher', evidence: { runId: 'run-1' } });
    const running = (await h.host.get({ id }))!;
    expect(await h.set(USER, id, 'While it runs')).toMatchObject({ ok: true, state: 'running' });
    expect(await h.host.get({ id })).toMatchObject({ rev: running.rev, runId: 'run-1', title: 'While it runs' });
    const other = await h.mk();
    await h.host.transition({ commandId: h.cid(), taskId: other, event: 'close', rev: (await h.host.get({ id: other }))!.rev, actor: 'user', evidence: { reason: 'done' } });
    expect(await h.set(USER, other, 'After close')).toMatchObject({ ok: true, state: 'done' });
  });

  it('a session, a declared name and an unknown caller are refused not-owner and nothing changes, even when the request says user', async () => {
    const h = await boot();
    const id = await h.mk();
    const before = (await h.host.get({ id }))!;
    for (const p of [session, declared, unknown]) expect(await h.set(p, id, 'Nope'), p.kind).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.host.setTitle({ commandId: h.cid(), taskId: id, actor: 'dispatcher', title: 'Nope' })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    expect(await h.host.get({ id })).toEqual(before);
    expect(await h.host.thread({ taskId: id })).toEqual([]);
  });

  it('refuses an empty, a long or a multi-line title and a long reason; nothing changes', async () => {
    const h = await boot();
    const id = await h.mk();
    for (const title of ['', '   ', 'x'.repeat(201), 'two\nlines', 'cr\rhere', 'tab\there', 'sep\u2028here']) expect(await h.set(USER, id, title), JSON.stringify(title)).toMatchObject({ ok: false, reason: 'evidence-invalid:title' });
    expect(await h.set(USER, id, 'ok', 'r'.repeat(501))).toMatchObject({ ok: false, reason: 'evidence-invalid:reason' });
    expect((await h.host.get({ id }))!.title).toBe('Old title');
    expect(await h.set(USER, id, 'x'.repeat(200))).toMatchObject({ ok: true });
  });

  it('the same title again answers ok and writes no thread note and no event; a sent-again command id writes once', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.set(USER, id, 'Old title')).toMatchObject({ ok: true, title: { from: 'Old title', to: 'Old title' } });
    expect(await h.host.thread({ taskId: id })).toEqual([]);
    expect((await h.host.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'task.title.changed')).toEqual([]);
    const req = { commandId: 'same', taskId: id, actor: 'user', title: 'Once' };
    expect(await h.host.setTitle(req)).toEqual(await h.host.setTitle(req));
    expect(await h.host.thread({ taskId: id })).toHaveLength(1);
  });

  it('the generic transition command does not carry the event, and an unknown id is no-such-task', async () => {
    const h = await boot();
    const id = await h.mk();
    await expect(h.host.transition({ commandId: h.cid(), taskId: id, event: 'set-title' as never, rev: 0, actor: 'user', evidence: { title: 'x' } })).rejects.toThrow();
    expect(await h.set(USER, 'nope', 'x')).toMatchObject({ ok: false, reason: 'no-such-task' });
  });
});

describe('I8 with V36', () => {
  it('V36 may change only the title of a linked task', () => {
    expect(externalFieldViolations({ title: 'x' }, 'V36')).toEqual([]);
    expect(externalFieldViolations({ priority: 1 }, 'V36')).toEqual(['I8']);
    expect(externalFieldViolations({ body: {} }, 'V36')).toEqual(['I8']);
  });
});
