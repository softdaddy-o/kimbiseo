import { describe, expect, it } from 'vitest';
import { askActionFlaw, defaultAnswerable, dueActionOf } from '@kimbiseo/contracts';
import { HOUR, boot, get, mk, ns, ok, start, toAsking, tr } from './helpers.js';

// Unit AI-3 (action-items.md 2.1, 3 T1 and T7): the columns of a question, the checks of AI1 and AI2, and the due sweep.

const patchAsk = async (h: Awaited<ReturnType<typeof boot>>, id: string, patch: Record<string, unknown>) => h.storage.namespace('ledger').transaction((tx) => tx.update('asks', id, patch));
const askRow = async (h: Awaited<ReturnType<typeof boot>>, id: string) => (await ns(h, 'asks', { id }))[0]!;

describe('askActionFlaw (AI1, AI2)', () => {
  it('refuses an assignee from a run, an invalid actor, and a due time without an action', () => {
    expect(askActionFlaw({ assignee: 'person:owner' }, false)).toBe('ask-assignee-not-allowed');
    expect(askActionFlaw({ assignee: 'person:owner' }, true)).toBeNull();
    expect(askActionFlaw({ assignee: 'nonsense' }, true)).toBe('ask-assignee-invalid');
    expect(askActionFlaw({ assignee: 'robot:x' }, true)).toBe('ask-assignee-invalid');
    expect(askActionFlaw({ dueAt: '2030-01-02T00:00:00.000Z' }, false)).toBe('ask-due-needs-action');
    expect(askActionFlaw({ dueAt: 'soon', onDue: 'cancel' }, true)).toBe('ask-due-invalid');
    expect(askActionFlaw({ dueAt: '2030-01-02T00:00:00.000Z', onDue: 'cancel' }, true)).toBeNull();
    expect(askActionFlaw({ dueAt: '2030-01-02T00:00:00.000Z', onDue: 'escalate' }, false)).toBeNull();
    expect(askActionFlaw({ dueAt: '2030-01-02T00:00:00.000Z', onDue: 'escalate' }, true, Date.parse('2030-01-03T00:00:00.000Z'))).toBe('ask-due-in-past');
  });
  it('a default needs an option the question has and a reversible question', () => {
    expect(askActionFlaw({ onDue: 'default', options: ['a'] }, true)).toBe('ask-default-needs-option');
    expect(askActionFlaw({ onDue: 'default', defaultOption: 'z', options: ['a'] }, true)).toBe('ask-default-needs-option');
    expect(askActionFlaw({ onDue: 'default', defaultOption: 'a', options: ['a'], reversible: false }, true)).toBe('ask-default-not-reversible');
    expect(askActionFlaw({ onDue: 'default', defaultOption: 'a', options: ['a'], reversible: true }, true)).toBeNull();
  });
});

describe('defaultAnswerable (reversibility decided in code)', () => {
  const ok1 = { kind: 'decision', decision: 'run-question', subject: 's', reversible: true, options: ['a', 'b'], defaultOption: 'a' };
  it('only a plain choice with its default among the options', () => {
    expect(defaultAnswerable(ok1)).toBe(true);
    expect(defaultAnswerable({ ...ok1, reversible: false })).toBe(false);
    expect(defaultAnswerable({ ...ok1, defaultOption: 'z' })).toBe(false);
    expect(defaultAnswerable({ ...ok1, defaultOption: null })).toBe(false);
    expect(defaultAnswerable({ ...ok1, kind: 'result_review', decision: 'accept-result' })).toBe(false);
    expect(defaultAnswerable({ ...ok1, kind: 'user_action' })).toBe(false);
    expect(defaultAnswerable({ ...ok1, decision: 'escalation' })).toBe(false);
    expect(defaultAnswerable({ ...ok1, subject: 'policy:command:push' })).toBe(false);
  });
  it('a run is refused a default even when it claims reversible', () => {
    expect(askActionFlaw({ onDue: 'default', defaultOption: 'a', options: ['a'], reversible: true }, false)).toBe('ask-default-not-allowed');
  });
});

describe('dueActionOf (T7, pure)', () => {
  const base = { assignee: null, createdAt: '2030-01-01T00:00:00.000Z', dueAt: '2030-01-01T01:00:00.000Z', onDue: 'escalate' as const, defaultOption: null, reversible: true };
  const now = Date.parse('2030-01-01T02:00:00.000Z');
  it('does nothing before the time, or without a chain position', () => {
    expect(dueActionOf(base, ['person:owner', 'person:lead'], Date.parse('2030-01-01T00:30:00.000Z'))).toEqual({ do: 'none' });
    expect(dueActionOf(base, [], now)).toEqual({ do: 'none' });
    expect(dueActionOf({ ...base, assignee: 'person:lead' }, ['person:owner', 'person:lead'], now)).toEqual({ do: 'none' });
  });
  it('escalates to the next actor with the same span, and is bounded by the chain', () => {
    const a = dueActionOf(base, ['person:owner', 'person:lead'], now);
    expect(a).toEqual({ do: 'escalate', to: 'person:lead', dueAt: new Date(now + HOUR).toISOString() });
  });
  it('a default needs a reversible question', () => {
    const plain = { kind: 'direction', decision: 'run-question', subject: 's', options: ['a', 'b'] };
    expect(dueActionOf({ ...base, ...plain, onDue: 'default', defaultOption: 'a' }, [], now)).toEqual({ do: 'default', option: 'a' });
    expect(dueActionOf({ ...base, onDue: 'default', defaultOption: 'a', reversible: false }, [], now)).toEqual({ do: 'none' });
  });
});

describe('a run opens a question with AI-3 fields', () => {
  const open = async (h: Awaited<ReturnType<typeof boot>>, ask: Record<string, unknown>) => {
    const t = await mk(h, { title: 'asks' });
    const runId = await start(h, t.id);
    return tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject: 's', question: 'q', options: ['a', 'b'], ...ask } });
  };

  it('stores targets, and dueAt with the one action a run may name (escalate)', async () => {
    const h = await boot();
    const r = await ok(open(h, { targets: [{ type: 'change', ref: '9' }], dueAt: h.iso(HOUR), onDue: 'escalate' }));
    expect(await askRow(h, r.askId as string)).toMatchObject({ targets: [{ type: 'change', ref: '9' }], onDue: 'escalate' });
    expect((await h.c.todo({})).find((i) => i.origin.source === 'ask')).toMatchObject({ targets: [{ type: 'change', ref: '9' }], onDue: 'escalate', defaultOption: null, actors: ['person:owner'] });
  });

  it('B1: a run cannot give itself a default answer, an assignee, a cancel, a past time, a loose time or a policy subject', async () => {
    const h = await boot();
    expect(await open(h, { assignee: 'person:lead' })).toMatchObject({ ok: false, reason: 'ask-assignee-not-allowed' });
    expect(await open(h, { dueAt: h.iso(HOUR) })).toMatchObject({ ok: false, reason: 'ask-due-needs-action' });
    expect(await open(h, { dueAt: h.iso(HOUR), onDue: 'default', defaultOption: 'b' })).toMatchObject({ ok: false, reason: 'ask-default-not-allowed' });
    expect(await open(h, { dueAt: h.iso(HOUR), onDue: 'default' })).toMatchObject({ ok: false, reason: 'ask-action-not-allowed' });
    expect(await open(h, { dueAt: h.iso(HOUR), onDue: 'cancel' })).toMatchObject({ ok: false, reason: 'ask-action-not-allowed' });
    expect(await open(h, { dueAt: h.iso(-HOUR), onDue: 'escalate' })).toMatchObject({ ok: false, reason: 'ask-due-in-past' });
    expect(await open(h, { dueAt: '2030', onDue: 'escalate' })).toMatchObject({ ok: false, reason: expect.stringContaining('evidence-invalid') });
    expect(await open(h, { subject: 'policy:command:push' })).toMatchObject({ ok: false, reason: 'ask-subject-reserved' });
  });

  it('B1: whatever a run sets, the question is still open after the sweep, and the sweep says it is stuck', async () => {
    const h = await boot();
    const r = await ok(open(h, { dueAt: h.iso(HOUR), onDue: 'escalate' }));
    h.clock.advance(2 * HOUR);
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 1, answered: 0, escalated: 0, stuck: 1 });
    expect((await askRow(h, r.askId as string)).status).toBe('open');
    expect((await h.c.todo({})).map((i) => i.id)).toEqual([`ask:${r.askId}`]);
  });

  it('an ask with an assignee shows only for that actor', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    await patchAsk(h, a.askId, { assignee: 'person:lead' });
    expect(await h.c.todo({})).toEqual([]);
    expect((await h.c.todo({ actor: 'person:lead' })).map((i) => i.id)).toEqual([`ask:${a.askId}`]);
  });
});

describe('ledger.dueActions (T7)', () => {
  it('does nothing before the time and counts nothing for a question without a due action', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    await patchAsk(h, a.askId, { dueAt: h.iso(HOUR), onDue: 'default', defaultOption: 'a' });
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 0, answered: 0 });
    expect((await askRow(h, a.askId)).status).toBe('open');
  });

  it('default: answers the default option as the dispatcher once, and the task goes on', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    await patchAsk(h, a.askId, { dueAt: h.iso(HOUR), onDue: 'default', defaultOption: 'a' });
    h.clock.advance(2 * HOUR);
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 1, answered: 1, failed: 0 });
    const row = await askRow(h, a.askId);
    expect(row).toMatchObject({ status: 'answered', answeredBy: 'dispatcher', answer: { choice: 'a', byDefault: true } });
    expect((await get(h, a.id)).state).not.toBe('running');
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 0 });
  });

  it('default on an irreversible question is not done, and the dispatcher cannot answer any other way', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    await patchAsk(h, a.askId, { dueAt: h.iso(HOUR), onDue: 'default', defaultOption: 'a', reversible: false });
    h.clock.advance(2 * HOUR);
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 1, answered: 0 });
    expect((await askRow(h, a.askId)).status).toBe('open');
    const t = await get(h, a.id);
    expect(await tr(h, a.id, 'answer', 'dispatcher', { askId: a.askId, answer: { choice: 'a' } }, t.rev)).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
  });

  it('escalate: moves the question to the next actor of the chain, once per chain step', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned', settings: {} }));
    await h.storage.namespace('ledger').transaction((tx) => tx.update('projects', 'alpha', { settings: { actors: { escalation: ['person:owner', 'person:lead'] } } }));
    const a = await toAsking(h, { title: 'asks', project: 'alpha' } as never);
    await patchAsk(h, a.askId, { dueAt: h.iso(HOUR), onDue: 'escalate' });
    h.clock.advance(2 * HOUR);
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 1, escalated: 1 });
    expect(await askRow(h, a.askId)).toMatchObject({ assignee: 'person:lead', status: 'open' });
    h.clock.advance(2 * HOUR);
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 1, escalated: 0 });
    expect((await askRow(h, a.askId)).assignee).toBe('person:lead');
    expect((await ns(h, 'events', { type: 'todo.reassigned' })).length).toBe(1);
  });

  it('cancel: cancels a question that holds no task, and leaves one that does', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    await patchAsk(h, a.askId, { dueAt: h.iso(HOUR), onDue: 'cancel' });
    h.clock.advance(2 * HOUR);
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 1, cancelled: 0 });
    expect((await askRow(h, a.askId)).status).toBe('open');
  });

  it('cancel: a milestone question holds no task, so it is cancelled with an event', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned', settings: {} }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } }));
    const spec = { goal: 'g', detail: 'd', output: { artifactKind: 'result' }, successCriteria: [{ id: 'c1', text: 't', required: true, check: { kind: 'file', path: 'out.txt' } }] };
    await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec, recommend: {} }] } as never);
    const ask = (await ns(h, 'asks', { status: 'open' }))[0]!;
    await patchAsk(h, ask.id as string, { dueAt: h.iso(HOUR), onDue: 'cancel' });
    h.clock.advance(2 * HOUR);
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 1, cancelled: 1 });
    expect((await askRow(h, ask.id as string)).status).toBe('cancelled');
    expect((await ns(h, 'events', { type: 'todo.cancelled' }))[0]).toMatchObject({ taskId: 'milestone:m1' });
  });

  it('an answer of the owner before the sweep is left alone', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    await patchAsk(h, a.askId, { dueAt: h.iso(HOUR), onDue: 'default', defaultOption: 'a' });
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${a.askId}`, actor: 'user', choice: 'b' }));
    h.clock.advance(2 * HOUR);
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 0, answered: 0, failed: 0, stuck: 0 });
    expect(await askRow(h, a.askId)).toMatchObject({ answer: { choice: 'b' }, answeredBy: 'user' });
  });

  it('a default that cannot be applied is counted as failed and the others go on', async () => {
    const h = await boot();
    const bad = await toAsking(h, { title: 'bad' });
    const good = await toAsking(h, { title: 'good' });
    for (const a of [bad, good]) await patchAsk(h, a.askId, { dueAt: h.iso(HOUR), onDue: 'default', defaultOption: 'a' });
    await h.storage.namespace('ledger').transaction((tx) => tx.update('tasks', bad.id, { state: 'ready' }));
    h.clock.advance(2 * HOUR);
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 2, answered: 1, failed: 1, stuck: 1 });
    expect((await askRow(h, bad.askId)).status).toBe('open');
    expect((await askRow(h, good.askId)).status).toBe('answered');
  });

  it('a default for a question that is not a plain choice (a result to check, a policy question) is not answered', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    await patchAsk(h, a.askId, { subject: 'policy:command:push', dueAt: h.iso(HOUR), onDue: 'default', defaultOption: 'a' });
    h.clock.advance(2 * HOUR);
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 1, answered: 0, stuck: 1 });
    expect((await askRow(h, a.askId)).status).toBe('open');
  });
});
