import { describe, expect, it } from 'vitest';
import { MAX_FEEDBACK_ITEM_TEXTS, MAX_FEEDBACK_TEXT, SYSTEM, USER } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { boot, get, mk, ok } from './helpers.js';
import type { H } from './helpers.js';

// Feedback requests (docs/architecture/feedback-requests.md 3): one describe per row of the state table, F1 to F5, and what is derived from the stored request.

const G1 = '0f8fad5b-d9cb-469f-a165-70867728950e';
const G2 = '1a8fad5b-d9cb-469f-a165-70867728950f';
const session: Principal = { kind: 'session', id: G1, credentialId: 'c1' };
const session2: Principal = { kind: 'session', id: G2, credentialId: 'c3' };
const declared: Principal = { kind: 'declared', id: G1, credentialId: null };
const coordinator: Principal = { kind: 'coordinator', id: G1, credentialId: 'c2' };
const unknown: Principal = { kind: 'unknown', id: null, credentialId: null };

const request = (over: Record<string, unknown> = {}) => ({ title: 'Design documents', intro: 'Say what is wrong.', items: [{ title: 'Combat', summary: 'How a fight goes.', link: 'https://docs.example/1', questions: ['Too long?'] }, { title: 'Growth' }], ...over });
const file = (h: H, p: Principal, taskId: string, over: Record<string, unknown> = {}, by = 'user') => h.as(p).fileFeedback({ commandId: h.cid(), taskId, by, feedback: request(over) });
const filed = async (h: H, taskId?: string, p = session): Promise<string> => ((await file(h, p, taskId ?? (await mk(h)).id)) as { id: string }).id;
const draft = (h: H, id: string, item: string, text: string, rev: number, p: Principal = USER) => h.as(p).draftFeedback({ commandId: h.cid(), id, by: 'user', item, text, rev });
const send = (h: H, id: string, items: Array<[string, string, number]>, p: Principal = USER, commandId = h.cid()) => h.as(p).sendFeedback({ commandId, id, by: 'user', items: items.map(([item, text, rev]) => ({ item, text, rev })) });
const close = (h: H, id: string, p: Principal, over: Record<string, unknown> = {}) => h.as(p).closeFeedback({ commandId: h.cid(), id, by: 'user', ...over });
const withdraw = (h: H, id: string, p: Principal, over: Record<string, unknown> = {}) => h.as(p).withdrawFeedback({ commandId: h.cid(), id, by: 'user', ...over });
const read = async (h: H, id: string, p: Principal = USER) => (await h.as(p).feedback({ id }))!;
const todo = async (h: H) => (await h.as(USER).todo({ actor: 'person:owner' })).filter((i) => i.kind === 'feedback');
const comments = async (h: H, taskId: string) => (await h.c.thread({ taskId, limit: 100 })).filter((e) => e.kind === 'comment');
const events = async (h: H) => (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type.startsWith('feedback.')).map((e) => e.type);

describe('F1: a session asks for feedback', () => {
  it('is stored as the bound caller, with numbered documents and nothing written; the task does not change', async () => {
    const h = await boot();
    const t = await mk(h);
    const before = await get(h, t.id);
    const id = await filed(h, t.id, declared);
    expect(await read(h, id)).toMatchObject({ taskId: t.id, turn: 'owner', items: 2, written: 0, drafts: 0, request: { v: 1, by: `declared:${G1}`, state: 'open', items: [{ id: '1', title: 'Combat', rev: 0, draft: null, texts: [] }, { id: '2', title: 'Growth', summary: null, link: null, questions: [] }] } });
    expect(await get(h, t.id)).toMatchObject({ state: before.state, rev: before.rev });
    expect(await events(h)).toEqual(['feedback.filed']);
  });
  it('refuses an unnamed caller, a host name, a list that does not match, an unknown and a finished task; the answer says what does not match', async () => {
    const h = await boot();
    const t = await mk(h);
    expect(await file(h, unknown, t.id)).toMatchObject({ reason: 'identity-required' });
    expect(await file(h, SYSTEM('dispatcher'), t.id, {}, 'dispatcher')).toMatchObject({ reason: 'caller-not-allowed' });
    expect(await file(h, session, t.id, { items: [] })).toMatchObject({ reason: 'evidence-invalid:feedback' });
    expect(await file(h, session, t.id, { items: [{ title: 'A', link: '/a/path' }] })).toMatchObject({ reason: 'evidence-invalid:feedback', detail: ['items.0.link: a full web address'] });
    expect(await file(h, session, t.id, { items: [{ title: 'A', link: 'javascript:alert(1)' }] })).toMatchObject({ reason: 'evidence-invalid:feedback' });
    expect(await file(h, session, '999')).toMatchObject({ reason: 'no-such-task' });
    const done = await mk(h);
    await ok(h.c.transition({ commandId: h.cid(), taskId: done.id, event: 'close', rev: done.rev, actor: 'user', evidence: { reason: 'x' } } as never));
    expect(await file(h, session, done.id)).toMatchObject({ reason: 'task-closed' });
    expect(await h.c.artifactsList({ kind: 'feedback', limit: 10 })).toEqual([]);
  });
  it('takes every full web address', async () => {
    const h = await boot();
    for (const link of ['https://docs.example', 'https://docs.example?x=1', 'http://pc.example:8794/#/doc/1/a', 'https://docs.example#top']) expect(await file(h, session, (await mk(h)).id, { items: [{ title: 'A', link }] }), link).toMatchObject({ ok: true });
  });
  it('a task has one open request at a time, and registerArtifact cannot file one', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    expect(await file(h, session2, t.id)).toMatchObject({ reason: 'open-feedback-exists', existing: id });
    await ok(withdraw(h, id, session));
    expect(await filed(h, t.id)).not.toBe(id);
    expect(await h.as(session).registerArtifact({ commandId: h.cid(), taskId: t.id, kind: 'feedback', path: 'x', hash: '', meta: {} } as never)).toMatchObject({ reason: 'kind-has-its-own-command' });
  });
});

describe('texts from before the request', () => {
  const at = '2029-06-01T08:00:00.000Z';
  const before = (h: H, taskId: string, items: Array<Record<string, unknown>>) => file(h, session, taskId, { items: items.map((i, n) => ({ title: `Document ${n + 1}`, ...i })) });

  it('a text that was sent before counts as written, and adds no entry; with all of them sent the turn is the requester\'s', async () => {
    const h = await boot();
    const t = await mk(h);
    const { id } = (await before(h, t.id, [{ sentBefore: { text: 'Too long.', at } }, {}])) as { id: string };
    expect(await read(h, id)).toMatchObject({ turn: 'owner', written: 1, drafts: 0 });
    expect(await comments(h, t.id)).toHaveLength(0);
    await send(h, id, [['2', 'Fine.', 0]]);
    expect(await read(h, id, session)).toMatchObject({ turn: 'requester', written: 2 });
  });

  it('a text that was typed before and not sent keeps the turn with the owner until the field is written once; only the owner reads it', async () => {
    const h = await boot();
    const { id } = (await before(h, (await mk(h)).id, [{ sentBefore: { text: 'Too long.', at }, typedBefore: 'And the end is weak.' }])) as { id: string };
    expect(await read(h, id)).toMatchObject({ turn: 'owner', written: 1, drafts: 1, request: { items: [{ typedBefore: 'And the end is weak.', draft: null }] } });
    for (const p of [session, coordinator]) expect(JSON.stringify(await read(h, id, p)) + JSON.stringify(await h.as(p).artifactsList({ kind: 'feedback' }))).not.toContain('the end is weak');
    expect(await close(h, id, session)).toMatchObject({ ok: false, reason: 'draft-not-sent' });
    await draft(h, id, '1', 'And the end is weak.', 0);
    await draft(h, id, '1', '', 1);
    expect(await read(h, id)).toMatchObject({ turn: 'requester', drafts: 0 });
    expect(await close(h, id, session)).toMatchObject({ ok: true });
  });

  it('a text from before counts in the limit of one document', async () => {
    const h = await boot();
    const full = 'x'.repeat(10_000);
    const { id } = (await before(h, (await mk(h)).id, [{ sentBefore: { text: full, at } }])) as { id: string };
    for (const rev of [0, 1, 2]) expect(await send(h, id, [['1', full, rev]])).toMatchObject({ ok: true });
    expect(await send(h, id, [['1', 'x', 3]])).toMatchObject({ ok: false, reason: 'item-full' });
  });

  it('a blank text or a time that is none is refused', async () => {
    const h = await boot();
    const t = await mk(h);
    for (const bad of [{ typedBefore: ' ' }, { sentBefore: { text: '', at } }, { sentBefore: { text: 'x', at: 'yesterday' } }, { sentBefore: { text: 'x' } }]) expect(await before(h, t.id, [bad])).toMatchObject({ ok: false, reason: 'evidence-invalid:feedback' });
  });
});

describe('F2: what the owner types is kept', () => {
  it('as typed, with a growing rev; the same again changes nothing and blank ends it; no event and no entry', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    expect(await draft(h, id, '1', ' too long \n', 0)).toMatchObject({ ok: true, rev: 1 });
    expect(await draft(h, id, '1', ' too long \n', 0)).toMatchObject({ ok: true, rev: 1 });
    expect((await read(h, id)).request.items[0]).toMatchObject({ draft: ' too long \n', rev: 1 });
    expect(await draft(h, id, '1', '  ', 1)).toMatchObject({ ok: true, rev: 2, at: null });
    expect((await read(h, id)).drafts).toBe(0);
    expect(await events(h)).toEqual(['feedback.filed']);
    expect(await comments(h, t.id)).toEqual([]);
  });
  it('a write made on an older rev is refused with what stands, so two devices never overwrite each other', async () => {
    const h = await boot();
    const id = await filed(h);
    await ok(draft(h, id, '1', 'phone', 0));
    expect(await draft(h, id, '1', 'desk', 0)).toMatchObject({ ok: false, reason: 'stale', current: { rev: 1, draft: 'phone' } });
    expect(await send(h, id, [['1', 'desk', 0]])).toMatchObject({ ok: false, reason: 'stale' });
    expect((await read(h, id)).request.items[0]).toMatchObject({ draft: 'phone', texts: [] });
    expect(await draft(h, id, '9', 'x', 0)).toMatchObject({ reason: 'no-such-item' });
    expect(await draft(h, id, '1', 'x'.repeat(MAX_FEEDBACK_TEXT + 1), 1)).toMatchObject({ reason: 'text-too-long' });
  });
  it('only the owner reads it: not a session, not a coordinator, and not through the list of files', async () => {
    const h = await boot();
    const id = await filed(h);
    await ok(draft(h, id, '1', 'secret', 0));
    for (const p of [session, coordinator, declared, SYSTEM('dispatcher')]) expect(await h.as(p).feedback({ id }), p.kind).toMatchObject({ drafts: 1, request: { items: [{ draft: null, draftAt: null }, {}] } });
    expect(JSON.stringify([await h.as(USER).artifactsGet({ id }), await h.as(session).artifactsList({ kind: 'feedback', limit: 10 })])).not.toContain('secret');
  });
});

describe('F3: the owner sends', () => {
  it('one text: stored as typed, one comment of the owner with the document named, and the item stays while another document has none', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    await ok(draft(h, id, '2', 'slow', 0));
    expect(await send(h, id, [['2', 'slow\nstart', 1]])).toMatchObject({ ok: true, turn: 'owner', revs: { 2: 2 } });
    expect(await read(h, id, session)).toMatchObject({ turn: 'owner', written: 1, drafts: 0, request: { items: [{ texts: [] }, { texts: [{ text: 'slow\nstart' }], draft: null, rev: 2 }] } });
    expect(await comments(h, t.id)).toMatchObject([{ by: 'user', text: 'Design documents\n\n2. Growth\nslow\nstart', ref: { feedbackId: id, items: ['2'] } }]);
    expect(await todo(h)).toMatchObject([{ id: `feedback:${id}`, title: 'Design documents', taskId: t.id, origin: { source: 'feedback', items: 2, written: 1, drafts: 0 } }]);
  });
  it('all at once: one comment, and the turn goes back to the session that asked; more can be added after that', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    expect(await send(h, id, [['1', 'one', 0], ['2', 'two', 0]])).toMatchObject({ ok: true, turn: 'requester' });
    expect(await comments(h, t.id)).toHaveLength(1);
    expect(await todo(h)).toEqual([]);
    await ok(draft(h, id, '1', 'and', 1));
    expect((await todo(h)).map((i) => i.id)).toEqual([`feedback:${id}`]); // typed and not sent: it is the owner's turn again
    expect(await send(h, id, [['1', 'and more', 2]])).toMatchObject({ ok: true, turn: 'requester' });
    expect((await read(h, id)).request.items[0]!.texts.map((x) => x.text)).toEqual(['one', 'and more']);
  });
  it('KimBiseo reads the entry that gives the turn back, not each one before it', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    await ok(send(h, id, [['1', 'one', 0]]));
    await ok(send(h, id, [['2', 'two', 0]]));
    expect((await h.c.ownerComments({ afterSeq: 0, limit: 10 })).rows.map((e) => [e.text, e.settled])).toEqual([['Design documents\n\n1. Combat\none', true], ['Design documents\n\n2. Growth\ntwo', false]]);
  });
  it('all or none: one refused text sends nothing', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    for (const [items, reason] of [[[['1', 'a', 0], ['2', ' ', 0]], 'answer-empty'], [[['1', 'a', 0], ['1', 'b', 0]], 'answer-shape'], [[['1', 'a', 0], ['3', 'b', 0]], 'no-such-item'], [[['1', 'x'.repeat(MAX_FEEDBACK_TEXT + 1), 0]], 'text-too-long']] as const) {
      expect(await send(h, id, items as never)).toMatchObject({ ok: false, reason });
    }
    expect(await read(h, id)).toMatchObject({ written: 0 });
    expect(await comments(h, t.id)).toEqual([]);
    for (let n = 0; n < MAX_FEEDBACK_ITEM_TEXTS / MAX_FEEDBACK_TEXT; n++) await ok(send(h, id, [['1', 'x'.repeat(MAX_FEEDBACK_TEXT), n]]));
    expect(await send(h, id, [['1', 'y', 4]])).toMatchObject({ reason: 'item-full' });
  });
  it('only the owner; the same command again gives the same answer and stores nothing twice', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    for (const p of [session, coordinator, declared, unknown]) {
      expect(await send(h, id, [['1', 'x', 0]], p), p.kind).toMatchObject({ reason: 'not-owner' });
      expect(await draft(h, id, '1', 'x', 0, p), p.kind).toMatchObject({ reason: 'not-owner' });
    }
    const first = await send(h, id, [['1', 'x', 0]], USER, 'web:1');
    expect(first).toMatchObject({ ok: true });
    expect(await send(h, id, [['1', 'x', 0]], USER, 'web:1')).toEqual(first);
    expect(await send(h, id, [['1', 'x', 0]], session, 'web:1')).toMatchObject({ reason: 'not-owner' });
    expect(await comments(h, t.id)).toHaveLength(1);
  });
  it('a finished task is open again with the words', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    await ok(h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'close', rev: (await get(h, t.id)).rev, actor: 'user', evidence: { reason: 'x' } } as never));
    await ok(send(h, id, [['1', 'one', 0]]));
    expect(await get(h, t.id)).toMatchObject({ state: 'ready', nextStep: { text: 'Design documents\n\n1. Combat\none' } });
  });
});

describe('F4 and F5: the end', () => {
  it('the owner says that this is all with documents left; nothing can be written after that', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    await ok(draft(h, id, '1', 'one', 0));
    expect(await close(h, id, USER)).toMatchObject({ reason: 'draft-not-sent' });
    await ok(send(h, id, [['1', 'one', 1]]));
    await ok(close(h, id, USER));
    expect(await read(h, id)).toMatchObject({ turn: null, request: { state: 'closed', closedBy: 'user' } });
    expect(await todo(h)).toEqual([]);
    expect(await send(h, id, [['2', 'two', 0]])).toMatchObject({ reason: 'not-open', current: { state: 'closed' } });
    expect(await draft(h, id, '2', 'two', 0)).toMatchObject({ reason: 'not-open' });
    expect((await h.c.thread({ taskId: t.id, limit: 100 })).filter((e) => e.kind === 'system' && e.text.includes('feedback.closed'))).toHaveLength(1);
  });
  it('the requester closes only when every document has a text; another session never', async () => {
    const h = await boot();
    const id = await filed(h);
    expect(await close(h, id, session)).toMatchObject({ reason: 'owner-turn' });
    await ok(send(h, id, [['1', 'one', 0], ['2', 'two', 0]]));
    expect(await close(h, id, session2)).toMatchObject({ reason: 'not-owner' });
    await ok(close(h, id, session, { reason: 'read' }));
    expect(await read(h, id)).toMatchObject({ request: { state: 'closed', closedBy: `session:${G1}`, closeReason: 'read' } });
    expect(await withdraw(h, id, session)).toMatchObject({ reason: 'not-open' });
  });
  it('a request that is taken back keeps every word, also the ones that were not sent', async () => {
    const h = await boot();
    const id = await filed(h);
    await ok(send(h, id, [['1', 'one', 0]]));
    await ok(draft(h, id, '2', 'half', 0));
    expect(await withdraw(h, id, session2)).toMatchObject({ reason: 'not-owner' });
    await ok(withdraw(h, id, session, { reason: 'wrong list' }));
    expect(await read(h, id)).toMatchObject({ turn: null, request: { state: 'withdrawn', closeReason: 'wrong list', items: [{ texts: [{ text: 'one' }] }, { draft: 'half' }] } });
    expect(await events(h)).toEqual(['feedback.filed', 'feedback.sent', 'feedback.withdrawn']);
  });
  it('a stored row that is damaged gives no item, no text and no crash', async () => {
    const h = await boot();
    const id = await filed(h);
    await h.storage.namespace('ledger').transaction((tx) => tx.update('artifacts', id, { meta: { v: 9, state: 'open', words: 'secret' } }));
    expect(await todo(h)).toEqual([]);
    expect(await h.as(USER).feedback({ id })).toBeNull();
    expect((await h.c.artifactsGet({ id }))!.meta).toEqual({ unreadable: true });
    expect(await send(h, id, [['1', 'x', 0]])).toMatchObject({ reason: 'unreadable' });
  });
});
