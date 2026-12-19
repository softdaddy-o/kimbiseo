import { describe, expect, it } from 'vitest';
import { USER, ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { T0 } from './helpers.js';

// V37 (web-edit.md): the owner or a coordinator sets the description of the request text of a local task; the compare of `expect` and the two refusals.

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const session: Principal = { kind: 'session', id: GUID, credentialId: 'c1' };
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
  const mk = async (origin = 'local', body: Record<string, unknown> = { description: 'Old text', keep: 1 }): Promise<string> => {
    const r = await host.create({ commandId: cid(), title: 'T', body, lane: 'normal', actor: origin === 'local' ? 'user' : origin, ack: 'auto', state: 'ready', project: null, blockedBy: [], origin });
    if (!r.ok) throw new Error(r.reason);
    return r.id;
  };
  const set = (p: Principal, taskId: string, description: string, expectText?: string) => as(p).setBody({ commandId: cid(), taskId, actor: 'user', description, ...(expectText !== undefined ? { expect: expectText } : {}) });
  return { host, as, cid, mk, set };
}

describe('V37 set-body', () => {
  it('the owner sets the description: the other body keys stay, one note, one event, no rev change', async () => {
    const h = await boot();
    const id = await h.mk();
    const before = (await h.host.get({ id }))!;
    expect(await h.set(USER, id, 'New text', 'Old text')).toMatchObject({ ok: true, rev: before.rev });
    expect(await h.host.get({ id })).toMatchObject({ body: { description: 'New text', keep: 1 }, rev: before.rev });
    expect((await h.host.thread({ taskId: id })).map((e) => [e.by, e.kind])).toEqual([['user', 'note']]);
    const ev = (await h.host.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.taskId === id && e.type === 'task.body.changed');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload).toMatchObject({ from: 'Old text', to: 'New text' });
  });

  it('the same text again changes nothing; a coordinator may; a session may not', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.set(USER, id, 'Old text')).toMatchObject({ ok: true });
    expect(await h.host.thread({ taskId: id })).toEqual([]);
    expect(await h.set(coordinator, id, 'By the coordinator')).toMatchObject({ ok: true });
    expect(await h.set(session, id, 'By a session')).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.host.get({ id })).toMatchObject({ body: { description: 'By the coordinator' } });
  });

  it('a different stored text refuses with stale and writes nothing', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.set(USER, id, 'Mine', 'What the page saw')).toMatchObject({ ok: false, reason: 'stale' });
    expect(await h.host.get({ id })).toMatchObject({ body: { description: 'Old text' } });
  });

  it('a tracker-owned task and a task that a run holds are refused', async () => {
    const h = await boot();
    const linked = await h.mk('tracker:jira');
    expect(await h.set(USER, linked, 'Mine')).toMatchObject({ ok: false, reason: 'tracker-owned' });
    const id = await h.mk();
    await h.host.transition({ commandId: h.cid(), taskId: id, event: 'run-start', rev: (await h.host.get({ id }))!.rev, actor: 'dispatcher', evidence: { runId: 'run-1' } });
    expect(await h.set(USER, id, 'Mine')).toMatchObject({ ok: false, reason: 'running-task' });
  });

  it('a limit: more than 20000 characters is refused', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.set(USER, id, 'x'.repeat(20001))).toMatchObject({ ok: false });
  });

  it('setTitle with expect: a different stored title refuses with stale', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.as(USER).setTitle({ commandId: h.cid(), taskId: id, actor: 'user', title: 'Mine', expect: 'Not the title' })).toMatchObject({ ok: false, reason: 'stale' });
    expect(await h.as(USER).setTitle({ commandId: h.cid(), taskId: id, actor: 'user', title: 'Mine', expect: 'T' })).toMatchObject({ ok: true });
  });
});
