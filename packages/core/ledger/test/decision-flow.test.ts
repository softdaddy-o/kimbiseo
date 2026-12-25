import { describe, expect, it } from 'vitest';
import { SYSTEM, USER } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { boot, get, mk, ok } from './helpers.js';
import type { H } from './helpers.js';

// Decision requests (decision-requests.md 3 and 4): D1 file, D2 decide, D3 withdraw, and the registerArtifact guard.

const G1 = '0f8fad5b-d9cb-469f-a165-70867728950e';
const G2 = '1a8fad5b-d9cb-469f-a165-70867728950f';
const session: Principal = { kind: 'session', id: G1, credentialId: 'c1' };
const session2: Principal = { kind: 'session', id: G2, credentialId: 'c3' };
const declared: Principal = { kind: 'declared', id: G1, credentialId: null };
const coordinator: Principal = { kind: 'coordinator', id: G1, credentialId: 'c2' };
const unknown: Principal = { kind: 'unknown', id: null, credentialId: null };

const opt = (label: string) => ({ label, pros: ['fast'], cons: ['risky'], effect: 'Does it.' });
const decision = (over: Record<string, unknown> = {}) => ({ question: 'Which settings?', context: 'The bake looks soft.', options: [opt('Keep'), opt('Change'), opt('Both')], recommend: 'B', recommendWhy: 'It is the cheapest.', reversible: true, whyNow: 'The bake blocks the next build.', waitCost: 'The build stays idle.', undo: 'Change the setting back and rebake.', evidence: [{ label: 'bake report', ref: 'report:r1' }], noImages: 'nothing to compare', ...over });
const file = (h: H, p: Principal | null, taskId: string, over: Record<string, unknown> = {}, by = 'user') => (p === null ? h.c : h.as(p)).fileDecision({ commandId: h.cid(), taskId, by, decision: decision(over) } as never);
const decide = (h: H, p: Principal | null, id: string, over: Record<string, unknown> = {}, by = 'user') => (p === null ? h.c : h.as(p)).decideDecision({ commandId: h.cid(), id, by, choice: 'B', ...over } as never);
const withdraw = (h: H, p: Principal | null, id: string, by = 'user') => (p === null ? h.c : h.as(p)).withdrawDecision({ commandId: h.cid(), id, by } as never);
const meta = async (h: H, id: string) => (await h.c.artifactsGet({ id }))?.meta as Record<string, unknown>;
const events = async (h: H, type: string) => (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === type);
const filed = async (h: H, taskId: string, over: Record<string, unknown> = {}) => ((await file(h, session, taskId, over)) as { ok: true; id: string }).id;

describe('D1: file a decision', () => {
  it('is accepted from a session, a declared session, a coordinator and the owner, as the bound principal, with the letters assigned', async () => {
    const h = await boot();
    for (const [p, by] of [[session, `session:${G1}`], [declared, `declared:${G1}`], [coordinator, `coordinator:${G1}`], [USER, 'user']] as const) {
      const t = await mk(h);
      const r = await file(h, p, t.id, {}, 'user');
      expect(r).toMatchObject({ ok: true });
      if (r.ok) expect(await h.c.artifactsGet({ id: r.id })).toMatchObject({ kind: 'decision', taskId: t.id, path: '', meta: { v: 1, by, state: 'open', chosen: null, options: [{ id: 'A', label: 'Keep' }, { id: 'B' }, { id: 'C' }], recommend: 'B' } });
    }
    expect((await h.c.artifactsList({ kind: 'decision', limit: 100 })).length).toBe(4);
    expect((await events(h, 'decision.filed')).length).toBe(4);
  });

  it('changes nothing of the task: its state, assignees and rev are the same before and after', async () => {
    const h = await boot();
    const t = await mk(h);
    const before = await get(h, t.id);
    await ok(file(h, session, t.id));
    const after = await get(h, t.id);
    expect(after).toMatchObject({ state: before.state, rev: before.rev, assignees: before.assignees });
  });

  it('refuses an unnamed caller, a host name, a bad decision, an unknown task and a closed task, and writes nothing', async () => {
    const h = await boot();
    const t = await mk(h);
    expect(await file(h, unknown, t.id)).toMatchObject({ ok: false, reason: 'identity-required' });
    expect(await file(h, SYSTEM('dispatcher'), t.id, {}, 'dispatcher')).toMatchObject({ ok: false, reason: 'caller-not-allowed' });
    expect(await file(h, session, t.id, { options: [opt('only')] })).toMatchObject({ ok: false, reason: 'evidence-invalid:decision' });
    expect(await file(h, session, 'nope')).toMatchObject({ ok: false, reason: 'no-such-task' });
    const done = await mk(h);
    await ok(h.c.transition({ commandId: h.cid(), taskId: done.id, event: 'close', rev: done.rev, actor: 'user', evidence: { reason: 'x' } } as never));
    expect(await file(h, session, done.id)).toMatchObject({ ok: false, reason: 'task-closed' });
    expect(await h.c.artifactsList({ kind: 'decision', limit: 10 })).toEqual([]);
  });

  it('refuses a second filing while one is open and names the open one; a new one is allowed after a decision and after a withdrawal', async () => {
    const h = await boot();
    const t = await mk(h);
    const first = await filed(h, t.id);
    expect(await file(h, session2, t.id)).toMatchObject({ ok: false, reason: 'open-decision-exists', existing: first });
    expect((await h.c.artifactsList({ kind: 'decision', limit: 10 })).length).toBe(1);
    await ok(decide(h, USER, first));
    const second = await filed(h, t.id);
    expect(second).not.toBe(first);
    await ok(withdraw(h, session, second));
    expect(await filed(h, t.id)).not.toBe(second);
  });

  it('a requester may hold at most 20 open decisions', async () => {
    const h = await boot();
    for (let i = 0; i < 20; i++) await ok(file(h, session, (await mk(h)).id));
    expect(await file(h, session, (await mk(h)).id)).toMatchObject({ ok: false, reason: 'too-many-open' });
    await ok(file(h, session2, (await mk(h)).id));
  });

  it('registerArtifact cannot file a decision or a request: they have their own commands', async () => {
    const h = await boot();
    const t = await mk(h);
    for (const kind of ['decision', 'request']) {
      expect(await h.as(session).registerArtifact({ commandId: h.cid(), taskId: t.id, kind, path: 'x', hash: '', meta: { state: 'open', by: 'user' } } as never)).toMatchObject({ ok: false, reason: 'kind-has-its-own-command' });
    }
  });
});

describe('D1: the owner card fields (2214)', () => {
  it('refuses a filing without them and names every missing field; nothing is written', async () => {
    const h = await boot();
    const t = await mk(h);
    const bare = { question: 'Q?', context: 'c', options: [{ label: 'A1', pros: [], cons: [] }, { label: 'B1', pros: [], cons: [] }], recommend: null, recommendWhy: null, reversible: true };
    expect(await h.c.fileDecision({ commandId: 'dcf-bare', taskId: t.id, by: 'user', decision: bare })).toMatchObject({ ok: false, reason: 'decision-field-missing:whyNow,waitCost,effect:A,effect:B,evidence,report,images,undo' });
    expect(await h.c.fileDecision({ commandId: 'dcf-ok', taskId: t.id, by: 'user', decision: decision() })).toMatchObject({ ok: true });
  });
});

describe('D2: decide', () => {
  it('the owner chooses a letter: the choice, who and when are stored in the decision only; the event and the thread line carry its id and nothing else', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    expect(await decide(h, USER, id, { choice: 'C', note: 'go' })).toMatchObject({ ok: true, id, chosen: 'C' });
    expect(await meta(h, id)).toMatchObject({ state: 'decided', chosen: 'C', note: 'go', decidedBy: 'user', closedAt: null });
    expect(((await meta(h, id)).decidedAt as string).length).toBeGreaterThan(10);
    const ev = await events(h, 'decision.decided');
    expect(ev.length).toBe(1);
    expect(ev[0]?.payload).toEqual({ artifactId: id });
    const line = (await h.c.thread({ taskId: t.id, limit: 100 } as never) as Array<{ text: string; kind: string }>).find((e) => e.kind === 'system' && e.text.includes('decision.decided'));
    expect(JSON.parse(line?.text ?? '{}')).toEqual({ event: 'decision.decided', decisionId: id });
  });

  it('the host in local mode (the name user) is the owner; every other caller is refused, and the decision stays open', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    for (const [p, by] of [[coordinator, 'user'], [session, 'user'], [declared, 'user'], [session2, 'user'], [unknown, 'user'], [SYSTEM('dispatcher'), 'dispatcher'], [SYSTEM('judgment'), 'judgment']] as const) {
      expect(await decide(h, p, id, {}, by)).toMatchObject({ ok: false, reason: 'not-owner' });
    }
    expect(await meta(h, id)).toMatchObject({ state: 'open', chosen: null });
    expect(await decide(h, null, id)).toMatchObject({ ok: true, chosen: 'B' });
  });

  it('refuses a letter that is not an option, both or neither of choice and acceptRecommended, and a recommendation that does not exist', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    expect(await decide(h, USER, id, { choice: 'F' })).toMatchObject({ ok: false, reason: 'invalid-choice' });
    expect(await decide(h, USER, id, { choice: 'Z' })).toMatchObject({ ok: false, reason: 'invalid-choice' });
    expect(await decide(h, USER, id, { choice: 'A', acceptRecommended: true })).toMatchObject({ ok: false, reason: 'answer-shape' });
    expect(await decide(h, USER, id, { choice: undefined })).toMatchObject({ ok: false, reason: 'answer-shape' });
    expect(await decide(h, USER, id, { choice: undefined, acceptRecommended: true })).toMatchObject({ ok: true, chosen: 'B' });
    const t2 = await mk(h);
    const none = await filed(h, t2.id, { recommend: null, recommendWhy: null });
    expect(await decide(h, USER, none, { choice: undefined, acceptRecommended: true })).toMatchObject({ ok: false, reason: 'no-recommendation' });
    expect(await decide(h, USER, 'nope')).toMatchObject({ ok: false, reason: 'unknown' });
  });

  it('a second decision of the same decision is refused not-open; two deciders at once give one answer and one not-open', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    const [a, b] = await Promise.all([decide(h, USER, id, { choice: 'A' }), decide(h, USER, id, { choice: 'C' })]);
    expect([a, b].filter((r) => r.ok).length).toBe(1);
    expect([a, b].find((r) => !r.ok)).toMatchObject({ reason: 'not-open' });
    expect(await decide(h, USER, id, { choice: 'B' })).toMatchObject({ ok: false, reason: 'not-open' });
  });
});

describe('D2: an answer in the own words of the owner (2287)', () => {
  const WORDS = '  Not A, not B.\n\n- first this\n- then \u201cthat\u201d  ';
  it('closes the decision like an option: the same event and thread line, the words in the decision and as the comment of the owner', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    expect(await decide(h, USER, id, { choice: undefined, answer: WORDS })).toMatchObject({ ok: true, id, chosen: null });
    expect(await meta(h, id)).toMatchObject({ state: 'decided', chosen: null, note: null, answer: WORDS, decidedBy: 'user', closedAt: null });
    expect((await events(h, 'decision.decided')).map((e) => e.payload)).toEqual([{ artifactId: id }]);
    const lines = (await h.c.thread({ taskId: t.id, limit: 100 } as never)) as Array<{ text: string; kind: string; by: string }>;
    expect(lines.filter((e) => e.kind === 'system' && e.text.includes('decision.decided')).map((e) => JSON.parse(e.text))).toEqual([{ event: 'decision.decided', decisionId: id }]);
    expect(lines.filter((e) => e.kind === 'comment').map((e) => [e.by, e.text])).toEqual([['user', WORDS]]);
    // the task may file its next decision
    expect(await file(h, session, t.id)).toMatchObject({ ok: true });
  });
  it('refuses blank words, more than one answer, a note with it, a caller that is not the owner, and a decision that is closed; nothing is written then', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    for (const [over, reason] of [[{ choice: undefined, answer: '' }, 'answer-empty'], [{ choice: undefined, answer: ' \n' }, 'answer-empty'], [{ answer: 'x' }, 'answer-shape'], [{ choice: undefined, answer: 'x', note: 'n' }, 'answer-shape'], [{ choice: undefined, answer: 'x'.repeat(4001) }, 'text-too-long']] as const) {
      expect(await decide(h, USER, id, over)).toMatchObject({ ok: false, reason });
    }
    expect(await decide(h, session, id, { choice: undefined, answer: 'x' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await meta(h, id)).toMatchObject({ state: 'open' });
    await ok(decide(h, USER, id, { choice: 'A' }));
    expect(await decide(h, USER, id, { choice: undefined, answer: 'x' })).toMatchObject({ ok: false, reason: 'not-open' });
    expect(await meta(h, id)).toMatchObject({ state: 'decided', chosen: 'A' });
    expect(((await h.c.thread({ taskId: t.id, limit: 100 } as never)) as Array<{ kind: string }>).filter((e) => e.kind === 'comment')).toHaveLength(0);
  });
  it('an option and own words at once: one of them wins, the other is refused', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    const rs = await Promise.all([decide(h, USER, id, { choice: undefined, answer: 'mine' }), decide(h, USER, id, { choice: 'A' })]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(rs.find((r) => !r.ok)).toMatchObject({ reason: 'not-open' });
  });
});

describe('D2: the note of a decision is shown in the task thread (2212)', () => {
  it('a note on the choice becomes a comment of the owner; no note, no comment', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    await ok(h.c.decideDecision({ commandId: h.cid(), id, by: 'user', choice: 'A', note: '  do A, but tell me first  ' } as never));
    const comments = (await h.c.thread({ taskId: t.id, limit: 100 } as never) as Array<{ kind: string; by: string; text: string }>).filter((e) => e.kind === 'comment');
    expect(comments.map((e) => [e.by, e.text])).toEqual([['user', 'do A, but tell me first']]);
    const t2 = await mk(h);
    const id2 = await filed(h, t2.id);
    await ok(h.c.decideDecision({ commandId: h.cid(), id: id2, by: 'user', choice: 'A' } as never));
    expect((await h.c.thread({ taskId: t2.id, limit: 100 } as never) as Array<{ kind: string }>).filter((e) => e.kind === 'comment')).toHaveLength(0);
  });
});

describe('D3: dismiss (2204)', () => {
  it('the owner dismissing a request keeps who and why in the decision and tells the task; the requester taking it back is not a dismissal', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    await ok(h.c.withdrawDecision({ commandId: h.cid(), id, by: 'user', reason: 'filed by mistake' } as never));
    expect(await meta(h, id)).toMatchObject({ state: 'withdrawn', closedBy: 'user', closeReason: 'filed by mistake' });
    const line = (await h.c.thread({ taskId: t.id, limit: 100 } as never) as Array<{ text: string; kind: string }>).find((e) => e.kind === 'system' && e.text.includes('decision.dismissed'));
    expect(JSON.parse(line?.text ?? '{}')).toEqual({ event: 'decision.dismissed', decisionId: id, by: 'user', reason: 'filed by mistake' });
    const t2 = await mk(h);
    const id2 = await filed(h, t2.id);
    await ok(h.as(session).withdrawDecision({ commandId: h.cid(), id: id2, by: 'user', reason: 'changed my mind' } as never));
    expect(await meta(h, id2)).toMatchObject({ state: 'withdrawn', closedBy: expect.stringContaining(G1), closeReason: 'changed my mind' });
    const lines = (await h.c.thread({ taskId: t2.id, limit: 100 } as never) as Array<{ text: string }>).filter((e) => e.text.includes('decision.dismissed'));
    expect(lines).toHaveLength(0);
  });
});

describe('D3: withdraw', () => {
  it('the requester and the owner may; another session may not; a closed decision is not open', async () => {
    const h = await boot();
    const t = await mk(h);
    const id = await filed(h, t.id);
    expect(await withdraw(h, session2, id)).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await withdraw(h, coordinator, id)).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await withdraw(h, session, id)).toMatchObject({ ok: true });
    expect(await meta(h, id)).toMatchObject({ state: 'withdrawn', chosen: null, decidedBy: null, decidedAt: null });
    expect(((await meta(h, id)).closedAt as string).length).toBeGreaterThan(10);
    expect(await decide(h, USER, id)).toMatchObject({ ok: false, reason: 'not-open' });
    const t2 = await mk(h);
    const id2 = await filed(h, t2.id);
    expect(await withdraw(h, USER, id2)).toMatchObject({ ok: true });
    const t3 = await mk(h);
    const id3 = await filed(h, t3.id);
    await ok(decide(h, USER, id3));
    expect(await withdraw(h, session, id3)).toMatchObject({ ok: false, reason: 'not-open' });
    expect(await withdraw(h, USER, 'nope')).toMatchObject({ ok: false, reason: 'unknown' });
  });
});
