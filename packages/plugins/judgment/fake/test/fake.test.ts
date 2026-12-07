import { describe, expect, it } from 'vitest';
import { consultJudgment } from '@kimbiseo/contracts';
import type { JudgmentInput } from '@kimbiseo/contracts';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';

const input: JudgmentInput = {
  site: 'inbox',
  persona: { name: 'KimBiseo', tone: 'short', identity: 'x', rules: 'y', appended: [], sitePrompt: 'z', allowedOps: [] },
  bundle: { entries: [{ id: 'p1', by: 'user', text: 'do x', at: '2030-01-01T00:00:00.000Z', taskId: null }], context: {} },
  resultSchema: {},
};

async function loaded(options: Record<string, unknown> = {}) {
  return createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/judgment-fake', options }] });
}

describe('judgment-fake through the registry', () => {
  it('loads as a judgment engine with the capabilities of its manifest', async () => {
    const registry = await loaded();
    expect(registry.failures).toEqual([]);
    expect(registry.list()).toEqual([expect.objectContaining({ id: 'fake', slot: 'judgment', status: 'loaded' })]);
    expect(registry.judgment.list()).toEqual([{ id: 'fake', llm: false }]);
  });

  it('passes the whole judgment contract suite, with nothing skipped', async () => {
    const results = await runConformance(await loaded(), 'fake');
    expect(results.length).toBeGreaterThanOrEqual(4);
    expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
    expect(new Set(results.map((r) => r.name)).size).toBe(results.length);
  });

  it('also passes with a script that fails or answers with actions', async () => {
    const failing = await loaded({ script: [{ fail: 'model unreachable' }] });
    expect((await runConformance(failing, 'fake')).filter((r) => r.status !== 'pass')).toEqual([]);
    const acting = await loaded({ script: [{ result: { actions: [{ op: 'drop', inboxId: 'p1', reason: 'noise' }] } }] });
    expect((await runConformance(acting, 'fake')).filter((r) => r.status !== 'pass')).toEqual([]);
  });
});

describe('the script', () => {
  it('answers one step per call and repeats the last one', async () => {
    const engine = (await loaded({ script: [{ result: { summary: 'one', actions: [] } }, { result: { summary: 'two', actions: [] } }] })).judgment.get('fake')!;
    const sums: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await engine.prepare(input);
      sums.push(r.kind === 'result' ? r.result.summary : 'run');
    }
    expect(sums).toEqual(['one', 'two', 'two']);
  });
});

describe('consultJudgment', () => {
  it('returns the prepared result of a good engine', async () => {
    const engine = (await loaded({ script: [{ result: { actions: [{ op: 'drop', inboxId: 'p1', reason: 'noise' }] } }] })).judgment.get('fake')!;
    const out = await consultJudgment(engine, input, { timeoutMs: 1000 });
    expect(out).toEqual({ ok: true, prepared: { kind: 'result', result: { summary: 'scripted', actions: [{ op: 'drop', inboxId: 'p1', reason: 'noise' }] } } });
  });

  it('turns a failing engine into a failure, and never throws', async () => {
    const engine = (await loaded({ script: [{ fail: 'model unreachable' }] })).judgment.get('fake')!;
    expect(await consultJudgment(engine, input, { timeoutMs: 1000 })).toEqual({ ok: false, reason: 'engine-failed', detail: 'model unreachable' });
  });

  it('turns an engine that does not answer into a timeout', async () => {
    const engine = (await loaded({ script: [{ hang: true }] })).judgment.get('fake')!;
    const out = await consultJudgment(engine, input, { timeoutMs: 50 });
    expect(out).toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('refuses an answer in the wrong shape and a run from an engine without llm', async () => {
    const bad = { capabilities: { llm: false }, prepare: async () => ({ kind: 'result', result: { summary: 1 } }) } as never;
    expect(await consultJudgment(bad, input, { timeoutMs: 1000 })).toMatchObject({ ok: false, reason: 'invalid-output' });
    const run = { capabilities: { llm: false }, prepare: async () => ({ kind: 'run', runSpec: { prompt: 'p' } }) } as never;
    expect(await consultJudgment(run, input, { timeoutMs: 1000 })).toMatchObject({ ok: false, reason: 'invalid-output' });
    const llm = { capabilities: { llm: true }, prepare: async () => ({ kind: 'run', runSpec: { prompt: 'p' } }) } as never;
    expect(await consultJudgment(llm, input, { timeoutMs: 1000 })).toMatchObject({ ok: true });
  });
});
