import { describe, expect, it } from 'vitest';
import { actorOfCaller, askIdOfItem } from '@kimbiseo/contracts';
import { boot, get, mk, ns, ok, start, toAsking, tr } from './helpers.js';

// Unit AI-4 (action-items.md 3 T3 and T8, AI4): answering and handing over an item through the ledger.

const SESSION = 'session:7ffa0cb1-0000-4000-8000-000000000001';

describe('caller as actor', () => {
  it('the owner and a coordinator stand for the owner, a session for itself, others for nobody', () => {
    expect(actorOfCaller('user')).toBe('person:owner');
    expect(actorOfCaller('coordinator:abc')).toBe('person:owner');
    expect(actorOfCaller('session:abc')).toBe('session:abc');
    expect(actorOfCaller('declared:abc')).toBeNull();
    expect(actorOfCaller('declared:abc', { declared: true })).toBe('session:abc');
    expect(actorOfCaller('user', { owners: ['person:boss'] })).toBe('person:boss');
    expect(actorOfCaller('unknown')).toBeNull();
    expect(actorOfCaller('dispatcher')).toBeNull();
    expect(askIdOfItem('ask:x1')).toBe('x1');
    expect(askIdOfItem('change:100')).toBeNull();
  });
});

describe('ledger.answerTodo', () => {
  it('the owner answers a choice; the question is answered by the caller and the task goes on', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    const r = await h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${a.askId}`, actor: 'user', choice: 'a' });
    expect(r).toMatchObject({ ok: true, taskId: a.id });
    expect((await ns(h, 'asks', { id: a.askId }))[0]).toMatchObject({ status: 'answered', answeredBy: 'user', answer: { choice: 'a' } });
    expect((await get(h, a.id)).state).not.toBe('running');
    expect(await h.c.todo({})).toEqual([]);
  });

  it('refuses a derived item, a wrong shape, an unknown option and a question that is not open', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    const id = `ask:${a.askId}`;
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: 'change:100', actor: 'user', choice: 'a' })).toMatchObject({ ok: false, reason: 'item-not-answerable' });
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: id, actor: 'user' })).toMatchObject({ ok: false, reason: 'answer-shape' });
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: id, actor: 'user', choice: 'a', acceptRecommended: true })).toMatchObject({ ok: false, reason: 'answer-shape' });
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: id, actor: 'user', choice: 'z' })).toMatchObject({ ok: false, reason: 'invalid-choice' });
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: id, actor: 'user', acceptRecommended: true })).toMatchObject({ ok: false, reason: 'no-recommendation' });
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: 'ask:nope', actor: 'user', choice: 'a' })).toMatchObject({ ok: false, reason: 'no-such-item' });
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: id, actor: 'user', choice: 'a' }));
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: id, actor: 'user', choice: 'b' })).toMatchObject({ ok: false, reason: 'not-open' });
  });

  it('accepts the recommended option', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'asks' });
    const runId = await start(h, t.id);
    const r = await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject: 's', question: 'q', options: ['a', 'b'], recommend: 'b' } }));
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${r.askId}`, actor: 'user', acceptRecommended: true })).toMatchObject({ ok: true });
    expect((await ns(h, 'asks', { id: r.askId as string }))[0]).toMatchObject({ answer: { choice: 'b' } });
  });

  it('AI4: a session that the question is not addressed to is refused; the one it is addressed to may answer', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    const id = `ask:${a.askId}`;
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: id, actor: SESSION, choice: 'a' })).toMatchObject({ ok: false, reason: 'not-your-item' });
    await ok(h.c.assignTodo({ commandId: h.cid(), itemId: id, actor: 'user', to: SESSION }));
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: id, actor: 'session:other', choice: 'a' })).toMatchObject({ ok: false, reason: 'not-your-item' });
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: id, actor: SESSION, choice: 'a' })).toMatchObject({ ok: true });
  });

  it('S4: a declared session (no credential) can read its list but neither answer nor hand over', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    const id = `ask:${a.askId}`;
    const declared = 'declared:7ffa0cb1-0000-4000-8000-000000000001';
    await ok(h.c.assignTodo({ commandId: h.cid(), itemId: id, actor: 'user', to: SESSION }));
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: id, actor: declared, choice: 'a' })).toMatchObject({ ok: false, reason: 'principal-not-proven' });
    expect(await h.c.assignTodo({ commandId: h.cid(), itemId: id, actor: declared, to: 'person:lead' })).toMatchObject({ ok: false, reason: 'principal-not-proven' });
  });

  it('a repeat with the same command id gives the first result and writes nothing more; the same id with another option is told what stands', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    const commandId = h.cid();
    const first = await h.c.answerTodo({ commandId, itemId: `ask:${a.askId}`, actor: 'user', choice: 'a' });
    const before = (await ns(h, 'transitions')).length;
    expect(await h.c.answerTodo({ commandId, itemId: `ask:${a.askId}`, actor: 'user', choice: 'a' })).toEqual(first);
    expect(await h.c.answerTodo({ commandId, itemId: `ask:${a.askId}`, actor: 'user', choice: 'b' })).toMatchObject({ ok: false, reason: 'not-open', stands: { status: 'answered', answer: { choice: 'a' }, by: 'user' } });
    expect((await ns(h, 'transitions')).length).toBe(before);
  });
});

describe('the answer transition itself decides who may answer an addressed question (no gap between a check and the write)', () => {
  it('after a hand-over the old actor is refused by the transition, whatever it checked before', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    const id = `ask:${a.askId}`;
    const other = 'session:7ffa0cb1-0000-4000-8000-000000000002';
    await ok(h.c.assignTodo({ commandId: h.cid(), itemId: id, actor: 'user', to: SESSION }));
    // The session passed its check, then the owner handed the question over before the answer was written.
    await ok(h.c.assignTodo({ commandId: h.cid(), itemId: id, actor: 'user', to: other }));
    const t = await get(h, a.id);
    expect(await tr(h, a.id, 'answer', SESSION, { askId: a.askId, answer: { choice: 'a' } }, t.rev)).toMatchObject({ ok: false, reason: 'not-your-item' });
    expect(await tr(h, a.id, 'answer', 'declared:7ffa0cb1-0000-4000-8000-000000000002', { askId: a.askId, answer: { choice: 'a' } }, t.rev)).toMatchObject({ ok: false, reason: 'principal-not-proven' });
    expect((await ns(h, 'asks', { id: a.askId }))[0]).toMatchObject({ status: 'open', assignee: other });
    expect(await tr(h, a.id, 'answer', other, { askId: a.askId, answer: { choice: 'a' } }, t.rev)).toMatchObject({ ok: true });
  });

  it('a question addressed to nobody keeps its old rule (the caller of the user class answers)', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    const t = await get(h, a.id);
    expect(await tr(h, a.id, 'answer', SESSION, { askId: a.askId, answer: { choice: 'a' } }, t.rev)).toMatchObject({ ok: true });
  });

  it('the answer of a specification question is held to the same rule', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned', settings: {} }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } }));
    const spec = { goal: 'a failed sync is retried', detail: 'add a bounded retry to the sync job', output: { artifactKind: 'result' }, successCriteria: [{ id: 'c1', text: 'retried', required: true, check: { kind: 'file', path: 'out/result.md', exists: true } }], scope: { allow: ['src'], forbid: ['secrets/**'] } };
    await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec, recommend: {} }] } as never);
    const ask = (await ns(h, 'asks', { status: 'open' }))[0]!;
    await ok(h.c.assignTodo({ commandId: h.cid(), itemId: `ask:${ask.id as string}`, actor: 'user', to: SESSION }));
    expect(await h.c.answerSpecGap({ commandId: h.cid(), askId: ask.id as string, answer: { values: {} }, actor: 'session:7ffa0cb1-0000-4000-8000-000000000002' } as never)).toMatchObject({ ok: false, reason: 'not-your-item' });
  });
});

describe('ledger.answerTodo on a specification question and an acknowledgement', () => {
  it('a repeat of a specification answer with the same command id gives the first result', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned', settings: {} }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } }));
    const spec = { goal: 'a failed sync is retried', detail: 'add a bounded retry to the sync job', output: { artifactKind: 'result' }, successCriteria: [{ id: 'c1', text: 'retried', required: true, check: { kind: 'file', path: 'out/result.md', exists: true } }], scope: { allow: ['src'], forbid: ['secrets/**'] } };
    await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec, recommend: {} }] } as never);
    const ask = (await ns(h, 'asks', { status: 'open' }))[0]!;
    const commandId = h.cid();
    const first = await h.c.answerTodo({ commandId, itemId: `ask:${ask.id as string}`, actor: 'user', values: { budget: { maxTurns: 9, maxMinutes: 9 }, 'exceptions.other': { id: 'x-other', when: { kind: 'other' }, action: 'hold', reversible: true }, 'scope.forbid': ['secrets/**'] } });
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
    const before = (await ns(h, 'events')).length;
    expect(await h.c.answerTodo({ commandId, itemId: `ask:${ask.id as string}`, actor: 'user', values: { budget: { maxTurns: 9, maxMinutes: 9 }, 'exceptions.other': { id: 'x-other', when: { kind: 'other' }, action: 'hold', reversible: true }, 'scope.forbid': ['secrets/**'] } })).toEqual(first);
    expect((await ns(h, 'events')).length).toBe(before);
  });

  it('T5 stub: no question can be acknowledged until the notice kind exists', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${a.askId}`, actor: 'user', ack: true })).toMatchObject({ ok: false, reason: 'not-a-notice' });
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: 'ask:nope', actor: 'user', ack: true })).toMatchObject({ ok: false, reason: 'no-such-item' });
  });
});

describe('ledger.assignTodo (T8)', () => {
  it('the owner hands a question over; it then shows for the new actor only, with an event', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    const id = `ask:${a.askId}`;
    expect(await h.c.assignTodo({ commandId: h.cid(), itemId: id, actor: 'user', to: 'nonsense' })).toMatchObject({ ok: false, reason: 'ask-assignee-invalid' });
    expect(await h.c.assignTodo({ commandId: h.cid(), itemId: 'change:1', actor: 'user', to: SESSION })).toMatchObject({ ok: false, reason: 'item-not-assignable' });
    expect(await h.c.assignTodo({ commandId: h.cid(), itemId: id, actor: SESSION, to: SESSION })).toMatchObject({ ok: false, reason: 'not-your-item' });
    expect(await h.c.assignTodo({ commandId: h.cid(), itemId: id, actor: 'user', to: SESSION })).toMatchObject({ ok: true, assignee: SESSION });
    expect(await h.c.todo({})).toEqual([]);
    expect((await h.c.todo({ actor: SESSION })).map((i) => i.id)).toEqual([id]);
    expect((await ns(h, 'events', { type: 'todo.reassigned' })).length).toBe(1);
    // the current actor may pass it on
    expect(await h.c.assignTodo({ commandId: h.cid(), itemId: id, actor: SESSION, to: 'person:lead' })).toMatchObject({ ok: true, assignee: 'person:lead' });
  });
});
