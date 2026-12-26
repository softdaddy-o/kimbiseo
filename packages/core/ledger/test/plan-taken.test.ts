import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COORDINATOR_ACTOR, OwnerQuestions, asksForCommand, ownerCardOfBrief, ownerCardOfSpecGap } from '@kimbiseo/contracts';
import { MIN, boot, get, mk, ok, start, tr } from './helpers.js';
import type { H } from './helpers.js';

// 2301 (core-schema SV3, SV4, SV4u, SV5x): code takes the proposed values of a plan that can be taken back; a person is asked only where a person has to decide.

const plan = (over: Record<string, unknown> = {}) => ({
  goal: 'a failed sync is retried',
  detail: 'add a bounded retry to the sync job',
  output: { artifactKind: 'change' },
  successCriteria: [{ id: 'c1', text: 'retried', required: true, check: { kind: 'file', path: 'out/result.md', exists: true } }],
  scope: { allow: ['src'], forbid: ['secrets/**'] },
  ...over,
});
const other = { id: 'x-other', when: { kind: 'other' }, action: 'hold', reversible: true };
const wipe = { id: 'x-wipe', when: { kind: 'conflict' }, action: 'fallback', reversible: false };
const command = [{ id: 'c1', text: 'tests pass', required: true, check: { kind: 'command', cmd: 'npm test', expectExit: 0 } }];

async function world(status = 'active', opts: Parameters<typeof boot>[0] = {}) {
  const h = await boot(opts);
  await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status } as never));
  await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } }));
  return h;
}
const milestone = async (h: H) => (await h.c.milestones({ projectId: 'alpha' }))[0]!;
const draft = async (h: H, spec: unknown = plan(), recommend: Record<string, unknown> = {}) =>
  (await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: (await milestone(h)).specRev, spec, recommend }] } as never)).results[0]!;
const gaps = async (h: H, status?: 'open' | 'cancelled') => (await h.c.asks({ ...(status ? { status } : {}) })).filter((a) => a.kind === 'spec_gap');
const events = async (h: H, type: string) => (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === type);
const whyOf = async (h: H) => (await gaps(h, 'open'))[0]?.items?.find((i) => i.path === 'approve')?.why;
const withdraw = (h: H, askId: string, by = 'user', reason = 'nobody has to decide this') => h.c.withdrawPlanQuestion({ commandId: h.cid(), askId, by, reason });
const undo = (h: H, by = 'user') => h.c.undoPlan({ commandId: h.cid(), milestoneId: 'm1', by, reason: 'the retry belongs into the other job' });

describe('a plan that can be taken back is taken by code', () => {
  it('a forbid list, an output outside the scope, a missing row and the budget are taken: proposed, never approved, no question, and the event says what and how to take it back', async () => {
    const h = await world();
    expect(await draft(h)).toMatchObject({ ok: true, outcome: 'proposed' });
    expect(await gaps(h)).toEqual([]);
    const m = await milestone(h);
    expect(m.specState).toBe('proposed');
    expect(m.spec?.exceptions?.map((x) => x.id)).toEqual(['other-fallback']);
    // Nothing that code took counts as a person's.
    expect(Object.values(m.spec?.basis ?? {}).map((b) => b.source)).not.toContain('user');
    const [e, ...rest] = await events(h, 'spec.proposed');
    expect(rest).toEqual([]);
    expect(e!.actor).toBe('code');
    expect((e!.payload as { taken: Array<{ path: string }> }).taken.map((t) => t.path)).toEqual(['exceptions.other-fallback', 'scope.forbid', 'output']);
    expect(e!.payload).toMatchObject({ specRev: m.specRev, budget: { maxTurns: 30, maxMinutes: 120 }, undo: expect.stringContaining('kim roadmap plan undo m1') });
    expect(await events(h, 'spec.approved')).toEqual([]);
    expect(await h.c.specDrafts({ limit: 20 })).toEqual([]);
  });

  it('a missing value the model proposed is taken, one it did not propose is asked for', async () => {
    const h = await world();
    expect(await draft(h, plan({ detail: undefined }), { detail: 'a retry of three tries' })).toMatchObject({ outcome: 'proposed' });
    expect((await milestone(h)).spec).toMatchObject({ detail: 'a retry of three tries', basis: { detail: { source: 'inferred' } } });
    const g = await world();
    expect(await draft(g, plan({ detail: undefined }))).toMatchObject({ outcome: 'asked' });
    expect(await whyOf(g)).toEqual(['missing']);
  });

  it.each([['is no value for its path', [null]], ['leaves its path missing', []]])('a proposal that %s is dropped: the path is asked for without it', async (_name, proposed) => {
    const h = await world();
    expect(await draft(h, plan({ successCriteria: [] }), { successCriteria: proposed })).toMatchObject({ ok: true, outcome: 'asked' });
    expect(await whyOf(h)).toEqual(['missing']);
    const item = (await gaps(h, 'open'))[0]!.items!.find((i) => i.path === 'successCriteria')!;
    expect(item).not.toHaveProperty('recommend');
    expect(await h.c.planQuestions({})).toMatchObject([{ verdict: 'ask', why: ['missing'] }]);
  });
});

describe('a mark of a person stays only on what the person saw', () => {
  const optional = [{ id: 'c1', text: 'tests pass', required: false, check: { kind: 'command', cmd: 'npm test', expectExit: 0 } }];
  const mine = { 'successCriteria.c1.check': { source: 'user' } };
  it('a proposed list that changes a command a person approved is asked for; one that keeps it is taken', async () => {
    for (const [cmd, outcome] of [['npm run other', 'asked'], ['npm test', 'proposed']] as const) {
      const h = await world();
      await ok(h.c.setSpec({ commandId: h.cid(), ownerKind: 'milestone', ownerId: 'm1', spec: plan({ successCriteria: optional, basis: mine }), expectSpecRev: 0, actor: 'user' } as never));
      const proposed = [{ ...optional[0], required: true, check: { kind: 'command', cmd, expectExit: 0 } }];
      expect(await draft(h, plan({ successCriteria: optional, basis: mine }), { successCriteria: proposed })).toMatchObject({ ok: true, outcome });
      if (outcome === 'asked') expect(await whyOf(h)).toEqual(['command-check']);
    }
  });

  it('one yes to a proposed list with a command approves the plan: the command is not asked for again', async () => {
    const h = await world();
    expect(await draft(h, plan({ successCriteria: [] }), { successCriteria: command })).toMatchObject({ outcome: 'asked' });
    const ask = (await gaps(h, 'open'))[0]!;
    expect(await h.c.answerSpecGap({ commandId: h.cid(), askId: ask.id, answer: { choice: 'accept-recommended' }, actor: 'user' } as never)).toMatchObject({ ok: true, specState: 'approved', outcome: 'approved' });
    expect(await gaps(h, 'open')).toEqual([]);
  });

  it.each([[[true]], [['true']], [1], [null], ['TRUE'], [{}]])('%j is no yes', async (approve) => {
    const h = await world('planned');
    await draft(h);
    const ask = (await gaps(h, 'open'))[0]!;
    const values = Object.fromEntries(ask.items!.filter((i) => i.path !== 'approve').map((i) => [i.path, i.recommend]));
    expect(await h.c.answerSpecGap({ commandId: h.cid(), askId: ask.id, answer: { values: { ...values, approve } }, actor: 'user' } as never)).toMatchObject({ ok: false, reason: 'answer-invalid:approve' });
    expect((await milestone(h)).specState).toBe('draft');
  });
});

describe('a person is asked, with the reason', () => {
  it.each([
    ['a step that cannot be undone', plan({ exceptions: [other, wipe] }), {}, ['irreversible']],
    ['a command a model wrote', plan({ successCriteria: command }), {}, ['command-check']],
    ['a command inside a proposed value', plan({ successCriteria: [] }), { successCriteria: command }, ['command-check']],
  ])('%s', async (_name, spec, recommend, why) => {
    const h = await world();
    expect(await draft(h, spec, recommend)).toMatchObject({ ok: true, outcome: 'asked' });
    expect(await whyOf(h)).toEqual(why);
    expect((await milestone(h)).specState).toBe('draft');
    expect(await events(h, 'spec.proposed')).toEqual([]);
  });

  it.each(['planned', 'parked'])('a project that is %s', async (status) => {
    const h = await world(status);
    expect(await draft(h)).toMatchObject({ outcome: 'asked' });
    expect(await whyOf(h)).toEqual(['project-not-active']);
  });

  it('a plan that was approved and then changed in what it is for', async () => {
    const h = await world();
    await ok(h.c.setSpec({ commandId: h.cid(), ownerKind: 'milestone', ownerId: 'm1', spec: plan({ exceptions: [other], budget: { maxTurns: 5, maxMinutes: 50 } }), expectSpecRev: 0, actor: 'user', approve: true } as never));
    await ok(h.c.setSpec({ commandId: h.cid(), ownerKind: 'milestone', ownerId: 'm1', spec: plan({ goal: 'another goal', exceptions: [other], budget: { maxTurns: 5, maxMinutes: 50 } }), expectSpecRev: 1, actor: 'judgment' } as never));
    expect((await milestone(h)).specState).toBe('draft');
    expect(await draft(h, plan({ goal: 'another goal', exceptions: [other] }))).toMatchObject({ outcome: 'asked' });
    expect(await whyOf(h)).toEqual(['changed-after-approval']);
  });

  it.each([['whole', {}], ['and with a value nobody proposed', { goal: undefined }], ['not even written out', { successCriteria: [{ ...command[0], check: { kind: 'command' } }] }]])('a plan with a command, %s, is with the coordinator also where questions are not held back; another plan is with the owner', async (_name, more) => {
    const h = await world();
    await draft(h, plan({ successCriteria: command, exceptions: [other], ...more }));
    expect(await h.c.todo({ actor: 'person:owner' })).toEqual([]);
    expect(await h.c.todo({ actor: COORDINATOR_ACTOR })).toHaveLength(1);
    expect(await h.c.asks({ status: 'open', audience: 'owner' })).toEqual([]);
    expect((await h.c.attention({ milestoneId: 'm1' } as never)).items).toMatchObject([{ audience: 'coordinator' }]);
    const g = await world();
    await draft(g, plan({ exceptions: [other, wipe] }));
    expect(await g.c.todo({ actor: 'person:owner' })).toHaveLength(1);
  });

  it.each(['the values', 'the recommendation', 'the item'])('an answer with %s and a no leaves a draft that code does not take later, and asks for no split', async (how) => {
    const h = await world('planned');
    await draft(h);
    const ask = (await gaps(h, 'open'))[0]!;
    const values = Object.fromEntries(ask.items!.filter((i) => i.path !== 'approve').map((i) => [i.path, i.recommend]));
    expect(await h.c.answerSpecGap({ commandId: h.cid(), askId: ask.id, answer: how === 'the values' ? { values, approve: false } : how === 'the item' ? { values: { ...values, approve: 'false' } } : { choice: 'accept-recommended', approve: false }, actor: 'user' } as never)).toMatchObject({ ok: true, specState: 'draft', outcome: 'taken-back' });
    expect(await events(h, 'spec.split_requested')).toEqual([]);
    expect(await events(h, 'spec.approved')).toEqual([]);
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active' }));
    expect(await draft(h, plan({ goal: 'the other job retries' }))).toMatchObject({ outcome: 'asked' });
    expect(await whyOf(h)).toEqual(['taken-back']);
    expect(await events(h, 'spec.proposed')).toEqual([]);
  });

  it('a no counts also while a value is missing, and a yes may come as the value of its item', async () => {
    const h = await world('planned');
    await draft(h);
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active' }));
    const ask = (await gaps(h, 'open'))[0]!;
    const values = Object.fromEntries(ask.items!.filter((i) => i.path !== 'approve').map((i) => [i.path, i.recommend]));
    const fail = { id: 'x-tool', when: { kind: 'tool-fail' }, action: 'hold', reversible: true };
    expect(await h.c.answerSpecGap({ commandId: h.cid(), askId: ask.id, answer: { values: { ...values, 'exceptions.other': fail }, approve: false }, actor: 'user' } as never)).toMatchObject({ ok: true, specState: 'draft', outcome: 'taken-back' });
    const g = await world('planned');
    await draft(g);
    const second = (await gaps(g, 'open'))[0]!;
    expect(await g.c.answerSpecGap({ commandId: g.cid(), askId: second.id, answer: { values: { ...values, approve: 'maybe' } }, actor: 'user' } as never)).toMatchObject({ ok: false, reason: 'answer-invalid:approve' });
    expect(await g.c.answerSpecGap({ commandId: g.cid(), askId: second.id, answer: { values: { ...values, approve: 'false' }, approve: true }, actor: 'user' } as never)).toMatchObject({ ok: false, reason: 'answer-invalid:approve' });
    expect(await g.c.answerSpecGap({ commandId: g.cid(), askId: second.id, answer: { values: { ...values, approve: 'true' } }, actor: 'user' } as never)).toMatchObject({ ok: true, specState: 'approved' });
  });

  it('a no alone is enough while a value nobody proposed is open', async () => {
    const h = await world();
    await draft(h, plan({ detail: undefined }));
    const ask = (await gaps(h, 'open'))[0]!;
    expect(await h.c.answerSpecGap({ commandId: h.cid(), askId: ask.id, answer: { values: { approve: false } }, actor: 'user' } as never)).toMatchObject({ ok: true, specState: 'draft', outcome: 'taken-back' });
  });

  it('a plan approved in another way closes its question, and a late answer changes nothing', async () => {
    const h = await world('planned');
    await draft(h, plan({ exceptions: [other], scope: { allow: ['src'], forbid: [] }, budget: { maxTurns: 5, maxMinutes: 50 } }));
    const ask = (await gaps(h, 'open'))[0]!;
    const m = await milestone(h);
    await ok(h.c.setSpec({ commandId: h.cid(), ownerKind: 'milestone', ownerId: 'm1', spec: m.spec, expectSpecRev: m.specRev, actor: 'user', approve: true } as never));
    expect(await gaps(h, 'open')).toEqual([]);
    expect(await h.c.answerSpecGap({ commandId: h.cid(), askId: ask.id, answer: { values: {}, approve: false }, actor: 'user' } as never)).toMatchObject({ ok: false });
    expect((await milestone(h)).specState).toBe('approved');
  });

  it('a question from before the reasons were stored is known by its item', () => {
    expect(asksForCommand([{ path: 'successCriteria.c1.check', reason: 'risk' }, { path: 'approve', reason: 'approve' }] as never)).toBe(true);
    expect(asksForCommand([{ path: 'scope.forbid', reason: 'risk' }, { path: 'successCriteria', reason: 'missing' }] as never)).toBe(false);
  });

  it('a plan with a command is with the coordinator until a coordinator files its sentence; no judgment run reads for it', async () => {
    const h = await world('active', { questionBriefs: OwnerQuestions.parse({ briefs: 'on' }) });
    await draft(h, plan({ successCriteria: command, exceptions: [other] }));
    const ask = (await gaps(h, 'open'))[0]!;
    const list = async (actor: string) => (await h.c.todo({ actor })).map((i) => i.id);
    expect(await h.c.briefsDue({})).toEqual([]);
    expect(await list('person:owner')).toEqual([]);
    expect(await list(COORDINATOR_ACTOR)).toEqual([`ask:${ask.id}`]);
    const { searched } = (await h.c.briefReading({ askId: ask.id }))!;
    const brief = { state: 'ready', what: 'May the tests be run as the check?', options: [{ id: 'accept-recommended', label: 'Yes', effect: 'The tests run after each change.' }], recommend: 'accept-recommended', recommendWhy: 'They only read.', searched };
    await h.c.applyJudgment({ commandId: h.cid(), site: 'brief', actions: [{ op: 'brief', askId: ask.id, brief }] } as never);
    expect(await list('person:owner')).toEqual([]);
    expect(await h.c.briefQuestion({ commandId: h.cid(), askId: ask.id, brief, actor: 'coordinator:c1' })).toMatchObject({ ok: true });
    expect(await list('person:owner')).toEqual([`ask:${ask.id}`]);
  });
});

describe('where questions are not held back', () => {
  it('a question about a command stays with the coordinator while its reading is no sentence for the owner', async () => {
    const h = await world();
    await draft(h, plan({ successCriteria: command, exceptions: [other] }));
    const ask = (await gaps(h, 'open'))[0]!;
    const { searched } = (await h.c.briefReading({ askId: ask.id }))!;
    expect(await h.c.briefQuestion({ commandId: h.cid(), askId: ask.id, brief: { state: 'not-for-owner', reason: 'The command is the one of the project.', searched }, actor: 'coordinator:c1' })).toMatchObject({ ok: true });
    expect(await h.c.todo({ actor: 'person:owner' })).toEqual([]);
    expect(await h.c.asks({ status: 'open', audience: 'owner' })).toEqual([]);
    expect(await h.c.todo({ actor: COORDINATOR_ACTOR })).toHaveLength(1);
  });

  it.each(['on', 'off'] as const)('a command together with a value nobody proposed reaches the owner through the coordinator, and is answered with the value (briefs %s)', async (briefs) => {
    const h = await world('active', { questionBriefs: OwnerQuestions.parse({ briefs }) });
    await draft(h, plan({ goal: undefined, successCriteria: command, exceptions: [other] }));
    const ask = (await gaps(h, 'open'))[0]!;
    expect(ask.options).toEqual([]);
    expect(await h.c.todo({ actor: 'person:owner' })).toEqual([]);
    expect(await h.c.todo({ actor: COORDINATOR_ACTOR })).toHaveLength(1);
    const { searched } = (await h.c.briefReading({ askId: ask.id }))!;
    const brief = { state: 'ready', what: 'What is this work for, and may the tests be its check?', options: [{ id: 'values', label: 'Say what it is for', effect: 'The plan is approved with your words.' }], recommend: 'values', recommendWhy: 'Nobody else knows it.', searched };
    expect(await h.c.briefQuestion({ commandId: h.cid(), askId: ask.id, brief, actor: 'coordinator:c1' })).toMatchObject({ ok: true });
    const [mine] = await h.c.todo({ actor: 'person:owner' });
    expect(mine).toMatchObject({ id: `ask:${ask.id}` });
    const [shown] = await h.c.asks({ status: 'open', audience: 'owner' });
    expect(shown).toMatchObject({ recommend: null, brief: { recommend: 'values' } });
    const card = ownerCardOfBrief(ownerCardOfSpecGap(mine as never, shown as never), mine!.id, shown as never, shown!.brief as never);
    expect(card.rows.map((r) => r.key)).toContain('item:goal');
    expect(card.answerWith.join(' ')).toContain('--value goal=<value>');
    const values = Object.fromEntries(ask.items!.filter((i) => i.path !== 'approve').map((i) => [i.path, i.recommend ?? 'a failed sync is retried']));
    expect(await h.c.answerSpecGap({ commandId: h.cid(), askId: ask.id, answer: { values, approve: true }, actor: 'user' } as never)).toMatchObject({ ok: true, specState: 'approved' });
  });

  it('a no alone is an answer; a yes alone is none', async () => {
    const h = await world('planned');
    await draft(h);
    const ask = (await gaps(h, 'open'))[0]!;
    const say = (approve: boolean) => h.c.answerSpecGap({ commandId: h.cid(), askId: ask.id, answer: { approve }, actor: 'user' } as never).then((r) => r, () => ({ ok: false }));
    expect(await say(true)).toMatchObject({ ok: false });
    expect(await say(false)).toMatchObject({ ok: true, specState: 'draft', outcome: 'taken-back' });
  });

  it('the sentence of a coordinator about a command reaches the owner with the question', async () => {
    const h = await world();
    await draft(h, plan({ successCriteria: command, exceptions: [other] }));
    const ask = (await gaps(h, 'open'))[0]!;
    const { searched } = (await h.c.briefReading({ askId: ask.id }))!;
    const brief = { state: 'ready', what: 'May the tests be run as the check?', options: [{ id: 'accept-recommended', label: 'Yes', effect: 'The tests run after each change.' }], recommend: 'accept-recommended', recommendWhy: 'They only read.', searched };
    expect(await h.c.briefQuestion({ commandId: h.cid(), askId: ask.id, brief, actor: 'coordinator:c1' })).toMatchObject({ ok: true });
    expect(await h.c.asks({ status: 'open', audience: 'owner' })).toMatchObject([{ id: ask.id, brief: { what: 'May the tests be run as the check?' } }]);
  });
});

describe('taking a plan back (SV4u)', () => {
  it('the plan is a draft again, the next draft gets the words once, and the plan is asked for from then on', async () => {
    const h = await world();
    await draft(h);
    const before = await milestone(h);
    expect(await undo(h)).toEqual({ ok: true, milestoneId: 'm1', specRev: before.specRev + 1, specState: 'draft' });
    expect((await events(h, 'spec.taken_back'))[0]).toMatchObject({ actor: 'user', payload: { reason: 'the retry belongs into the other job' } });
    expect(await h.c.specDrafts({ limit: 20 })).toMatchObject([{ ownerId: 'm1', ownerWords: { text: 'the retry belongs into the other job' } }]);
    expect(await draft(h, plan({ goal: 'the other job retries' }))).toMatchObject({ outcome: 'asked' });
    expect(await whyOf(h)).toEqual(['taken-back']);
    expect(await h.c.specDrafts({ limit: 20 })).toEqual([]);
  });

  it('only the owner or a coordinator, and only a plan that was taken', async () => {
    const h = await world();
    expect(await undo(h)).toMatchObject({ ok: false, reason: 'plan-not-proposed' });
    await draft(h);
    expect(await undo(h, 'declared:s1')).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await undo(h, 'judgment')).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await undo(h, 'coordinator:c1')).toMatchObject({ ok: true });
  });
});

describe('taking a question back (SV5x)', () => {
  /** A question that was opened while the project was not active, as the ones from before the rule: the plan of now needs no person. */
  async function asked() {
    const h = await world('planned');
    await draft(h);
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active' }));
    return { h, ask: (await gaps(h, 'open'))[0]! };
  }

  it('the list says what the rule would do and changes nothing', async () => {
    const { h, ask } = await asked();
    const at = (await h.c.events({ afterSeq: 0, limit: 1000 })).length;
    expect(await h.c.planQuestions({})).toMatchObject([{ askId: ask.id, milestoneId: 'm1', projectId: 'alpha', verdict: 'take', why: [], taken: ['exceptions.other-fallback', 'scope.forbid', 'output'] }]);
    expect((await h.c.events({ afterSeq: 0, limit: 1000 })).length).toBe(at);
    expect(await gaps(h, 'open')).toHaveLength(1);
  });

  it('the question stays as cancelled with its reason, the plan is taken, and it is not asked again', async () => {
    const { h, ask } = await asked();
    expect(await withdraw(h, ask.id, 'coordinator:c1')).toEqual({ ok: true, askId: ask.id, milestoneId: 'm1', specState: 'proposed' });
    expect(await gaps(h)).toMatchObject([{ id: ask.id, status: 'cancelled', items: ask.items, answer: null }]);
    expect((await events(h, 'spec.gap_withdrawn'))[0]).toMatchObject({ actor: 'coordinator:c1', payload: { askId: ask.id, reason: 'nobody has to decide this' } });
    expect(await h.c.specDrafts({ limit: 20 })).toEqual([]);
    expect(await withdraw(h, ask.id)).toMatchObject({ ok: false, reason: 'ask-not-open' });
  });

  it('refused for anybody else, without a reason, and while a person has to decide', async () => {
    const { h, ask } = await asked();
    expect(await withdraw(h, ask.id, 'declared:s1')).toMatchObject({ ok: false, reason: 'not-owner' });
    await expect(withdraw(h, ask.id, 'user', '  ')).rejects.toThrow();
    const g = await world();
    await draft(g, plan({ exceptions: [other, wipe] }));
    const needed = (await gaps(g, 'open'))[0]!;
    expect(await withdraw(g, needed.id)).toMatchObject({ ok: false, reason: 'question-still-needed', why: ['irreversible'] });
    expect(await gaps(g, 'open')).toHaveLength(1);
    expect(await g.c.planQuestions({})).toMatchObject([{ verdict: 'ask', why: ['irreversible'] }]);
  });
});

it.each(['on', 'off'] as const)('withdraw and undo leave nothing behind that a later answer could be taken for, and the second of two is refused (briefs: %s)', async (briefs) => {
  const h = await world('planned', { questionBriefs: OwnerQuestions.parse({ briefs }) });
  await draft(h);
  await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active' }));
  const ask = (await gaps(h, 'open'))[0]!;
  const id = { commandId: 'same' };
  const off = { ...id, askId: ask.id, by: 'user', reason: 'nobody has to decide this' };
  expect(await h.c.withdrawPlanQuestion(off)).toMatchObject({ ok: true, specState: 'proposed' });
  expect(await h.c.withdrawPlanQuestion(off)).toMatchObject({ ok: false });
  expect(await events(h, 'spec.gap_withdrawn')).toHaveLength(1);
  const back = { ...id, milestoneId: 'm1', by: 'user', reason: 'no' };
  expect(await h.c.undoPlan(back)).toMatchObject({ ok: true, specState: 'draft' });
  expect(await h.c.undoPlan(back)).toMatchObject({ ok: false });
  expect(await events(h, 'spec.taken_back')).toHaveLength(1);
  await draft(h);
  const next = (await gaps(h, 'open'))[0]!;
  expect(await h.c.answerTodo({ ...id, itemId: `ask:${next.id}`, acceptRecommended: true, actor: 'user' } as never)).toMatchObject({ ok: true });
  expect(await gaps(h, 'open')).toEqual([]);
  expect((await milestone(h)).specState).toBe('approved');
});

describe('`proposed` is no permission', () => {
  it('a task of a milestone is judged the same with a draft plan and with a taken one', async () => {
    const of = async (take: boolean) => {
      const h = await world(take ? 'active' : 'planned');
      expect(await draft(h)).toMatchObject({ outcome: take ? 'proposed' : 'asked' });
      const t = await mk(h, { project: 'alpha', state: 'backlog' });
      await ok(h.c.setMilestone({ commandId: h.cid(), taskId: t.id, rev: (await get(h, t.id)).rev, milestone: 'm1', actor: 'user' } as never));
      return { gate: (await h.c.spec({ taskId: t.id }))!.gate, tier: (await h.c.spec({ taskId: t.id }))!.tier, state: (await get(h, t.id)).state };
    };
    expect(await of(true)).toEqual(await of(false));
  });

  it('no code outside the ones that write and show the state of a plan reads it: a new reader has to be looked at here', () => {
    const root = fileURLToPath(new URL('../../../../', import.meta.url));
    const reads: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', 'dist', 'test', 'fixtures'].includes(e.name)) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(?:ts|js|mjs)$/.test(e.name) && /specState|['"`]proposed['"`]/.test(readFileSync(p, 'utf8'))) reads.push(relative(root, p).replaceAll('\\', '/'));
      }
    };
    for (const d of ['apps', 'packages']) walk(join(root, d));
    // Each of these writes the state, hands it on or prints it. None starts work, spends or sends anything because of it.
    expect(reads.sort()).toEqual([
      'apps/cli/src/chat.ts',
      'apps/cli/src/main.ts',
      'packages/contracts/src/modules/ledger.ts',
      'packages/contracts/src/spec.ts',
      'packages/core/ledger/src/elicit.ts',
      'packages/core/ledger/src/index.ts',
      'packages/core/ledger/src/model.ts',
      'packages/core/ledger/src/specs.ts',
    ]);
    // In the ledger the state is compared in the elicitation alone; the gate and the start of a task never ask for it.
    const source = (f: string): string => readFileSync(join(root, 'packages/core/ledger/src', f), 'utf8');
    expect(source('specs.ts')).not.toMatch(/['"]proposed['"]/);
    expect(source('decide.ts')).not.toMatch(/specState/);
    expect(source('index.ts')).not.toMatch(/===\s*['"]proposed['"]/);
  });
});
