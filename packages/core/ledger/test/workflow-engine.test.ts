import { describe, expect, it } from 'vitest';
import { defaultWorkflow } from '../src/workflow-default.js';
import { boot, mk, ok, start, tr } from './helpers.js';

// workflow-config.md decision 2: a decider decides what an event does; the active definition says whether that route is open to this caller.
describe('the engine consults the workflow definition', () => {
  it('refuses to start on a definition that fails the load-time check', async () => {
    const d = structuredClone(defaultWorkflow());
    d.routes = d.routes.filter((r) => r.id !== 'V4');
    await expect(boot({ workflow: d })).rejects.toThrow(/not valid: coverage-gap/);
  });

  it('a route that the definition removed is refused, and the task stays where it was', async () => {
    const d = structuredClone(defaultWorkflow());
    d.routes = d.routes.filter((r) => r.id !== 'V3');
    const h = await boot({ workflow: d });
    const t = await mk(h, { lane: 'fast' });
    const r = await h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'demote', rev: t.rev, actor: 'user', evidence: {} });
    expect(r).toMatchObject({ ok: false, reason: 'workflow-route-missing', state: 'ready' });
    expect((await h.c.get({ id: t.id }))!.state).toBe('ready');
    // the rest of the diagram still works
    const runId = await start(h, t.id);
    expect(runId).toBeTruthy();
  });

  it('a route narrowed to a coordinator is refused to the owner and open to a coordinator', async () => {
    const d = structuredClone(defaultWorkflow());
    // The class check of V3 (OWNER_ONLY_FOR_USER_CLASS) answers a declared caller `not-owner` before the route is read, so the narrowing is shown with the owner against a coordinator route.
    d.routes.find((r) => r.id === 'V3')!.actors = ['coordinator'];
    const h = await boot({ workflow: d });
    const t = await mk(h, { lane: 'fast' });
    const other = await h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'demote', rev: t.rev, actor: 'user', evidence: {} });
    expect(other).toMatchObject({ ok: false, reason: 'workflow-actor-not-allowed' });
    const mine = await ok(tr(h, t.id, 'demote', 'coordinator:0f8fad5b-d9cb-469f-a165-70867728950e'));
    expect(mine.state).toBe('backlog');
  });

  it('the default definition opens exactly the routes the table has: a refusal keeps its old reason', async () => {
    const h = await boot();
    const t = await mk(h, { state: 'backlog' });
    expect(await h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'demote', rev: t.rev, actor: 'user', evidence: {} })).toMatchObject({ ok: false, reason: 'not-ready' });
  });

  it('a guard on an owner route is read from the task: demote is open only to a task with ack user', async () => {
    const d = structuredClone(defaultWorkflow());
    d.routes.find((r) => r.id === 'V3')!.guards = [{ name: 'ack-is', args: { value: 'user' } }];
    const h = await boot({ workflow: d });
    const auto = await mk(h, { lane: 'fast', ack: 'auto' });
    expect(await h.c.transition({ commandId: h.cid(), taskId: auto.id, event: 'demote', rev: auto.rev, actor: 'user', evidence: {} })).toMatchObject({ ok: false, reason: 'workflow-guard-failed', state: 'ready' });
    const mine = await mk(h, { lane: 'fast', ack: 'user' });
    expect((await ok(tr(h, mine.id, 'demote', 'user'))).state).toBe('backlog');
  });

  it('a guard that reads a fact the ledger cannot see holds', async () => {
    const d = structuredClone(defaultWorkflow());
    d.routes.find((r) => r.id === 'V3')!.guards = [{ name: 'no-live-run', args: {} }];
    const h = await boot({ workflow: d });
    const t = await mk(h, { lane: 'fast' });
    expect((await ok(tr(h, t.id, 'demote', 'user'))).state).toBe('backlog');
  });

  it('open-ask guards follow the open question of the task', async () => {
    const d = structuredClone(defaultWorkflow());
    d.routes.find((r) => r.id === 'V3')!.guards = [{ name: 'has-open-ask', args: {} }];
    const h = await boot({ workflow: d });
    const t = await mk(h, { lane: 'fast' });
    expect(await h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'demote', rev: t.rev, actor: 'user', evidence: {} })).toMatchObject({ ok: false, reason: 'workflow-guard-failed' });
  });

  describe('manual routes (ledger.fire)', () => {
    function withManual() {
      const d = structuredClone(defaultWorkflow());
      d.properties = [{ name: 'severity', type: 'enum', values: ['low', 'high'] }, { name: 'points', type: 'number' }];
      d.routes.push({ id: 'triage', event: 'manual:triage', branch: 'triage', from: ['ready'], to: { stay: true }, guards: [{ name: 'property-in', args: { name: 'ack', values: ['user'] } }], actors: ['owner'], effects: [{ name: 'set-property', args: { name: 'severity' } }, { name: 'note', args: { key: 'triaged' } }], requires: ['severity'] });
      return d;
    }
    it('runs the effects, keeps the status, stores the property and logs the route', async () => {
      const h = await boot({ workflow: withManual() });
      const t = await mk(h, { lane: 'fast', ack: 'user' });
      const r = await h.c.fire({ commandId: h.cid(), taskId: t.id, route: 'triage', rev: t.rev, actor: 'user', values: { severity: 'high' } });
      expect(r).toMatchObject({ ok: true, state: 'ready' });
      const after = (await h.c.get({ id: t.id }))!;
      expect(after.props).toEqual({ severity: 'high' });
      expect(after.rev).toBe(t.rev + 1);
    });
    it('refuses a missing or mistyped value, a guard that fails, a wrong caller and a stale rev', async () => {
      const h = await boot({ workflow: withManual() });
      const t = await mk(h, { lane: 'fast', ack: 'user' });
      const fire = (o: Record<string, unknown>) => h.c.fire({ commandId: h.cid(), taskId: t.id, route: 'triage', rev: t.rev, actor: 'user', values: { severity: 'high' }, ...o } as never);
      expect(await fire({ values: {} })).toMatchObject({ ok: false, reason: 'requires:severity' });
      expect(await fire({ values: { severity: 'critical' } })).toMatchObject({ ok: false, reason: 'requires:severity' });
      expect(await fire({ actor: 'declared:alice' })).toMatchObject({ ok: false, reason: 'workflow-actor-not-allowed' });
      expect(await fire({ rev: t.rev + 5 })).toMatchObject({ ok: false, reason: 'rev-mismatch' });
      expect(await fire({ route: 'nope' })).toMatchObject({ ok: false, reason: 'workflow-route-missing' });
      const auto = await mk(h, { lane: 'fast', ack: 'auto' });
      expect(await h.c.fire({ commandId: h.cid(), taskId: auto.id, route: 'triage', rev: auto.rev, actor: 'user', values: { severity: 'low' } })).toMatchObject({ ok: false, reason: 'workflow-guard-failed' });
    });
    it('is idempotent by command id', async () => {
      const h = await boot({ workflow: withManual() });
      const t = await mk(h, { lane: 'fast', ack: 'user' });
      const req = { commandId: 'same', taskId: t.id, route: 'triage', rev: t.rev, actor: 'user', values: { severity: 'low' } };
      const a = await h.c.fire(req);
      const b = await h.c.fire(req);
      expect(b).toEqual(a);
    });
    it('a property written by a route is read by guards of later routes', async () => {
      const d = withManual();
      d.routes.find((r) => r.id === 'V3')!.guards = [{ name: 'property-equals', args: { name: 'severity', value: 'high' } }];
      const h = await boot({ workflow: d });
      const t = await mk(h, { lane: 'fast', ack: 'user' });
      expect(await h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'demote', rev: t.rev, actor: 'user', evidence: {} })).toMatchObject({ ok: false, reason: 'workflow-guard-failed' });
      const f = await h.c.fire({ commandId: h.cid(), taskId: t.id, route: 'triage', rev: t.rev, actor: 'user', values: { severity: 'high' } });
      if (!f.ok) throw new Error(f.reason);
      expect(await h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'demote', rev: f.rev, actor: 'user', evidence: {} })).toMatchObject({ ok: true });
    });
    it('the load-time check refuses undeclared properties and effects the engine does not run', async () => {
      const d = withManual();
      d.routes.find((r) => r.id === 'triage')!.requires = ['colour'];
      await expect(boot({ workflow: d })).rejects.toThrow(/unknown-property/);
      const e = withManual();
      e.routes.find((r) => r.id === 'triage')!.effects.push({ name: 'set-assignees', args: {} });
      await expect(boot({ workflow: e })).rejects.toThrow(/effect-not-enforceable/);
    });

    it('a number property takes a numeric string, a fixed value is stored, the note and the log row name the route', async () => {
      const d = withManual();
      d.routes.push({ id: 'estimate', event: 'manual:estimate', branch: 'estimate', from: ['ready'], to: { stay: true }, guards: [], actors: ['owner'], effects: [{ name: 'set-property', args: { name: 'points' } }, { name: 'set-property', args: { name: 'severity', value: 'low' } }, { name: 'note', args: { key: 'estimated' } }], requires: ['points'] });
      const h = await boot({ workflow: d });
      const t = await mk(h, { lane: 'fast' });
      const r = await h.c.fire({ commandId: h.cid(), taskId: t.id, route: 'estimate', rev: t.rev, actor: 'user', values: { points: '5' } });
      expect(r.ok).toBe(true);
      expect((await h.c.get({ id: t.id }))!.props).toEqual({ points: 5, severity: 'low' });
      expect(await h.c.fire({ commandId: h.cid(), taskId: t.id, route: 'estimate', rev: t.rev + 1, actor: 'user', values: { points: 'five' } })).toMatchObject({ ok: false, reason: 'requires:points' });
      const log = (await h.c.transitions({ taskId: t.id })) as unknown as Array<{ event: string; rule: string; from: string; to: string; evidence: { values?: unknown } }>;
      expect(log.at(-1)).toMatchObject({ event: 'manual:estimate', rule: 'estimate', from: 'ready', to: 'ready', evidence: { values: { points: 5 } } });
      const thread = (await h.c.thread({ taskId: t.id })) as unknown as Array<{ kind: string; text: string }>;
      expect(thread.some((x) => x.kind === 'note' && x.text === 'estimated')).toBe(true);
    });
    it('the load-time check refuses a shadowed built-in, a bad fixed value, a manual route that moves or starts from done', async () => {
      const a = withManual();
      a.properties.push({ name: 'ack', type: 'string' });
      await expect(boot({ workflow: a })).rejects.toThrow(/property-shadows-builtin/);
      const b = withManual();
      b.routes.find((r) => r.id === 'triage')!.effects.push({ name: 'set-property', args: { name: 'severity', value: 'critical' } });
      await expect(boot({ workflow: b })).rejects.toThrow(/set-property-bad-value/);
      const c = withManual();
      c.routes.find((r) => r.id === 'triage')!.to = { status: 'backlog' };
      await expect(boot({ workflow: c })).rejects.toThrow(/manual-to-not-stay/);
      const e = withManual();
      e.routes.find((r) => r.id === 'triage')!.from = ['done'];
      await expect(boot({ workflow: e })).rejects.toThrow(/manual-from-done/);
    });
  });
  it('a closed-value guard on an engine-sent route is not evaluated: the dispatcher is never refused by a guard', async () => {
    const d = structuredClone(defaultWorkflow());
    d.routes.find((r) => r.id === 'V4')!.guards = [{ name: 'has-open-ask', args: {} }];
    const h = await boot({ workflow: d });
    const t = await mk(h, { lane: 'fast' });
    expect(await start(h, t.id)).toBeTruthy();
  });
  it('assignee-is holds while the ledger does not know the assignees', async () => {
    const d = structuredClone(defaultWorkflow());
    d.routes.find((r) => r.id === 'V3')!.guards = [{ name: 'assignee-is', args: { actor: 'x' } }];
    const h = await boot({ workflow: d });
    const t = await mk(h, { lane: 'fast' });
    expect((await ok(tr(h, t.id, 'demote', 'user'))).state).toBe('backlog');
  });
});
