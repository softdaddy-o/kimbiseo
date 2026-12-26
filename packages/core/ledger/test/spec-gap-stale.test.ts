import { describe, expect, it } from 'vitest';
import { boot, ok } from './helpers.js';
import type { H } from './helpers.js';

// SP1d (SV20): a specification question that nobody answered for the project's days is reported once and stays open. A task has no run-start gate (SP1e).

const DAY = 24 * 60 * 60 * 1000;
const spec = { goal: 'a failed sync is retried', detail: 'bounded retry', output: { artifactKind: 'result' }, successCriteria: [{ id: 'c1', text: 'retried', required: true, check: { kind: 'file', path: 'out/r.md', exists: true } }], scope: { allow: ['src'], forbid: ['secrets/**'] } };

// The project is not active, so every plan of these cases is asked for (SV3 `project-not-active`); what code takes without asking is in plan-taken.test.ts.
async function world(settings: Record<string, unknown> = {}) {
  const h = await boot();
  await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned', settings }));
  await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } }));
  await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec, recommend: {} }] } as never);
  return h;
}
const staleEvents = async (h: H) => (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'spec_gap.stale');
const signal = async (h: H) => (await h.c.healthSignals({})).find((s) => s.name === 'ledger.spec_gap_stale')!;
const open = async (h: H) => (await h.c.asks({})).filter((a) => a.kind === 'spec_gap' && a.status === 'open');

describe('a stale specification question (SV20)', () => {
  it('is reported once after the default 3 days: one event, a warning signal, the question stays open and the milestone does not move', async () => {
    const h = await world();
    expect(await open(h)).toHaveLength(1);
    h.clock.advance(3 * DAY - 1000);
    expect(await h.c.markStaleSpecGaps({})).toEqual({ marked: 0, open: 0 });
    expect(await signal(h)).toMatchObject({ level: 'ok', value: 0 });
    h.clock.advance(2000);
    expect(await signal(h)).toMatchObject({ level: 'warn', value: 1 });
    expect(await h.c.markStaleSpecGaps({})).toEqual({ marked: 1, open: 1 });
    expect(await h.c.markStaleSpecGaps({})).toEqual({ marked: 0, open: 1 });
    h.clock.advance(5 * DAY);
    await h.c.markStaleSpecGaps({});
    const ev = await staleEvents(h);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ taskId: 'milestone:m1', payload: { ownerKind: 'milestone', ownerId: 'm1', specRev: 1 } });
    expect(await open(h)).toHaveLength(1);
    expect((await h.c.milestones({ projectId: 'alpha' }))[0]).toMatchObject({ specState: 'draft', specRev: 1 });
  });

  it('follows the project setting specGapStaleDays, and an answered question is never reported', async () => {
    const h = await world({ specGapStaleDays: 1 });
    h.clock.advance(DAY + 1000);
    expect(await h.c.markStaleSpecGaps({})).toEqual({ marked: 1, open: 1 });
    const ask = (await open(h))[0]!;
    await ok(h.c.answerSpecGap({ commandId: h.cid(), askId: ask.id, answer: { choice: 'accept-recommended' }, actor: 'user' } as never));
    h.clock.advance(10 * DAY);
    expect(await h.c.markStaleSpecGaps({})).toEqual({ marked: 0, open: 0 });
    expect(await signal(h)).toMatchObject({ level: 'ok', value: 0 });
  });

  it('a task that is ready runs with no specification gate call: a ready task of no milestone has no spec_gap question however long it waits', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned' }));
    const t = await ok(h.c.create({ commandId: h.cid(), title: 'read it', actor: 'user', project: 'alpha', state: 'ready' } as never));
    h.clock.advance(30 * DAY);
    expect(await h.c.markStaleSpecGaps({})).toEqual({ marked: 0, open: 0 });
    expect((await h.c.asks({})).filter((a) => a.kind === 'spec_gap')).toEqual([]);
    expect(await h.c.get({ id: t.id as string })).toMatchObject({ state: 'ready' });
  });
});
