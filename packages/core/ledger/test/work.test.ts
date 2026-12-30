import { describe, expect, it } from 'vitest';
import { artifact, boot, mk, ok, start, tr } from './helpers.js';

// AI-6c (action-items-ai6.md, rows W1 and W2): a task that waits for work by someone who is not KimBiseo is an item of `work`, derived and never stored.

describe('the work source', () => {
  it('keeps waiting-only and blocked evidence in waiting without opening result review', async () => {
    for (const workEvidence of ['waiting_only', 'blocked'] as const) {
      const h = await boot();
      const t = await mk(h, { title: workEvidence });
      const runId = await start(h, t.id);
      const art = await artifact(h, t.id, 'result');
      await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done', workEvidence, summary: 'still waiting' }));
      expect((await h.c.get({ id: t.id }))!.state).toBe('waiting');
    }
  });

  it('W1: the default assignee gives no item', async () => {
    const h = await boot();
    await mk(h, { title: 'plain' });
    expect(await h.c.todo({ kinds: ['work'] })).toEqual([]);
    expect(await h.c.todo({ actor: 'all', kinds: ['work'] })).toEqual([]);
  });

  it('W1: a ready task of a named person is an item of that person and of all, not of the owner', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'for alice' });
    await ok(h.c.setAssignees({ commandId: h.cid(), taskId: t.id, actor: 'user', assignees: ['person:alice'], reason: '' }));
    const mine = await h.c.todo({ actor: 'person:alice' });
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ id: `work:${t.id}`, kind: 'work', taskId: t.id, title: 'for alice', actors: ['person:alice'], input: { type: 'none' }, origin: { source: 'task', taskId: t.id, state: 'ready' }, dueAt: null, reversible: true });
    expect((await h.c.todo({ actor: 'all' })).map((i) => i.id)).toEqual([`work:${t.id}`]);
    expect(await h.c.todo({ actor: 'person:bob' })).toEqual([]);
  });

  it('W1: a project that names its assignees gives items to its tasks; a task that names its own wins', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings: { assignees: ['person:carol'] } }));
    const a = await mk(h, { title: 'in alpha', project: 'alpha' });
    const b = await mk(h, { title: 'own set', project: 'alpha' });
    await ok(h.c.setAssignees({ commandId: h.cid(), taskId: b.id, actor: 'user', assignees: ['kimbiseo:auto'], reason: '' }));
    expect((await h.c.todo({ actor: 'person:carol' })).map((i) => i.taskId)).toEqual([a.id]);
  });

  it('W2: the item is gone when the task leaves ready and running; a running task shows state running', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings: {} }));
    const t = await mk(h, { title: 'for carol', project: 'alpha' });
    const runId = await start(h, t.id);
    // The project now names a person (a run that started before keeps going): the running task is work of that person.
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings: { assignees: ['person:carol'] } }));
    expect((await h.c.todo({ actor: 'person:carol' }))[0]).toMatchObject({ id: `work:${t.id}`, origin: { state: 'running' } });
    const art = await artifact(h, t.id, 'result');
    await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done' }));
    expect(await h.c.todo({ actor: 'person:carol' })).toEqual([]);
    const backlog = await mk(h, { title: 'not yet', state: 'backlog', project: 'alpha' });
    expect(backlog.id).toBeTruthy();
    expect(await h.c.todo({ actor: 'person:carol' })).toEqual([]);
  });
});
