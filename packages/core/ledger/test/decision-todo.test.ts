import { describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { boot, mk } from './helpers.js';
import type { H } from './helpers.js';

// Decision requests (decision-requests.md 5): the open decision is one `decide` item of the owner, and answering it decides it.

const G1 = '0f8fad5b-d9cb-469f-a165-70867728950e';
const session: Principal = { kind: 'session', id: G1, credentialId: 'c1' };
const opt = (label: string) => ({ label, pros: ['fast'], cons: ['risky'], effect: 'Does it.' });
const decision = (over: Record<string, unknown> = {}) => ({ question: 'Which settings?', context: 'ctx', options: [opt('Keep'), opt('Change')], recommend: 'B', recommendWhy: 'cheap', reversible: true, whyNow: 'The bake blocks the next build.', waitCost: 'The build stays idle.', undo: 'Change the setting back and rebake.', evidence: [{ label: 'bake report', ref: 'report:r1' }], noImages: 'nothing to compare', ...over });
const filed = async (h: H, taskId: string, over: Record<string, unknown> = {}) => ((await h.as(session).fileDecision({ commandId: h.cid(), taskId, by: 'user', decision: decision(over) } as never)) as { ok: true; id: string }).id;
const answer = (h: H, p: Principal | null, itemId: string, over: Record<string, unknown> = {}) => (p === null ? h.c : h.as(p)).answerTodo({ commandId: h.cid(), itemId, actor: 'user', ...over } as never);

describe('todoOf: an open decision', () => {
  it('is one decide item with the options and the recommendation, in the list of the owner', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    const items = (await h.as(USER).todo({})).filter((i) => i.id === `decision:${id}`);
    expect(items.length).toBe(1);
    expect(items[0]).toMatchObject({ kind: 'decide', taskId: t.id, origin: { source: 'decision', decisionId: id, question: 'Which settings?', recommend: 'B' } });
    expect(items[0]!.input).toMatchObject({ type: 'choice' });
  });

  it('is not in the list of another actor, and leaves the task assignees alone', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    const other = await h.as(USER).todo({ actor: 'session:other' });
    expect(other.some((i) => i.id === `decision:${id}`)).toBe(false);
  });

  it('is gone once decided or withdrawn', async () => {
    const h = await boot();
    const a = await mk(h);
    const b = await mk(h);
    const ida = await filed(h, a.id);
    const idb = await filed(h, b.id);
    await answer(h, USER, `decision:${ida}`, { choice: 'A' });
    await h.as(USER).withdrawDecision({ commandId: h.cid(), id: idb, by: 'user' } as never);
    expect((await h.as(USER).todo({})).some((i) => i.id.startsWith('decision:'))).toBe(false);
  });
});

describe('answerTodo on a decision item', () => {
  it('the owner decides with a choice or with the recommendation', async () => {
    const h = await boot();
    const a = await mk(h);
    const b = await mk(h);
    const ida = await filed(h, a.id);
    const idb = await filed(h, b.id);
    expect(await answer(h, USER, `decision:${ida}`, { choice: 'A' })).toMatchObject({ ok: true, outcome: 'answered', taskId: a.id });
    expect((await h.c.artifactsGet({ id: ida }))?.meta).toMatchObject({ state: 'decided', chosen: 'A', decidedBy: 'user' });
    expect(await answer(h, USER, `decision:${idb}`, { acceptRecommended: true })).toMatchObject({ ok: true });
    expect((await h.c.artifactsGet({ id: idb }))?.meta).toMatchObject({ state: 'decided', chosen: 'B' });
  });

  it('refuses a session, a wrong shape and an unknown option', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    expect(await answer(h, session, `decision:${id}`, { choice: 'A' })).toMatchObject({ ok: false });
    expect(await answer(h, session, `decision:${id}`, { text: 'x' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await answer(h, USER, `decision:${id}`, { text: ' \n ' })).toMatchObject({ ok: false, reason: 'answer-empty' });
    expect(await answer(h, USER, `decision:${id}`, { text: 'x'.repeat(4001) })).toMatchObject({ ok: false, reason: 'text-too-long' });
    expect(await answer(h, USER, `decision:${id}`, {})).toMatchObject({ ok: false, reason: 'answer-shape' });
    expect(await answer(h, USER, `decision:${id}`, { choice: 'A', acceptRecommended: true })).toMatchObject({ ok: false, reason: 'answer-shape' });
    expect(await answer(h, USER, `decision:${id}`, { choice: 'Z' })).toMatchObject({ ok: false });
    expect((await h.c.artifactsGet({ id }))?.meta).toMatchObject({ state: 'open' });
  });

  it('words alone are the answer, kept as typed, and close the item; sent twice they are one answer', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    const words = '  Neither: wait for the next build.\n  Then ask again.\n';
    const send = (over: Record<string, unknown> = {}) => h.as(USER).answerTodo({ commandId: 'todo-answer:x', itemId: `decision:${id}`, actor: 'user', text: words, ...over } as never);
    const first = await send();
    expect(first).toMatchObject({ ok: true, outcome: 'answered', taskId: t.id });
    expect(await send()).toEqual(first);
    const m = (await h.c.artifactsGet({ id }))?.meta as Record<string, unknown>;
    expect(m).toMatchObject({ state: 'decided', chosen: null, note: null, answer: words, decidedBy: 'user' });
    expect((await h.c.thread({ taskId: t.id, limit: 100 } as never) as Array<{ kind: string; text: string }>).filter((e) => e.kind === 'comment').map((e) => e.text)).toEqual([words]);
    expect((await h.as(USER).todo({})).some((i) => i.id === `decision:${id}`)).toBe(false);
    // the same command id with another answer was not taken, and is told so
    expect(await send({ text: 'something else' })).toMatchObject({ ok: false, reason: 'not-open' });
    expect(await send({ text: undefined, choice: 'A' })).toMatchObject({ ok: false, reason: 'not-open' });
  });

  it('replays the same command id to the same result', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    const commandId = h.cid();
    const r1 = await h.as(USER).answerTodo({ commandId, itemId: `decision:${id}`, actor: 'user', choice: 'A' } as never);
    const r2 = await h.as(USER).answerTodo({ commandId, itemId: `decision:${id}`, actor: 'user', choice: 'A' } as never);
    expect(r2).toEqual(r1);
  });
});
