import { describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { INTAKE_START, IntakeGateRefused } from '../src/model.js';
import { boot, get, mk, ok, tr } from './helpers.js';
import type { H } from './helpers.js';

// coordinator-intake.md 2 and 7: a judgment `create` starts the task when the gate passes and keeps it in backlog, with one line, when a strict gate refuses; promote and demote are for the owner or a coordinator.

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const session: Principal = { kind: 'session', id: GUID, credentialId: 'c1' };
const declared: Principal = { kind: 'declared', id: GUID, credentialId: null };
const coordinator: Principal = { kind: 'coordinator', id: GUID, credentialId: 'c2' };

async function world(settings: Record<string, unknown> = {}) {
  const h = await boot();
  await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings }));
  await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1 }));
  return h;
}

const judge = (h: H, actions: Array<Record<string, unknown>>, commandId = h.cid()) => h.c.applyJudgment({ commandId, site: 'inbox', actions } as never);
const post = (h: H, text = 'do it') => ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text }));
const body = { purpose: 'p', successDefinition: 's', detail: 'd' };
const lines = async (h: H, taskId: string) => (await h.c.thread({ taskId })).filter((e) => e.text.includes('intake.gate-refused'));

// A light task (a milestone, a goal) whose gate is strict: the project settings decide whether it passes.
const light = (via: string, over: Record<string, unknown> = {}) => ({ op: 'create', via, title: 'Retry the sync', project: 'alpha', milestone: 'm1', spec: { goal: 'retry three times' }, body, ...over });

describe('J1 create starts the task when the gate passes', () => {
  it('the constant is ready', () => expect(INTAKE_START).toBe('ready'));

  it('a micro task passes the gate: ready, no gate line', async () => {
    const h = await world();
    const p = await post(h);
    const r = (await judge(h, [{ op: 'create', via: p.id, title: 'Small', project: 'alpha', body }])).results[0]!;
    expect(r).toMatchObject({ ok: true });
    expect(await get(h, r.taskId!)).toMatchObject({ state: 'ready' });
    expect(await lines(h, r.taskId!)).toEqual([]);
  });

  const refusing = (via: string, over: Record<string, unknown> = {}) => light(via, { spec: { goal: 'retry three times', check: { kind: 'command', cmd: ' ' } }, ...over });
  const counts = async (h: H) => ({ tasks: (await h.c.find({ states: ['backlog', 'ready'] })).length, transitions: (await h.c.events({ afterSeq: 0, limit: 1000 })).length });

  it('a strict refusal keeps the request in backlog with exactly one line, and V2 gives the same reason', async () => {
    const h = await world({ specGate: 'strict' });
    const p = await post(h);
    const r = (await judge(h, [refusing(p.id as string)])).results[0]!;
    expect(r).toMatchObject({ ok: true });
    const t = await get(h, r.taskId!);
    expect(t.state).toBe('backlog');
    expect(await h.c.inbox({ status: 'created' })).toMatchObject([{ id: p.id, taskId: t.id }]);
    const found = await lines(h, t.id);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: 'system', by: 'ledger' });
    const parsed = IntakeGateRefused.parse(JSON.parse(found[0]!.text));
    expect(parsed).toEqual({ event: 'intake.gate-refused', reason: 'spec-missing:check', tier: 'small', via: `inbox:${p.id}` });
    expect((await h.c.transitions({ taskId: t.id }))[0]).toMatchObject({ rule: 'V1', to: 'backlog' });
    expect(await h.as(USER).transition({ commandId: h.cid(), taskId: t.id, event: 'promote', rev: t.rev, actor: 'user', evidence: { reason: 'go' } })).toMatchObject({ ok: false, reason: parsed.reason });
  });

  it('the same action replayed creates no second task and no second line', async () => {
    const h = await world({ specGate: 'strict' });
    const p = await post(h);
    const id = h.cid();
    const first = (await judge(h, [refusing(p.id as string)], id)).results[0]!;
    const before = await counts(h);
    const again = (await judge(h, [refusing(p.id as string)], id)).results[0]!;
    expect(again).toMatchObject({ ok: true, taskId: first.taskId });
    expect(await counts(h)).toEqual(before);
    expect(await lines(h, first.taskId!)).toHaveLength(1);
  });

  it('a warn gate creates ready with its own decision event and no line; off creates ready with neither', async () => {
    const warn = await world({ specGate: 'warn' });
    const pw = await post(warn);
    const w = (await judge(warn, [refusing(pw.id as string)])).results[0]!;
    expect(await get(warn, w.taskId!)).toMatchObject({ state: 'ready' });
    expect((await warn.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'spec.gate_warned')).toHaveLength(1);
    expect(await lines(warn, w.taskId!)).toEqual([]);
    const off = await world({ specGate: 'off' });
    const po = await post(off);
    const o = (await judge(off, [refusing(po.id as string)])).results[0]!;
    expect(await get(off, o.taskId!)).toMatchObject({ state: 'ready' });
    expect((await off.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'spec.gate_warned')).toHaveLength(0);
    expect(await lines(off, o.taskId!)).toEqual([]);
  });

  it('a user create with state ready is still refused by a strict gate (only the intake keeps the request)', async () => {
    const h = await world({ specGate: 'strict' });
    expect(await h.c.create({ commandId: h.cid(), title: 't', actor: 'user', project: 'alpha', milestone: 'm1', state: 'ready' } as never)).toMatchObject({ ok: false, reason: 'spec-missing:goal' });
  });
});

describe('atomicity of a strict refusal', () => {
  it('the task, its V1 transition and the line are written together; when the line writer fails, none of them exists', async () => {
    let fail = false;
    const h = await boot({
      unsafeTestAfterApply: async () => {
        if (fail) throw new Error('line writer failed');
      },
    });
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings: { specGate: 'strict' } }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1 }));
    const p = await post(h);
    const action = light(p.id as string, { spec: { goal: 'retry three times', check: { kind: 'command', cmd: ' ' } } });
    fail = true;
    const r = await judge(h, [action]).then((x) => x.results[0], () => undefined);
    expect(r?.ok ?? false).toBe(false);
    expect(await h.c.find({ states: ['backlog', 'ready'] })).toEqual([]);
    expect(await h.c.inbox({ status: 'new' })).toMatchObject([{ id: p.id }]);
    expect((await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'task.transitioned')).toEqual([]);
    fail = false;
    const again = (await judge(h, [action])).results[0]!;
    expect(again).toMatchObject({ ok: true });
    const t = await get(h, again.taskId!);
    expect(t.state).toBe('backlog');
    expect(await lines(h, t.id)).toHaveLength(1);
    expect(await h.c.transitions({ taskId: t.id })).toHaveLength(1);
  });
});

describe('promote and demote: the caller rule of the class user', () => {
  it('the owner and a coordinator may promote and demote; a session and a declared caller are not-owner although they claim user', async () => {
    const h = await world();
    const t = await mk(h, { state: 'backlog' });
    const claim = async (c: H['c'], event: 'promote' | 'demote', _rev: number) => c.transition({ commandId: h.cid(), taskId: t.id, event, rev: (await get(h, t.id)).rev, actor: 'user', evidence: { reason: 'go' } });
    expect(await claim(h.as(session), 'promote', 1)).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await claim(h.as(declared), 'promote', 1)).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await get(h, t.id)).toMatchObject({ state: 'backlog', rev: 1 });
    expect(await claim(h.as(USER), 'promote', 1)).toMatchObject({ ok: true, state: 'ready' });
    expect(await claim(h.as(session), 'demote', 1)).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await claim(h.as(declared), 'demote', 1)).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await claim(h.as(coordinator), 'demote', 1)).toMatchObject({ ok: true, state: 'backlog' });
    expect(await claim(h.as(coordinator), 'promote', 1)).toMatchObject({ ok: true, state: 'ready' });
  });

  it('the judgment actor still promotes and demotes, and a gate refusal leaves the task in backlog with its reason', async () => {
    const h = await world();
    const t = await mk(h, { state: 'backlog' });
    expect(await h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'promote', rev: 1, actor: 'judgment', evidence: {} })).toMatchObject({ ok: true, state: 'ready' });
    expect(await tr(h, t.id, 'demote', 'judgment')).toMatchObject({ ok: true, state: 'backlog' });
    const g = await world({ specGate: 'strict' });
    const noGoal = await ok(g.c.create({ commandId: g.cid(), title: 'no goal', actor: 'user', project: 'alpha', milestone: 'm1' } as never));
    expect(await g.as(USER).transition({ commandId: g.cid(), taskId: noGoal.id as string, event: 'promote', rev: 1, actor: 'user', evidence: { reason: 'go' } })).toMatchObject({ ok: false, reason: 'spec-missing:goal' });
    expect(await get(g, noGoal.id as string)).toMatchObject({ state: 'backlog' });
  });
});

describe('the line of a refused intake create', () => {
  it('the schema accepts the gate reasons and no sentence', () => {
    expect(IntakeGateRefused.safeParse({ event: 'intake.gate-refused', reason: 'spec-missing:goal', tier: 'small', via: 'inbox:x' }).success).toBe(true);
    expect(IntakeGateRefused.safeParse({ event: 'intake.gate-refused', reason: 'The goal is missing', tier: 'small', via: 'inbox:x' }).success).toBe(false);
  });
});
