import { describe, expect, it } from 'vitest';
import { consultJudgment } from '@kimbiseo/contracts';
import type { JudgmentInput } from '@kimbiseo/contracts';
import { createTestRegistry } from '@kimbiseo/sdk/testing';
import { boot, ok } from './helpers.js';

// The judgment slot with the real ledger: what an engine asks for goes through applyJudgment, so the allowed set of the site and the
// conditions of the table still decide; a failing or stuck engine changes nothing.

async function engineWith(script: unknown[]) {
  const registry = await createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/judgment-fake', options: { script } }] });
  return registry.judgment.get('fake')!;
}

const inputFor = (postId: string): JudgmentInput => ({
  site: 'inbox',
  persona: { name: 'KimBiseo', tone: 'short', identity: 'x', rules: 'y', appended: [], sitePrompt: 'z', allowedOps: [] },
  bundle: { entries: [{ id: postId, by: 'user', text: 'please do x', at: '2030-01-01T00:00:00.000Z', taskId: null }], context: {} },
  resultSchema: {},
});

describe('the judgment slot with the ledger', () => {
  it('an action outside the allowed set of the site is refused and writes nothing; the allowed one next to it is applied', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active' }));
    const post = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'please do x' }));
    const engine = await engineWith([{ result: { actions: [{ op: 'close', taskId: 'nope', rev: 1, evidence: 'x' }, { op: 'create', via: post.id, title: 'do x', project: 'alpha', body: { purpose: 'p', successDefinition: 's', detail: 'd' } }] } }]);
    const out = await consultJudgment(engine, inputFor(post.id), { timeoutMs: 1000 });
    expect(out.ok).toBe(true);
    if (!out.ok || out.prepared.kind !== 'result') throw new Error('expected a result');
    const { results } = await h.c.applyJudgment({ commandId: h.cid(), site: 'inbox', actions: out.prepared.result.actions });
    expect(results[0]).toMatchObject({ op: 'close', ok: false, reason: 'op-not-allowed' });
    expect(results[1]).toMatchObject({ op: 'create', ok: true });
    expect((await h.c.inbox({ status: 'created' })).map((p) => p.id)).toEqual([post.id]);
  });

  it('only a refused action: nothing changes, the post stays new', async () => {
    const h = await boot();
    const post = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'please do x' }));
    const engine = await engineWith([{ result: { actions: [{ op: 'hold', taskId: 'nope', rev: 1, reason: 'x' }] } }]);
    const out = await consultJudgment(engine, inputFor(post.id), { timeoutMs: 1000 });
    if (!out.ok || out.prepared.kind !== 'result') throw new Error('expected a result');
    const { results } = await h.c.applyJudgment({ commandId: h.cid(), site: 'inbox', actions: out.prepared.result.actions });
    expect(results.map((r) => ({ ok: r.ok, reason: r.reason }))).toEqual([{ ok: false, reason: 'op-not-allowed' }]);
    expect((await h.c.inbox({ status: 'new' })).map((p) => p.id)).toEqual([post.id]);
    expect(await h.c.inbox({ status: 'created' })).toEqual([]);
  });

  it.each([
    ['fails', { fail: 'model unreachable' }, 'engine-failed'],
    ['does not answer', { hang: true }, 'timeout'],
  ])('an engine that %s gives a failure and the ledger is not touched', async (_name, step, reason) => {
    const h = await boot();
    const post = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'please do x' }));
    const before = JSON.stringify(await h.c.inbox({}));
    const out = await consultJudgment(await engineWith([step]), inputFor(post.id), { timeoutMs: 50 });
    expect(out).toMatchObject({ ok: false, reason });
    expect(JSON.stringify(await h.c.inbox({}))).toBe(before);
    expect((await h.c.inbox({ status: 'new' })).map((p) => p.id)).toEqual([post.id]);
  });
});
