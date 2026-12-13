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
});
