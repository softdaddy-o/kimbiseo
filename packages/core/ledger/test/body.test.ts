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

  it('a new description replaces the filed request, so the next run is told the correction', async () => {
    const h = await boot();
    const id = await h.mk('local', { prompt: 'do not implement yet', description: 'Old text' });
    expect(await h.set(USER, id, 'Implement it')).toMatchObject({ ok: true });
    const body = (await h.host.get({ id }))!.body as Record<string, unknown>;
    expect(body).toEqual({ description: 'Implement it', replacedPrompt: 'do not implement yet' });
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

describe('V37 abilities: what a task needs from the profile of its runs', () => {
  const setAbilities = (h: Awaited<ReturnType<typeof boot>>, p: Principal, taskId: string, abilities: string[]) => h.as(p).setBody({ commandId: h.cid(), taskId, actor: 'user', abilities: abilities as never });

  it('the owner sets the need in vocabulary order without a duplicate; the description and other keys stay; one note and one event; no rev change', async () => {
    const h = await boot();
    const id = await h.mk();
    const before = (await h.host.get({ id }))!;
    expect(await setAbilities(h, USER, id, ['kim', 'shell', 'kim'])).toMatchObject({ ok: true, rev: before.rev });
    expect(await h.host.get({ id })).toMatchObject({ body: { description: 'Old text', keep: 1, abilities: ['shell', 'kim'] }, rev: before.rev });
    expect((await h.host.thread({ taskId: id })).map((e) => e.text)).toEqual(['abilities none -> shell, kim']);
    const ev = (await h.host.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.taskId === id && e.type === 'task.abilities.changed');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload).toMatchObject({ from: [], to: ['shell', 'kim'] });
  });

  it('the same need again writes nothing; an empty list clears the key; an unknown name and a session are refused', async () => {
    const h = await boot();
    const id = await h.mk();
    await setAbilities(h, USER, id, ['shell']);
    const n = (await h.host.thread({ taskId: id })).length;
    expect(await setAbilities(h, USER, id, ['shell'])).toMatchObject({ ok: true });
    expect((await h.host.thread({ taskId: id })).length).toBe(n);
    expect(await setAbilities(h, USER, id, [])).toMatchObject({ ok: true });
    expect((await h.host.get({ id }))!.body).not.toHaveProperty('abilities');
    await expect(setAbilities(h, USER, id, ['telepathy'])).rejects.toThrow();
    expect(await setAbilities(h, session, id, ['shell'])).toMatchObject({ ok: false, reason: 'not-owner' });
  });

  it('is allowed on a tracker-owned task (the need is our data, not the tracker text) and refused while a run holds the task', async () => {
    const h = await boot();
    const linked = await h.mk('tracker:jira');
    expect(await setAbilities(h, USER, linked, ['shell'])).toMatchObject({ ok: true });
    expect(await h.set(USER, linked, 'Mine')).toMatchObject({ ok: false, reason: 'tracker-owned' });
    const id = await h.mk();
    await h.host.transition({ commandId: h.cid(), taskId: id, event: 'run-start', rev: (await h.host.get({ id }))!.rev, actor: 'dispatcher', evidence: { runId: 'run-1' } });
    expect(await setAbilities(h, USER, id, ['shell'])).toMatchObject({ ok: false, reason: 'running-task' });
  });
});
