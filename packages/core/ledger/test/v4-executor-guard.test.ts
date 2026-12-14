import { describe, expect, it } from 'vitest';

import { boot, get, mk, tr } from './helpers.js';

// occupancy-v2.md 3.0 (N4): V4 of a dispatcher start re-reads the task and its project and refuses an executor that is not `kim`.
// V25 and V28 keep `rev`, so a rev check alone does not see an executor change made after the candidate was read.

describe('V4 executor guard (occupancy v2, stage 3a)', () => {
  it('refuses a dispatcher start when the task executor became external after the candidate was read (rev unchanged)', async () => {
    const h = await boot();
    const t = await mk(h);
    await h.c.setExecutor({ commandId: h.cid(), taskId: t.id, actor: 'user', executor: 'external', reason: 'mine' });
    const now = await get(h, t.id);
    expect(now.rev).toBe(t.rev);
    expect(await tr(h, t.id, 'run-start', 'dispatcher', { runId: 'r1', pid: 1 }, t.rev)).toMatchObject({ ok: false, reason: 'executor-external' });
    expect((await get(h, t.id)).state).toBe('ready');
  });

  it('refuses when the project executor became external (V28 set-project or a project setting), the task has none of its own', async () => {
    const h = await boot();
    const put = await h.c.putProject({ commandId: h.cid(), id: 'p1', title: 'p', status: 'active', goal: {}, settings: {} } as never);
    expect(put).toMatchObject({ ok: true });
    const t = await mk(h, { project: 'p1' });
    await h.c.putProject({ commandId: h.cid(), id: 'p1', title: 'p', status: 'active', goal: {}, settings: { executor: 'external' } } as never);
    expect(await tr(h, t.id, 'run-start', 'dispatcher', { runId: 'r1', pid: 1 }, t.rev)).toMatchObject({ ok: false, reason: 'executor-external' });
  });

  it('an external claim (evidence names claimedBy) is not checked: it is the way an external task starts', async () => {
    const h = await boot();
    const t = await mk(h);
    await h.c.setExecutor({ commandId: h.cid(), taskId: t.id, actor: 'user', executor: 'external', reason: 'mine' });
    expect(await tr(h, t.id, 'run-start', 'dispatcher', { runId: 'r1', claimedBy: 'session:abc' }, t.rev)).toMatchObject({ ok: true, state: 'running' });
  });

  it('a kim task starts as before', async () => {
    const h = await boot();
    const t = await mk(h);
    expect(await tr(h, t.id, 'run-start', 'dispatcher', { runId: 'r1', pid: 1 }, t.rev)).toMatchObject({ ok: true, state: 'running' });
  });

  it('with executorGuard off the old behaviour is back', async () => {
    const h = await boot({ executorGuard: false });
    const t = await mk(h);
    await h.c.setExecutor({ commandId: h.cid(), taskId: t.id, actor: 'user', executor: 'external', reason: 'mine' });
    expect(await tr(h, t.id, 'run-start', 'dispatcher', { runId: 'r1', pid: 1 }, t.rev)).toMatchObject({ ok: true });
  });
});
