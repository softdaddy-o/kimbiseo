import { describe, expect, it } from 'vitest';
import { boot, mk } from './helpers.js';

// A p4 change list as a `change` artifact: its intent (deliverable or prototype) and state decide whether it is a hand-in request.

async function reg(h: Awaited<ReturnType<typeof boot>>, taskId: string, by: string, meta: Record<string, unknown>) {
  return h.c.registerArtifact({ commandId: h.cid(), taskId, kind: 'change', path: 'cl', by, meta: { vcs: 'p4', ref: '100', ...meta } });
}
const checks = { shelved: true, built: true, tested: true, reviewedBy: 'reviewer' };

describe('p4 change lists', () => {
  it('a first registration without intent is a prototype and cannot be made ready', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    expect(await reg(h, t.id, 'worker', { state: 'shelved', description: 'd' })).toMatchObject({ ok: true });
    expect(await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks })).toMatchObject({ ok: false, reason: 'change-prototype-not-ready' });
    expect(await h.c.submitRequests({})).toEqual([]);
  });

  it('a deliverable needs its basis; a run may register one first, only the user or coordinator may turn a prototype into one', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    expect(await reg(h, t.id, 'worker', { state: 'shelved', intent: 'deliverable' })).toMatchObject({ ok: false, reason: 'change-basis-missing' });
    expect(await reg(h, t.id, 'worker', { state: 'shelved', intent: 'prototype', description: 'd' })).toMatchObject({ ok: true });
    expect(await reg(h, t.id, 'worker', { state: 'shelved', intent: 'deliverable', basis: 'T-1' })).toMatchObject({ ok: false, reason: 'change-intent-needs-user' });
    expect(await reg(h, t.id, 'user', { state: 'shelved', intent: 'deliverable', basis: 'T-1' })).toMatchObject({ ok: true });
    // later registrations keep the intent
    expect(await reg(h, t.id, 'worker', { state: 'shelved' })).toMatchObject({ ok: true });
    expect(await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks })).toMatchObject({ ok: true });
    expect(await h.c.submitRequests({})).toHaveLength(1);
  });

  it('ready needs every check, an earlier shelved registration and a reviewer other than the author', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    expect(await reg(h, t.id, 'worker', { state: 'submit_ready', intent: 'deliverable', basis: 'T-1', checks })).toMatchObject({ ok: false, reason: 'change-not-shelved' });
    await reg(h, t.id, 'worker', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' });
    expect(await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks: { ...checks, built: false } })).toMatchObject({ ok: false, reason: 'change-checks-incomplete' });
    expect(await reg(h, t.id, 'worker', { state: 'submit_ready', checks })).toMatchObject({ ok: false, reason: 'change-self-review' });
    expect(await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks: { ...checks, reviewedBy: 'worker' } })).toMatchObject({ ok: false, reason: 'change-self-review' });
    expect(await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks })).toMatchObject({ ok: true });
  });

  it('a coordinator that registers for a worker names the author: the registrant is not the author, the named worker is', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    // only the owner or a coordinator names another author
    expect(await reg(h, t.id, 'worker2', { state: 'shelved', intent: 'deliverable', basis: 'T-1', author: 'worker' })).toMatchObject({ ok: false, reason: 'change-author-invalid' });
    expect(await reg(h, t.id, 'coordinator', { state: 'shelved', intent: 'deliverable', basis: 'T-1', author: '', description: 'd' })).toMatchObject({ ok: false, reason: 'change-author-invalid' });
    expect(await reg(h, t.id, 'coordinator', { state: 'shelved', intent: 'deliverable', basis: 'T-1', author: 'worker', description: 'd' })).toMatchObject({ ok: true });
    // the same registrant (the coordinator) now registers the independent review: allowed, the author is the worker
    expect(await reg(h, t.id, 'coordinator', { state: 'submit_ready', checks: { ...checks, reviewedBy: 'worker' } })).toMatchObject({ ok: false, reason: 'change-self-review' });
    expect(await reg(h, t.id, 'worker', { state: 'submit_ready', checks })).toMatchObject({ ok: false, reason: 'change-self-review' });
    expect(await reg(h, t.id, 'coordinator', { state: 'submit_ready', checks })).toMatchObject({ ok: true });
    expect(await h.c.submitRequests({})).toHaveLength(1);
    // without an author the registrant stays the author (the old rule)
    const u = await mk(h, { title: 'y' });
    await reg(h, u.id, 'coordinator', { ref: '101', state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' });
    expect(await reg(h, u.id, 'coordinator', { ref: '101', state: 'submit_ready', checks })).toMatchObject({ ok: false, reason: 'change-self-review' });
  });

  it('a later registration that names an author (owner or coordinator) replaces the earlier registrants as the author source, and the replaced ones are recorded', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    // the coordinator first registered it without an author: it is the author, so it cannot review
    await reg(h, t.id, 'coordinator', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' });
    expect(await reg(h, t.id, 'coordinator', { state: 'submit_ready', checks })).toMatchObject({ ok: false, reason: 'change-self-review' });
    // a later registration naming the worker replaces it
    expect(await reg(h, t.id, 'coordinator', { state: 'shelved', author: 'worker' })).toMatchObject({ ok: true });
    const thread = await h.c.thread({ taskId: t.id });
    const line = thread.map((e) => e.text).find((x) => x.includes('change.author'));
    expect(JSON.parse(line as string)).toEqual({ event: 'change.author', ref: '100', author: 'worker', by: 'coordinator', replaced: ['coordinator'] });
    expect(await reg(h, t.id, 'coordinator', { state: 'submit_ready', checks: { ...checks, reviewedBy: 'worker' } })).toMatchObject({ ok: false, reason: 'change-self-review' });
    expect(await reg(h, t.id, 'coordinator', { state: 'submit_ready', checks })).toMatchObject({ ok: true });
    // an author named by a plain caller (itself) does not replace anybody; without an author the registrant counts as before
    const u = await mk(h, { title: 'y' });
    await reg(h, u.id, 'worker', { ref: '102', state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' });
    await reg(h, u.id, 'worker2', { ref: '102', state: 'shelved', author: 'worker2' });
    expect(await reg(h, u.id, 'reviewer', { ref: '102', state: 'submit_ready', checks: { ...checks, reviewedBy: 'worker' } })).toMatchObject({ ok: false, reason: 'change-self-review' });
    expect(await reg(h, u.id, 'reviewer', { ref: '102', state: 'submit_ready', checks: { ...checks, reviewedBy: 'worker2' } })).toMatchObject({ ok: false, reason: 'change-self-review' });
    // a coordinator naming worker3 as the author replaces both
    await reg(h, u.id, 'coordinator', { ref: '102', state: 'shelved', author: 'worker3' });
    expect(await reg(h, u.id, 'reviewer', { ref: '102', state: 'submit_ready', checks: { ...checks, reviewedBy: 'worker' } })).toMatchObject({ ok: true });
  });

  it('an author is named only by an opened or shelved registration: any other state with an author is refused and changes nothing', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    await reg(h, t.id, 'coordinator', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd', author: 'worker' });
    for (const state of ['submit_ready', 'submitted', 'withdrawn']) {
      expect(await reg(h, t.id, 'coordinator', { state, author: 'other', ...(state === 'submit_ready' ? { checks } : {}) })).toMatchObject({ ok: false, reason: 'change-author-state' });
    }
    // the author set is still {worker}: the coordinator that registered the shelved list may record the review, the worker may not
    expect(await reg(h, t.id, 'worker', { state: 'submit_ready', checks })).toMatchObject({ ok: false, reason: 'change-self-review' });
    expect(await reg(h, t.id, 'coordinator', { state: 'submit_ready', checks })).toMatchObject({ ok: true });
  });

  it('the same command replayed gives the same answer and writes no second registration or thread line', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    await reg(h, t.id, 'coordinator', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' });
    const commandId = h.cid();
    const send = () => h.c.registerArtifact({ commandId, taskId: t.id, kind: 'change', path: 'cl', by: 'coordinator', meta: { vcs: 'p4', ref: '100', state: 'shelved', author: 'worker' } });
    const first = await send();
    expect(first).toMatchObject({ ok: true });
    expect(await send()).toEqual(first);
    expect((await h.c.artifactsList({ taskId: t.id, kind: 'change' }))).toHaveLength(2);
    expect((await h.c.thread({ taskId: t.id })).filter((e) => e.text.includes('change.author'))).toHaveLength(1);
  });

  it('the latest state per change list decides; submitted or demoted lists leave the requests', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    await reg(h, t.id, 'worker', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' });
    await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks });
    expect((await h.c.submitRequests({})).map((r) => r.ref)).toEqual(['100']);
    await reg(h, t.id, 'worker', { state: 'shelved' });
    expect(await h.c.submitRequests({})).toEqual([]);
    await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks });
    await reg(h, t.id, 'poller', { state: 'submitted' });
    expect(await h.c.submitRequests({})).toEqual([]);
  });

  it('a description with an excluded phrase is refused as ready and hidden from the requests', async () => {
    const h = await boot({ submitExclude: ['proto'] });
    const t = await mk(h, { title: 'x' });
    await reg(h, t.id, 'worker', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'a Proto trial' });
    expect(await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks })).toMatchObject({ ok: false, reason: 'change-description-excluded' });
    // the description can be corrected by a later registration
    await reg(h, t.id, 'worker', { state: 'shelved', description: 'real change' });
    expect(await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks })).toMatchObject({ ok: true });
    expect(await h.c.submitRequests({})).toHaveLength(1);
  });

  it('a list that was handed in or withdrawn is reopened only by the user or the coordinator', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    await reg(h, t.id, 'worker', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' });
    await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks });
    await reg(h, t.id, 'poller', { state: 'submitted' });
    expect(await reg(h, t.id, 'worker', { state: 'shelved' })).toMatchObject({ ok: false, reason: 'change-closed' });
    expect(await reg(h, t.id, 'user', { state: 'shelved' })).toMatchObject({ ok: true });
    expect(await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks })).toMatchObject({ ok: true });
  });

  it('anyone who registered the list as opened or shelved cannot review it', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    await reg(h, t.id, 'worker', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' });
    await reg(h, t.id, 'worker2', { state: 'shelved' });
    expect(await reg(h, t.id, 'worker2', { state: 'submit_ready', checks })).toMatchObject({ ok: false, reason: 'change-self-review' });
    expect(await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks: { ...checks, reviewedBy: 'worker2' } })).toMatchObject({ ok: false, reason: 'change-self-review' });
    expect(await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks })).toMatchObject({ ok: true });
  });

  it('the order of registrations is the list own counter, so equal times do not matter, and the number must be a plain CL number', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    await reg(h, t.id, 'worker', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' });
    await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks });
    await reg(h, t.id, 'user', { state: 'withdrawn' }); // same clock reading as the line before
    expect(await h.c.submitRequests({})).toEqual([]);
    expect(await reg(h, t.id, 'worker', { state: 'shelved', ref: ' 100' })).toMatchObject({ ok: false, reason: 'change-ref-invalid' });
    expect(await reg(h, t.id, 'worker', { state: 'shelved', ref: '0100' })).toMatchObject({ ok: false, reason: 'change-ref-invalid' });
  });

  it('an exclude list that cannot be read stops hand-in requests (fails closed)', async () => {
    const h = await boot({ submitExclude: 'unreadable' });
    const t = await mk(h, { title: 'x' });
    await reg(h, t.id, 'worker', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' });
    expect(await reg(h, t.id, 'reviewer', { state: 'submit_ready', checks })).toMatchObject({ ok: false, reason: 'change-exclude-unreadable' });
    expect(await h.c.submitRequests({})).toEqual([]);
  });

  it('other version control systems keep the loose rule', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    expect(await h.c.registerArtifact({ commandId: h.cid(), taskId: t.id, kind: 'change', path: 'c', meta: { vcs: 'git', ref: 'abc', state: 'open' } })).toMatchObject({ ok: true });
    expect(await h.c.submitRequests({})).toEqual([]);
  });

  it('an unknown state or intent is refused', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'x' });
    expect(await reg(h, t.id, 'worker', { state: 'weird' })).toMatchObject({ ok: false, reason: 'change-state-invalid' });
    expect(await reg(h, t.id, 'worker', { state: 'shelved', intent: 'maybe' })).toMatchObject({ ok: false, reason: 'change-intent-invalid' });
  });
});
