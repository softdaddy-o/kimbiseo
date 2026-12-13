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

  it('a route narrowed to the owner is refused to another caller of the user class and open to the owner', async () => {
    const d = structuredClone(defaultWorkflow());
    d.routes.find((r) => r.id === 'V3')!.actors = ['owner'];
    const h = await boot({ workflow: d });
    const t = await mk(h, { lane: 'fast' });
    const other = await h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'demote', rev: t.rev, actor: 'declared:alice', evidence: {} });
    expect(other).toMatchObject({ ok: false, reason: 'workflow-actor-not-allowed' });
    const mine = await ok(tr(h, t.id, 'demote', 'user'));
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
  });
});
