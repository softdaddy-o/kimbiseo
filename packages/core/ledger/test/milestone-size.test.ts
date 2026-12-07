import { describe, expect, it } from 'vitest';
import { boot } from './helpers.js';

const flagged = async (h: Awaited<ReturnType<typeof boot>>) =>
  (await h.c.events({ afterSeq: 0, limit: 100 })).filter((e) => e.type === 'milestone.size.flagged');

describe('milestone size check', () => {
  it('one deliverable and one boundary is stored without a flag', async () => {
    const h = await boot();
    await h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: 'active' });
    const r = await h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'p', order: 1, size: { deliverables: ['a'], boundaries: ['ledger'] } });
    expect(r).toMatchObject({ ok: true });
    expect(await flagged(h)).toEqual([]);
    expect((await h.c.milestones({ projectId: 'p' }))[0]).toMatchObject({ size: { deliverables: ['a'], boundaries: ['ledger'] } });
  });

  it('a milestone with no size lists is stored without a flag', async () => {
    const h = await boot();
    await h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: 'active' });
    expect(await h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'p', order: 1 })).toMatchObject({ ok: true });
    expect(await flagged(h)).toEqual([]);
  });

  it('two deliverables are flagged once and still stored by default', async () => {
    const h = await boot();
    await h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: 'active' });
    const cmd = h.cid();
    const req = { commandId: cmd, id: 'm1', projectId: 'p', order: 1, size: { deliverables: ['a', 'b'], boundaries: ['x'] } };
    expect(await h.c.putMilestone(req)).toMatchObject({ ok: true });
    expect(await h.c.putMilestone(req)).toMatchObject({ ok: true }); // same command id: replayed, no second event
    const ev = await flagged(h);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ taskId: 'm1', payload: { milestoneId: 'm1', deliverables: 2, boundaries: 1 } });
    expect(await h.c.milestones({ projectId: 'p' })).toHaveLength(1);
  });

  it('three boundaries are flagged', async () => {
    const h = await boot();
    await h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: 'active' });
    await h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'p', order: 1, size: { deliverables: ['a'], boundaries: ['x', 'y', 'z'] } });
    expect(await flagged(h)).toHaveLength(1);
  });

  it('strict refuses an oversized milestone and stores nothing', async () => {
    const h = await boot();
    await h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: 'active', settings: { milestoneSize: 'strict' } });
    const r = await h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'p', order: 1, size: { deliverables: ['a', 'b'], boundaries: ['x'] } });
    expect(r).toMatchObject({ ok: false, reason: 'milestone-too-large' });
    expect(await h.c.milestones({ projectId: 'p' })).toEqual([]);
    expect(await flagged(h)).toHaveLength(1); // the refusal is recorded too
    expect(await h.c.putMilestone({ commandId: h.cid(), id: 'm2', projectId: 'p', order: 2, size: { deliverables: ['a'], boundaries: ['x'] } })).toMatchObject({ ok: true });
  });
});
