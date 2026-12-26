import { describe, expect, it } from 'vitest';
import { createLedger } from '@kimbiseo/ledger';
import { boot, get, ok, tr } from './helpers.js';
import type { H } from './helpers.js';

// SP1b (core-schema 5.3b): the draft of a specification (J4), the one question about it (SV3), the answer (SV5), the limit of two questions (SV6),
// approval by code (SV4), and the follow-ups of the review of SP1 (row ids, closed milestones, the templates option).

const draftSpec = (over: Record<string, unknown> = {}) => ({
  goal: 'a failed sync is retried',
  detail: 'add a bounded retry to the sync job',
  output: { artifactKind: 'result' },
  successCriteria: [{ id: 'c1', text: 'retried', required: true, check: { kind: 'file', path: 'out/result.md', exists: true } }],
  scope: { allow: ['src'], forbid: ['secrets/**'] },
  ...over,
});

// The project is not active, so every plan of these cases is asked for (SV3 `project-not-active`); what code takes without asking is in plan-taken.test.ts.
async function world() {
  const h = await boot();
  await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned' }));
  await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } }));
  return h;
}

const judge = (h: H, actions: Array<Record<string, unknown>>) => h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions } as never);
const draft = (h: H, ownerKind: 'task' | 'milestone', ownerId: string, spec: unknown, expectSpecRev = 0, recommend: Record<string, unknown> = {}) =>
  judge(h, [{ op: 'draft', ownerKind, ownerId, expectSpecRev, spec, recommend }]);
const gaps = async (h: H) => (await h.c.asks({})).filter((a) => a.kind === 'spec_gap');
const milestone = async (h: H, id = 'm1') => (await h.c.milestones({ projectId: 'alpha' })).find((m) => m.id === id)!;
const answer = (h: H, askId: string, answer: Record<string, unknown>, actor = 'user') => h.c.answerSpecGap({ commandId: h.cid(), askId, answer, actor } as never);
const events = async (h: H, type: string) => (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === type);

describe('a milestone draft with gaps is asked once', () => {
  it('two missing paths and one risky inferred path make exactly one question with their items, and "as recommended" fills and approves in one answer', async () => {
    const h = await world();
    const r = (await draft(h, 'milestone', 'm1', draftSpec())).results[0]!;
    expect(r).toMatchObject({ op: 'draft', ok: true, outcome: 'asked' });
    const asks = await gaps(h);
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ taskId: null, ownerKind: 'milestone', ownerId: 'm1', status: 'open', options: ['accept-recommended'], recommend: 'accept-recommended' });
    expect(asks[0]!.items!.map((i) => i.path)).toEqual(['exceptions.other', 'scope.forbid', 'approve']);
    expect(await milestone(h)).toMatchObject({ specState: 'draft', specRev: 1 });

    const done = await answer(h, asks[0]!.id, { choice: 'accept-recommended' });
    expect(done).toMatchObject({ ok: true, ownerKind: 'milestone', ownerId: 'm1', specState: 'approved', outcome: 'approved' });
    const m = await milestone(h);
    expect(m).toMatchObject({ specState: 'approved' });
    expect(m.spec).toMatchObject({ budget: { maxTurns: 30, maxMinutes: 120 }, scope: { forbid: ['secrets/**'] }, basis: { 'scope.forbid': { source: 'user' } } });
    expect((await gaps(h))[0]).toMatchObject({ status: 'answered', answeredBy: 'user' });
    expect(await events(h, 'spec.approved')).toHaveLength(1);
    // The draft of an owner that is approved is not accepted again.
    expect((await draft(h, 'milestone', 'm1', draftSpec(), 2)).results[0]).toMatchObject({ ok: false, reason: 'owner-not-draft' });
  });

  it('a draft with nothing missing but a budget a model wrote is asked for the approval alone: the budget is no item (2198)', async () => {
    const h = await world();
    const spec = draftSpec({ scope: undefined, budget: { maxTurns: 10, maxMinutes: 30 }, exceptions: [{ id: 'x-other', when: { kind: 'other' }, action: 'hold', reversible: true }] });
    expect((await draft(h, 'milestone', 'm1', spec)).results[0]).toMatchObject({ ok: true, outcome: 'asked' });
    const asks = await gaps(h);
    expect(asks[0]!.items!.map((i) => i.path)).toEqual(['approve']);
  });

  it('a new draft without a budget keeps the one a person wrote (2198)', async () => {
    const h = await world();
    const budget = { maxTurns: 77, maxMinutes: 11 };
    await ok(h.c.setSpec({ commandId: h.cid(), ownerKind: 'milestone', ownerId: 'm1', spec: draftSpec({ budget, basis: { budget: { source: 'user' } } }), expectSpecRev: 0, actor: 'user' } as never));
    const m = await milestone(h);
    if (m.specState !== 'draft') throw new Error(`the case needs a draft, got ${m.specState}`);
    await draft(h, 'milestone', 'm1', draftSpec({ goal: 'another goal' }), m.specRev);
    expect((await milestone(h)).spec).toMatchObject({ goal: 'another goal', budget, basis: { budget: { source: 'user' } } });
    expect(await events(h, 'spec.budget_set')).toEqual([]);
    // Nor does a budget the draft brings replace it.
    await draft(h, 'milestone', 'm1', draftSpec({ goal: 'a third goal', budget: { maxTurns: 1, maxMinutes: 1 } }), (await milestone(h)).specRev);
    expect((await milestone(h)).spec).toMatchObject({ goal: 'a third goal', budget, basis: { budget: { source: 'user' } } });
  });

  it('a stale draft, a draft of an unknown owner and a draft that is not a specification are refused', async () => {
    const h = await world();
    expect((await draft(h, 'milestone', 'm1', draftSpec(), 5)).results[0]).toMatchObject({ ok: false, reason: 'spec-rev-mismatch' });
    expect((await draft(h, 'milestone', 'nope', draftSpec())).results[0]).toMatchObject({ ok: false, reason: 'no-such-milestone' });
    expect((await draft(h, 'milestone', 'm1', { goal: 5 })).results[0]).toMatchObject({ ok: false, reason: 'spec-invalid' });
    expect(await gaps(h)).toEqual([]);
  });

  it('a model cannot write basis.source=user through a draft: it is stored as inferred', async () => {
    const h = await world();
    await draft(h, 'milestone', 'm1', draftSpec({ basis: { goal: { source: 'user' } } }));
    expect((await milestone(h)).spec?.basis?.goal?.source).toBe('inferred');
  });
});

describe('the answer', () => {
  it('only a user answers, once, for the current revision', async () => {
    const h = await world();
    await draft(h, 'milestone', 'm1', draftSpec());
    const ask = (await gaps(h))[0]!;
    expect(await answer(h, ask.id, { choice: 'accept-recommended' }, 'judgment')).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    await expect(answer(h, ask.id, {})).rejects.toThrow(/give choice or values/);
    expect(await answer(h, 'nope', { choice: 'accept-recommended' })).toMatchObject({ ok: false, reason: 'no-such-ask' });
    expect(await answer(h, ask.id, { choice: 'accept-recommended' })).toMatchObject({ ok: true });
    expect(await answer(h, ask.id, { choice: 'accept-recommended' })).toMatchObject({ ok: false, reason: 'ask-not-open' });
  });

  it('an item with no recommendation must be answered, and a given value counts as the person\'s', async () => {
    const h = await world();
    await draft(h, 'milestone', 'm1', draftSpec({ successCriteria: [], budget: { maxTurns: 5, maxMinutes: 10 } }), 0, {});
    const ask = (await gaps(h))[0]!;
    const paths = ask.items!.map((i) => i.path);
    expect(paths).toContain('successCriteria');
    expect(ask.options).toEqual([]);
    expect(await answer(h, ask.id, { choice: 'accept-recommended' })).toMatchObject({ ok: false, reason: 'answer-incomplete:successCriteria' });
    const crit = [{ id: 'c1', text: 'retried', required: true, check: { kind: 'file', path: 'out/r.md', exists: true } }];
    const r = await answer(h, ask.id, { choice: 'accept-recommended', values: { successCriteria: crit }, approve: true });
    expect(r).toMatchObject({ ok: true, specState: 'approved' });
    expect((await milestone(h)).spec?.successCriteria?.[0]?.id).toBe('c1');
  });

  it('a milestone answered with values only is no approval: code takes the plan when nothing else has to be asked', async () => {
    const h = await world();
    await draft(h, 'milestone', 'm1', draftSpec());
    const ask = (await gaps(h))[0]!;
    const values = { budget: { maxTurns: 9, maxMinutes: 9 }, 'exceptions.other': { id: 'x-other', when: { kind: 'other' }, action: 'hold', reversible: true }, 'scope.forbid': ['secrets/**'] };
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active' }));
    expect(await answer(h, ask.id, { values })).toMatchObject({ ok: true, specState: 'proposed', outcome: 'proposed' });
  });
});

describe('two questions at most (SV6)', () => {
  it('a third question is never asked: the owner is asked to be split, and propose-split is then accepted', async () => {
    const h = await world();
    await draft(h, 'milestone', 'm1', draftSpec());
    const parts = [{ title: 'Retry', goal: 'retry a failed sync' }, { title: 'Report', goal: 'report a failed sync' }];
    // Before the limit a split is not wanted.
    expect((await judge(h, [{ op: 'propose-split', ownerKind: 'milestone', ownerId: 'm1', reason: 'too big', parts }])).results[0]).toMatchObject({ ok: false, reason: 'split-not-requested' });
    const bad = { values: { budget: { maxTurns: 9, maxMinutes: 9 }, 'exceptions.other': { id: 'x-other', when: { kind: 'other' }, action: 'skip-record', reversible: true }, 'scope.forbid': ['secrets/**'] } };
    const first = (await gaps(h))[0]!;
    expect(await answer(h, first.id, bad)).toMatchObject({ ok: true, outcome: 'asked' });
    expect(await gaps(h)).toHaveLength(2);
    const second = (await gaps(h)).find((a) => a.status === 'open')!;
    expect(await answer(h, second.id, { values: { 'exceptions.x-other': { id: 'x-other', when: { kind: 'other' }, action: 'skip-record', reversible: true } } })).toMatchObject({ ok: true, outcome: 'split-requested' });
    expect(await gaps(h)).toHaveLength(2);
    expect(await events(h, 'spec.split_requested')).toHaveLength(1);
    expect((await judge(h, [{ op: 'propose-split', ownerKind: 'milestone', ownerId: 'm1', reason: 'too big', parts }])).results[0]).toMatchObject({ ok: true });
    expect(await events(h, 'spec.split_proposed')).toHaveLength(1);
    expect(await h.c.specDrafts({ limit: 20 })).toEqual([]);
  });
});

describe('a task is not asked (result specifications live on milestones)', () => {
  const create = async (h: H, spec: Record<string, unknown> | null, over: Record<string, unknown> = {}) => {
    const p = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'fix the retry' }));
    const r = (await h.c.applyJudgment({ commandId: h.cid(), site: 'inbox', actions: [{ op: 'create', via: p.id, title: 'Fix retry', project: 'alpha', body: {}, spec, ...over }] } as never)).results[0]!;
    return r;
  };

  it('a request that only reads creates a micro task with no question', async () => {
    const h = await world();
    const r = await create(h, null);
    expect(r).toMatchObject({ ok: true });
    expect(await h.c.spec({ taskId: r.taskId! })).toMatchObject({ tier: 'micro' });
    expect(await gaps(h)).toEqual([]);
  });

  it('a declared change is created as a micro task and a task is never asked: no question, no hold, and a task is not an owner of J4', async () => {
    const h = await world();
    const r = await create(h, { goal: 'fix the retry', detail: 'bounded retry', output: { artifactKind: 'change', target: ['src/sync.ts'] }, scope: { allow: ['src'], forbid: [] } });
    expect(r).toMatchObject({ ok: true });
    const t = await get(h, r.taskId!);
    expect(t.state).toBe('ready');
    expect(await gaps(h)).toEqual([]);
    expect((await h.c.specDrafts({ limit: 20 })).filter((d) => (d.ownerKind as string) === 'task')).toEqual([]);
    // J4 ops name a milestone only: a task owner does not pass the action schema.
    expect((await draft(h, 'task' as never, t.id, draftSpec())).results[0]).toMatchObject({ ok: false, reason: 'action-invalid' });
    const parts = [{ title: 'a', goal: 'ga' }, { title: 'b', goal: 'gb' }];
    expect((await judge(h, [{ op: 'propose-split', ownerKind: 'task', ownerId: t.id, reason: 'r', parts }])).results[0]).toMatchObject({ ok: false, reason: 'action-invalid' });
  });

  it('a promote of a task asks nobody and is not held for a specification (SP1e)', async () => {
    const h = await world();
    const r = await create(h, { goal: 'fix the retry', detail: 'bounded retry', output: { artifactKind: 'change', target: ['src/sync.ts'] }, scope: { allow: ['src'], forbid: [] } });
    const made = await get(h, r.taskId!);
    await ok(tr(h, made.id, 'demote', 'judgment')); // the intake starts it; put it back to test the promote of V2
    const t = await get(h, r.taskId!);
    const res = (await h.c.applyJudgment({ commandId: h.cid(), site: 'thread', actions: [{ op: 'promote', taskId: t.id, rev: t.rev, reason: 'go' }] } as never)).results[0]!;
    expect(res.ok).toBe(true);
    expect(await gaps(h)).toEqual([]);
    expect((await get(h, t.id)).state).toBe('ready');
  });
});

describe('the drafts a judgment run may fill in', () => {
  it('lists an owner whose specification is a draft with nothing asked, and not one with an open question', async () => {
    const h = await world();
    expect(await h.c.specDrafts({ limit: 20 })).toMatchObject([{ ownerKind: 'milestone', ownerId: 'm1', specRev: 0, questionsUsed: 0, title: 'Sync retry' }]);
    await draft(h, 'milestone', 'm1', draftSpec());
    expect(await h.c.specDrafts({ limit: 20 })).toEqual([]);
  });
});

describe('the follow-ups of the review of SP1', () => {
  it('P3-4: a row id with a dot is refused, so a path always finds its row', async () => {
    const h = await world();
    const bad = draftSpec({ successCriteria: [{ id: 'a.b', text: 't', required: true, check: { kind: 'file', path: 'x', exists: true } }] });
    expect((await draft(h, 'milestone', 'm1', bad)).results[0]).toMatchObject({ ok: false, reason: 'spec-invalid' });
  });

  it('P3: a templates option that is not valid is refused when the ledger starts', async () => {
    const h = await boot();
    await expect(createLedger({ storage: h.storage.namespace('ledger'), clock: h.clock, templates: { nonsense: true } as never })).rejects.toThrow();
  });

  it('P3-2: a milestone that is done is not written by setSpec', async () => {
    const h = await world();
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, status: 'done' }));
    expect(await h.c.setSpec({ commandId: h.cid(), ownerKind: 'milestone', ownerId: 'm1', spec: { goal: 'g' }, expectSpecRev: 0, actor: 'user' } as never)).toMatchObject({ ok: false, reason: 'milestone-closed' });
  });
});

describe('review of SP1b: N1, N3, N4, N5', () => {
  it('N1: only the active milestones of a project are J4 candidates, or the first open one when none is active', async () => {
    const h = await world();
    for (const [id, order] of [['m2', 2], ['m3', 3]] as const) await ok(h.c.putMilestone({ commandId: h.cid(), id, projectId: 'alpha', order, goal: { title: id } }));
    expect((await h.c.specDrafts({ limit: 20 })).map((d) => d.ownerId)).toEqual(['m1']);
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm3', projectId: 'alpha', order: 3, status: 'active', goal: { title: 'm3' } }));
    expect((await h.c.specDrafts({ limit: 20 })).map((d) => d.ownerId)).toEqual(['m3']);
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm3', projectId: 'alpha', order: 3, status: 'done', goal: { title: 'm3' } }));
    expect((await h.c.specDrafts({ limit: 20 })).map((d) => d.ownerId)).toEqual(['m1']);
  });

  const bad = { values: { budget: { maxTurns: 9, maxMinutes: 9 }, 'exceptions.other': { id: 'x-other', when: { kind: 'other' }, action: 'skip-record', reversible: true }, 'scope.forbid': ['secrets/**'] } };

  it('N3, N4: after two questions a draft is refused, a split is requested once, a proposal is accepted once per specRev and takes the owner off the list', async () => {
    const h = await world();
    await draft(h, 'milestone', 'm1', draftSpec());
    await answer(h, (await gaps(h))[0]!.id, bad);
    // the second question is open: a split is not proposed yet (N3)
    const parts = [{ title: 'a', goal: 'ga' }, { title: 'b', goal: 'gb' }];
    expect((await judge(h, [{ op: 'propose-split', ownerKind: 'milestone', ownerId: 'm1', reason: 'r', parts }])).results[0]).toMatchObject({ ok: false, reason: 'split-not-requested' });
    const second = (await gaps(h)).find((a) => a.status === 'open')!;
    await answer(h, second.id, { values: { 'exceptions.x-other': { id: 'x-other', when: { kind: 'other' }, action: 'skip-record', reversible: true } } });
    expect(await events(h, 'spec.split_requested')).toHaveLength(1);
    expect(await h.c.specDrafts({ limit: 20 })).toMatchObject([{ ownerId: 'm1', splitRequested: true, questionsUsed: 2 }]);
    const m = await milestone(h);
    expect((await draft(h, 'milestone', 'm1', draftSpec(), m.specRev)).results[0]).toMatchObject({ ok: false, reason: 'split-requested' });
    expect(await events(h, 'spec.split_requested')).toHaveLength(1);
    expect((await judge(h, [{ op: 'propose-split', ownerKind: 'milestone', ownerId: 'm1', reason: 'r', parts }])).results[0]).toMatchObject({ ok: true });
    expect(await h.c.specDrafts({ limit: 20 })).toEqual([]);
  });

  it('P3-a (SP1e): a split requested after one question reaches a defined state: it is listed, a draft is refused and a proposal is accepted once', async () => {
    const h = await world();
    await draft(h, 'milestone', 'm1', draftSpec());
    await answer(h, (await gaps(h))[0]!.id, bad);
    // The persisted state of an answer that changed nothing while the gate still fails: one question used, none open, a split requested for this specRev.
    const m = await milestone(h);
    await h.storage.namespace('ledger').transaction(async (tx) => {
      for (const x of await tx.find('asks', { where: { ownerId: 'm1' }, limit: 100 })) if (x.status === 'open') await tx.update('asks', x.id as string, { status: 'cancelled' });
      await tx.append('events', { v: 1, type: 'spec.split_requested', taskId: 'milestone:m1', actor: 'code', payload: { ownerKind: 'milestone', ownerId: 'm1', specRev: m.specRev, questionsUsed: 1 }, at: h.iso() });
    });
    expect(await h.c.specDrafts({ limit: 20 })).toMatchObject([{ ownerId: 'm1', splitRequested: true, questionsUsed: 1 }]);
    expect((await draft(h, 'milestone', 'm1', draftSpec(), m.specRev)).results[0]).toMatchObject({ ok: false, reason: 'split-requested' });
    const parts = [{ title: 'a', goal: 'ga' }, { title: 'b', goal: 'gb' }];
    expect((await judge(h, [{ op: 'propose-split', ownerKind: 'milestone', ownerId: 'm1', reason: 'r', parts }])).results[0]).toMatchObject({ ok: true });
    expect(await h.c.specDrafts({ limit: 20 })).toEqual([]);
  });

  it('N5: a question answered for a specRev is not asked again for it, the gate asks for a split', async () => {
    const h = await world();
    await draft(h, 'milestone', 'm1', draftSpec());
    const ask = (await gaps(h))[0]!;
    // an answer that leaves the gate failing gets the next question for the new specRev only, never a second one for the same specRev
    expect(await answer(h, ask.id, bad)).toMatchObject({ ok: true, outcome: 'asked' });
    const open = (await gaps(h)).filter((a) => a.status === 'open');
    expect(open).toHaveLength(1);
    expect(open[0]!.subject).toBe(`spec-gap:${(await milestone(h)).specRev}`);
    const subjects = (await gaps(h)).filter((a) => a.status !== 'cancelled').map((a) => a.subject);
    expect(new Set(subjects).size).toBe(subjects.length);
  });
});

describe('the words of an owner on a specification question (2212)', () => {
  it('answerTodo refuses a choice with words: the words have nowhere to be kept, so they are never dropped silently', async () => {
    const h = await world();
    await draft(h, 'milestone', 'm1', draftSpec());
    const ask = (await gaps(h))[0]!;
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${ask.id}`, actor: 'user', choice: 'accept-recommended', text: 'looks fine, go' })).toMatchObject({ ok: false, reason: 'answer-shape' });
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${ask.id}`, actor: 'user', acceptRecommended: true, text: 'looks fine, go' })).toMatchObject({ ok: false, reason: 'answer-shape' });
  });
});
