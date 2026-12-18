import { describe, expect, it } from 'vitest';
import { askActionFlaw, dueActionOf } from '@kimbiseo/contracts';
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
    expect(askActionFlaw({ dueAt: 'soon', onDue: 'cancel' }, false)).toBe('ask-due-invalid');
    expect(askActionFlaw({ dueAt: '2030-01-02T00:00:00.000Z', onDue: 'cancel' }, false)).toBeNull();
  });
  it('a default needs an option the question has and a reversible question', () => {
    expect(askActionFlaw({ onDue: 'default', options: ['a'] }, false)).toBe('ask-default-needs-option');
    expect(askActionFlaw({ onDue: 'default', defaultOption: 'z', options: ['a'] }, false)).toBe('ask-default-needs-option');
    expect(askActionFlaw({ onDue: 'default', defaultOption: 'a', options: ['a'], reversible: false }, false)).toBe('ask-default-not-reversible');
    expect(askActionFlaw({ onDue: 'default', defaultOption: 'a', options: ['a'], reversible: true }, false)).toBeNull();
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
    expect(dueActionOf({ ...base, onDue: 'default', defaultOption: 'a' }, [], now)).toEqual({ do: 'default', option: 'a' });
    expect(dueActionOf({ ...base, onDue: 'default', defaultOption: 'a', reversible: false }, [], now)).toEqual({ do: 'none' });
  });
});

describe('a run opens a question with AI-3 fields', () => {
  it('stores targets and dueAt, and refuses an assignee', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'asks' });
    const runId = await start(h, t.id);
    const bad = await tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject: 's', question: 'q', options: ['a'], assignee: 'person:lead' } });
    expect(bad).toMatchObject({ ok: false, reason: 'ask-assignee-not-allowed' });
    const noAction = await tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject: 's', question: 'q', options: ['a'], dueAt: h.iso(HOUR) } });
    expect(noAction).toMatchObject({ ok: false, reason: 'ask-due-needs-action' });
    const r = await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject: 's', question: 'q', options: ['a', 'b'], targets: [{ type: 'change', ref: '9' }], dueAt: h.iso(HOUR), onDue: 'default', defaultOption: 'b' } }));
    const row = await askRow(h, r.askId as string);
    expect(row).toMatchObject({ targets: [{ type: 'change', ref: '9' }], onDue: 'default', defaultOption: 'b' });
    const item = (await h.c.todo({})).find((i) => i.origin.source === 'ask');
    expect(item).toMatchObject({ targets: [{ type: 'change', ref: '9' }], onDue: 'default', defaultOption: 'b', actors: ['person:owner'] });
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
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings: {} }));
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
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings: {} }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } }));
    const spec = { goal: 'g', detail: 'd', output: { artifactKind: 'result' }, successCriteria: [{ id: 'c1', text: 't', required: true, check: { kind: 'file', path: 'out.txt' } }] };
    await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec, recommend: {} }] } as never);
    const ask = (await ns(h, 'asks', { status: 'open' }))[0]!;
    await patchAsk(h, ask.id as string, { dueAt: h.iso(HOUR), onDue: 'cancel' });
    h.clock.advance(2 * HOUR);
    expect(await h.c.dueActions({})).toMatchObject({ overdue: 1, cancelled: 1 });
    expect((await askRow(h, ask.id as string)).status).toBe('cancelled');
    expect((await ns(h, 'events', { type: 'todo.cancelled' })).length).toBe(1);
  });
});
