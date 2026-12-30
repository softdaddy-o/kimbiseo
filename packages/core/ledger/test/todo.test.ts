import { describe, expect, it } from 'vitest';
import { artifact, boot, mk, ok, start, toAsking, tr } from './helpers.js';

// `ledger.todo` (action-items.md, unit AI-2): the items of an actor, derived from the open questions and the change lists ready to submit.

const spec = { goal: 'a failed sync is retried', detail: 'bounded retry', output: { artifactKind: 'result' }, successCriteria: [{ id: 'c1', text: 'retried', required: true, check: { kind: 'file', path: 'out.txt' } }] };
const checks = { shelved: true, built: true, tested: true, reviewedBy: 'reviewer' };

async function world() {
  const h = await boot();
  await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned', settings: {} }));
  await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } }));
  await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec, recommend: {} }] } as never);
  const asking = await toAsking(h, { title: 'asks a thing' });
  const shipped = await mk(h, { title: 'ships a change' });
  await h.c.registerArtifact({ commandId: h.cid(), taskId: shipped.id, kind: 'change', path: 'cl', by: 'worker', meta: { vcs: 'p4', ref: '100', state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'the change' } });
  await h.c.registerArtifact({ commandId: h.cid(), taskId: shipped.id, kind: 'change', path: 'cl', by: 'reviewer', meta: { vcs: 'p4', ref: '100', state: 'submit_ready', checks } });
  return { h, asking, shipped };
}

describe('ledger.todo', () => {
  it('carries reversible, so a surface can ask for a second confirmation of one that cannot be taken back', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'hard' });
    const runId = await start(h, t.id);
    await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'decision', subject: 's', question: 'q', options: ['a'], reversible: false } }));
    expect((await h.c.todo({}))[0]).toMatchObject({ reversible: false });
    const { h: h2 } = await world();
    expect((await h2.c.todo({})).every((i) => i.reversible)).toBe(true);
  });

  it('is empty for an empty ledger, for the owner and for a session', async () => {
    const h = await boot();
    expect(await h.c.todo({})).toEqual([]);
    expect(await h.c.todo({ actor: 'session:abc' })).toEqual([]);
    expect(await h.c.todo({ actor: 'me' })).toEqual([]);
  });

  it('gives a result to check as a review item through the real ledger; the actor of a session caller is kept as asked', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'to check', ack: 'user' } as never);
    const runId = await start(h, t.id);
    const art = await artifact(h, t.id, 'result');
    await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done' }));
    const items = await h.c.todo({});
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'review', taskId: t.id, origin: { source: 'ask', askKind: 'result_review' }, input: { type: 'choice' } });
    // A kind of question this build does not know cannot be stored (the column has an enum check), so that case is the pure test in contracts; here a session asks for its own list and gets only what is addressed to it.
    expect(await h.c.todo({ actor: 'session:abc' })).toEqual([]);
  });

  it('lists the questions and the change lists of the owner, with titles and the kind of act', async () => {
    const { h, asking, shipped } = await world();
    const items = await h.c.todo({});
    expect(items.map((i) => `${i.kind}:${i.taskId ?? '-'}`).sort()).toEqual([`decide:${asking.id}`, 'answer:-', `submit:${shipped.id}`].sort());
    expect(items.map((i) => i.kind)).toEqual(['decide', 'answer', 'submit']);
    expect(items.find((i) => i.kind === 'decide')).toMatchObject({ title: 'asks a thing', actors: ['person:owner'], input: { type: 'choice', options: [{ id: 'a' }, { id: 'b' }] }, origin: { source: 'ask', askKind: 'direction' } });
    expect(items.find((i) => i.kind === 'answer')).toMatchObject({ title: 'Sync retry', origin: { source: 'ask', ownerKind: 'milestone', ownerId: 'm1' } });
    expect(items.find((i) => i.kind === 'submit')).toMatchObject({ id: 'change:100', title: 'ships a change', targets: [{ type: 'change', ref: '100' }], origin: { source: 'change', description: 'the change' } });
  });

  it('gives the same list as the two queries it replaces (questions in the order of `asks`, change lists as `submitRequests`)', async () => {
    const { h } = await world();
    const items = await h.c.todo({});
    const askIds = (await h.c.asks({ status: 'open' })).map((a) => a.id);
    expect(items.filter((i) => i.origin.source === 'ask').map((i) => (i.origin as { askId: string }).askId).sort()).toEqual([...askIds].sort());
    expect(items.filter((i) => i.origin.source === 'change').map((i) => (i.origin as { ref: string }).ref)).toEqual((await h.c.submitRequests({})).map((r) => r.ref));
  });

  it('is empty for an actor that is not an owner, and narrows by task, by kind and by limit', async () => {
    const { h, asking } = await world();
    expect(await h.c.todo({ actor: 'session:abc' })).toEqual([]);
    expect((await h.c.todo({ taskId: asking.id })).map((i) => i.kind)).toEqual(['decide']);
    expect((await h.c.todo({ kinds: ['submit'] })).map((i) => i.kind)).toEqual(['submit']);
    expect(await h.c.todo({ limit: 1 })).toHaveLength(1);
  });

  it('drops the item of a change list once it is submitted, and keeps the others', async () => {
    const { h, asking, shipped } = await world();
    await h.c.registerArtifact({ commandId: h.cid(), taskId: shipped.id, kind: 'change', path: 'cl', by: 'poller', meta: { vcs: 'p4', ref: '100', state: 'submitted' } });
    expect((await h.c.todo({})).map((i) => i.kind)).not.toContain('submit');
    expect((await h.c.todo({ taskId: asking.id }))).toHaveLength(1);
  });
});
