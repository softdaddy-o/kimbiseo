import { describe, expect, it } from 'vitest';
import { USER, ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { T0 } from './helpers.js';

// ID1b (docs/architecture/caller-identity.md): the ledger records the caller of a connection, never the name the request carries.

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const session: Principal = { kind: 'session', id: GUID, credentialId: 'c1' };
const declared: Principal = { kind: 'declared', id: GUID, credentialId: null };
const coordinator: Principal = { kind: 'coordinator', id: GUID, credentialId: 'c2' };

async function boot() {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const logged: Array<Record<string, unknown>> = [];
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock: fixedClock(T0, 0), ids: sequentialIds('id'), logger: { info: (_m: string, f?: Record<string, unknown>) => void logged.push(f ?? {}) } });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  let n = 0;
  return {
    host: client(ledgerContract, t),
    as: (p: Principal) => client(ledgerContract, { call: (m, op, req) => t.call(m, op, req, { principal: p }) }),
    cid: () => `cmd-${++n}`,
    logged,
  };
}

describe('caller identity in the ledger', () => {
  it('a comment is recorded as the caller, whatever author the request names; the host keeps its own names', async () => {
    const h = await boot();
    const task = await h.host.create({ commandId: h.cid(), title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: null, blockedBy: [], origin: 'local' });
    const id = (task as { id: string }).id;
    await h.as(declared).addThread({ commandId: h.cid(), taskId: id, by: 'user', text: 'from a session' });
    await h.as(USER).addThread({ commandId: h.cid(), taskId: id, by: 'user', text: 'from the owner' });
    await h.host.addThread({ commandId: h.cid(), taskId: id, by: 'judgment', kind: 'note', text: 'from the host' });
    const thread = (await h.host.thread({ taskId: id })).map((e) => [e.by, e.text]);
    expect(thread).toEqual([
      [`declared:${GUID}`, 'from a session'],
      ['user', 'from the owner'],
      ['judgment', 'from the host'],
    ]);
    expect(h.logged).toContainEqual(expect.objectContaining({ event: 'identity.claim.overridden', op: 'ledger.addThread', claimed: 'user', principal: `declared:${GUID}` }));
  });

  it('a session still moves tasks as before (recording fails open), and its moves name it', async () => {
    const h = await boot();
    const r = await h.as(session).create({ commandId: h.cid(), title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: null, blockedBy: [], origin: 'local' });
    expect(r).toMatchObject({ ok: true });
    const id = (r as { id: string }).id;
    const held = await h.as(session).transition({ commandId: h.cid(), taskId: id, event: 'hold', rev: (r as { rev: number }).rev, actor: 'user', evidence: { reason: 'manual' } });
    expect(held).toMatchObject({ ok: true, state: 'held' });
    const actors = (await h.host.events({ afterSeq: 0 })).filter((e) => e.taskId === id).map((e) => e.actor);
    expect(actors).toContain(`session:${GUID}`);
    expect(actors).not.toContain('user');
  });

  it('the change-list owner checks take the owner or a coordinator, not a session that names itself user', async () => {
    const h = await boot();
    const task = await h.host.create({ commandId: h.cid(), title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: null, blockedBy: [], origin: 'local' });
    const id = (task as { id: string }).id;
    const reg = (p: Principal, meta: Record<string, unknown>) => h.as(p).registerArtifact({ commandId: h.cid(), taskId: id, kind: 'change', path: 'cl', by: 'user', meta: { vcs: 'p4', ref: '100', ...meta } });
    expect(await reg(declared, { state: 'shelved', intent: 'prototype', description: 'd' })).toMatchObject({ ok: true });
    expect(await reg(declared, { state: 'shelved', intent: 'deliverable', basis: 'T-1' })).toMatchObject({ ok: false, reason: 'change-intent-needs-user' });
    expect(await reg(session, { state: 'shelved', intent: 'deliverable', basis: 'T-1' })).toMatchObject({ ok: false, reason: 'change-intent-needs-user' });
    expect(await reg(coordinator, { state: 'shelved', intent: 'deliverable', basis: 'T-1' })).toMatchObject({ ok: true });
    const stored = (await h.host.artifactsList({ taskId: id, kind: 'change' })).map((a) => (a.meta as { by: string }).by);
    expect(stored).toEqual([`declared:${GUID}`, `coordinator:${GUID}`]);
  });
  it('an author is named by the bound principal, not by the claimed name: a session or a declared caller cannot name another author, a coordinator can', async () => {
    const h = await boot();
    const task = await h.host.create({ commandId: h.cid(), title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: null, blockedBy: [], origin: 'local' });
    const id = (task as { id: string }).id;
    const reg = (p: Principal, meta: Record<string, unknown>) => h.as(p).registerArtifact({ commandId: h.cid(), taskId: id, kind: 'change', path: 'cl', by: 'user', meta: { vcs: 'p4', ref: '100', state: 'shelved', intent: 'prototype', ...meta } });
    // `by: 'user'` is the claimed name; the bound principal decides
    expect(await reg(session, { author: 'worker' })).toMatchObject({ ok: false, reason: 'change-author-invalid' });
    expect(await reg(declared, { author: 'worker' })).toMatchObject({ ok: false, reason: 'change-author-invalid' });
    expect(await reg(coordinator, { author: 'worker' })).toMatchObject({ ok: true });
    expect((await h.host.artifactsList({ taskId: id, kind: 'change' })).map((a) => (a.meta as { author?: string }).author)).toEqual(['worker']);
  });
  it('the answer of a question names the caller in asks.answeredBy, not the name in its evidence', async () => {
    const h = await boot();
    const made = (await h.host.create({ commandId: h.cid(), title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: null, blockedBy: [], origin: 'local' })) as { id: string; rev: number };
    await h.host.transition({ commandId: h.cid(), taskId: made.id, event: 'run-start', rev: made.rev, actor: 'dispatcher', evidence: { runId: 'run-1' } });
    const live = (await h.host.get({ id: made.id }))!;
    await h.host.transition({ commandId: h.cid(), taskId: made.id, event: 'run-end:ask', rev: live.rev, actor: 'dispatcher', evidence: { runId: 'run-1', ask: { kind: 'direction', subject: 's', question: 'Which?', options: ['a', 'b'] } } });
    const ask = (await h.host.asks({ taskId: made.id, status: 'open' }))[0]!;
    const waiting = (await h.host.get({ id: made.id }))!;
    const r = await h.as(declared).transition({ commandId: h.cid(), taskId: made.id, event: 'answer', rev: waiting.rev, actor: 'user', evidence: { askId: ask.id, answer: { choice: 'a' }, answeredBy: 'user' } });
    expect(r).toMatchObject({ ok: true });
    expect((await h.host.asks({ taskId: made.id }))[0]).toMatchObject({ status: 'answered', answeredBy: `declared:${GUID}` });
    expect(h.logged).toContainEqual(expect.objectContaining({ event: 'identity.claim.overridden', op: 'ledger.transition', field: 'evidence.answeredBy', claimed: 'user' }));
  });

  it('a query is not rewritten or logged: its author filter stays, and the person name stands for every human author', async () => {
    const h = await boot();
    const a = await h.as(declared).addInbox({ commandId: h.cid(), by: 'user', text: 'from a session', channel: 'cli' });
    const b = await h.as(USER).addInbox({ commandId: h.cid(), by: 'user', text: 'from the owner', channel: 'cli' });
    const c = await h.host.addInbox({ commandId: h.cid(), by: 'someone-else', text: 'not a person', channel: 'cli' });
    for (const e of [a, b, c]) await h.host.applyJudgment({ commandId: h.cid(), site: 'inbox', actions: [{ op: 'drop', inboxId: e.id, reply: 'ok', reason: 'ack' }] });
    h.logged.length = 0;
    const asUser = await h.as(session).recentExchanges({ by: 'user', channel: 'cli', limit: 10 });
    expect(asUser.map((x) => x.text).sort()).toEqual(['from a session', 'from the owner']);
    const other = await h.as(session).recentExchanges({ by: 'someone-else', channel: 'cli', limit: 10 });
    expect(other.map((x) => x.text)).toEqual(['not a person']);
    expect(h.logged.filter((l) => l.event === 'identity.claim.overridden')).toEqual([]);
  });

  it('origin (an import naming itself) is refused for a worker, a session and a declared caller, allowed for the owner, a coordinator and the host; and only for a report', async () => {
    const h = await boot();
    await h.host.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: 'active' });
    const worker: Principal = { kind: 'worker', id: GUID, credentialId: 'c3' };
    for (const p of [worker, session, declared]) {
      expect(await h.as(p).registerArtifact({ commandId: h.cid(), projectId: 'p', kind: 'report', path: '/a.md', origin: 'import:roadmap' })).toMatchObject({ ok: false, reason: 'origin-not-allowed' });
      expect(await h.as(p).putMilestone({ commandId: h.cid(), id: 'm', projectId: 'p', order: 1, origin: 'import:roadmap' })).toMatchObject({ ok: false, reason: 'origin-not-allowed' });
    }
    expect(await h.as(worker).registerArtifact({ commandId: h.cid(), projectId: 'p', kind: 'report', path: '/a.md' })).toMatchObject({ ok: true });
    for (const [n, p] of [USER, coordinator].entries()) {
      expect(await h.as(p).putMilestone({ commandId: h.cid(), id: `m-${p.kind}`, projectId: 'p', order: n + 1, origin: 'import:roadmap' })).toMatchObject({ ok: true });
      expect(await h.as(p).registerArtifact({ commandId: h.cid(), projectId: 'p', kind: 'report', path: `/${p.kind}.md`, origin: 'import:roadmap' })).toMatchObject({ ok: true });
    }
    expect(await h.host.registerArtifact({ commandId: h.cid(), projectId: 'p', kind: 'report', path: '/host.md', origin: 'import:roadmap' })).toMatchObject({ ok: true });
    expect(await h.as(USER).registerArtifact({ commandId: h.cid(), projectId: 'p', kind: 'evidence', path: '/e.md', origin: 'import:roadmap' })).toMatchObject({ ok: false });
    expect(h.logged).toContainEqual(expect.objectContaining({ event: 'identity.origin.refused', op: 'ledger.putMilestone' }));
    // nothing the refused calls asked for was stored
    expect((await h.host.milestones({ projectId: 'p' })).map((m) => m.id).sort()).toEqual(['m-coordinator', 'm-user']);
  });
});
