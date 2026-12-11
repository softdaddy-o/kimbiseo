import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GoldenFixture, Storage } from '@kimbiseo/contracts';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage as createStorage, fixedClock, runGolden, sequentialIds } from '@kimbiseo/sdk/testing';
import { AccountConfig, tokensContract } from '@kimbiseo/contracts';
import { createTokens } from '@kimbiseo/tokens';

let storage: Storage;
beforeEach(async () => {
  storage = await createStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(() => storage.close());

async function boot() {
  const tokens = await createTokens({ storage: storage.namespace('tokens'), clock: fixedClock('2030-01-01T00:00:00.000Z', 0), ids: sequentialIds('tok'), accounts: [AccountConfig.parse({ id: 'main', provider: 'p', windows: { '5h': { capacityTokens: 1000 } } })] });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(tokensContract, tokens.handlers);
  return { t, c: client(tokensContract, t) };
}

describe('tokens contract', () => {
  it('matches the golden fixture', async () => {
    const { t } = await boot();
    const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/lifecycle.json', import.meta.url)), 'utf8')) as GoldenFixture;
    expect(await runGolden(t, fixture)).toEqual([]);
  });

  it('stores one usage row per run even if the record command is replayed under a new id', async () => {
    const { c } = await boot();
    await c.record({ commandId: 'a', runId: 'run-1', provider: 'p', model: 'm', usage: { input: 1, cachedInput: 0, output: 1 } });
    expect(await c.record({ commandId: 'b', runId: 'run-1', provider: 'p', model: 'm', usage: { input: 1, cachedInput: 0, output: 1 } })).toEqual({ ok: true, recorded: false });
    expect(await c.usage({ runId: 'run-1' })).toHaveLength(1);
  });

  it('records a run without usage as an empty, unpriced row', async () => {
    const { c } = await boot();
    await c.record({ commandId: 'a', runId: 'run-2', provider: 'p', model: 'm', usage: null });
    expect((await c.usage({ runId: 'run-2' }))[0]).toMatchObject({ input: 0, costBasis: 'none', costUsd: null });
  });
});

describe('tokens: usage rows and prices', () => {
  it('keeps a reported cost, prices a known model, and leaves an unknown model without a cost', async () => {
    const { c } = await boot();
    const u = { input: 1_000_000, cachedInput: 1_000_000, output: 1_000_000 };
    await c.record({ commandId: 'a', runId: 'r1', provider: 'p', model: 'claude-sonnet-x', usage: { ...u, costUsd: 9.99 } });
    await c.record({ commandId: 'b', runId: 'r2', provider: 'p', model: 'claude-sonnet-x', usage: u });
    await c.record({ commandId: 'c', runId: 'r3', provider: 'p', model: 'mystery', usage: u });
    const rows = Object.fromEntries((await c.usage({})).map((r) => [r.runId, r]));
    expect(rows.r1).toMatchObject({ costUsd: 9.99, costBasis: 'reported' });
    expect(rows.r2).toMatchObject({ costUsd: 3 + 0.3 + 15, costBasis: 'priced' });
    expect(rows.r3).toMatchObject({ costUsd: null, costBasis: 'none' });
  });
});

describe('tokens: reservations and the post-run model check', () => {
  it('does not turn a settled reservation back into a released one', async () => {
    const { c } = await boot();
    const r = await c.reserve({ commandId: 'r1', runKey: 'k1', provider: 'p', tier: 'small', estimate: 100 });
    await c.record({ commandId: 'u1', runId: 'run-1', reservationId: r.reservationId, provider: 'p', model: 'm', account: 'main', usage: null });
    await c.release({ commandId: 'x1', reservationId: r.reservationId as string });
    const rows = await storage.namespace('tokens').transaction((tx) => tx.find('reservations', {}));
    expect(rows[0]).toMatchObject({ state: 'settled' });
  });

  it('refuses a permission whose period has passed at the post-run check, the same as at reservation', async () => {
    const { c } = await boot();
    const allowModels = [{ model: 'm1', to: '2029-01-01T00:00:00Z' }, { model: 'm2' }];
    expect(await c.checkModels({ models: ['m1', 'm2', 'm1'], allowModels })).toEqual({ violations: [{ model: 'm1', reason: 'expired' }] });
    const r = await c.reserve({ commandId: 'r1', runKey: 'k1', provider: 'p', tier: 'small', estimate: 1, model: 'm1', allowModels });
    expect(r).toMatchObject({ allow: false, reasonCode: 'model-not-allowed' });
  });

  it('shows the windows of an account and never a headroom below 0', async () => {
    const { c } = await boot();
    await c.observe({ account: 'main', kind: '5h', usedPct: 100, source: 'manual' });
    await c.reserve({ commandId: 'r1', runKey: 'k1', provider: 'p', tier: 'small', estimate: 5000 });
    const [s] = await c.status({});
    expect(s?.windows[0]).toMatchObject({ kind: '5h', state: 'measured', usedPct: 100, headroomPct: 0 });
  });

  it('records a trace event for a permit, a refusal and an unmeasured permit', async () => {
    const { c } = await boot();
    await c.reserve({ commandId: 'r1', runKey: 'k1', taskId: '1', provider: 'p', tier: 'small', estimate: 10 });
    await c.observe({ account: 'main', kind: '5h', usedPct: 100, source: 'manual' });
    await c.reserve({ commandId: 'r2', runKey: 'k2', taskId: '1', provider: 'p', tier: 'small', estimate: 10 });
    await c.observe({ account: 'main', kind: '5h', usedPct: 100, source: 'manual' });
    const names = (await c.traceOutbox({ afterSeq: 0, limit: 100 })).map((e) => e.name);
    expect(names).toEqual(['tokens.reserve.unmeasured', 'tokens.window.observed', 'tokens.reserve.denied', 'tokens.window.ignored']);
  });
});

describe('tokens: replaying a reserve command', () => {
  it('gives a permit the same answer and writes nothing, and decides a refusal again when the budget has changed', async () => {
    const { c } = await boot();
    await c.observe({ account: 'main', kind: '5h', usedPct: 100, source: 'manual', at: '2029-12-31T23:59:00.000Z' });
    const req = { commandId: 'same', runKey: 'k1', provider: 'p', tier: 'small' as const, estimate: 10 };
    expect(await c.reserve(req)).toMatchObject({ allow: false, reasonCode: 'budget-exhausted' });
    await c.observe({ account: 'main', kind: '5h', usedPct: 5, source: 'manual', at: '2029-12-31T23:59:30.000Z' });
    const permit = await c.reserve(req);
    expect(permit).toMatchObject({ allow: true, reasonCode: 'ok' });
    expect(await c.reserve(req)).toEqual(permit);
    expect(await storage.namespace('tokens').transaction((tx) => tx.find('reservations', {}))).toHaveLength(1);
  });
});

describe('tokens: status', () => {
  it('counts the tokens recorded after the measurement in the headroom, as the decision does', async () => {
    const { c } = await boot();
    await c.observe({ account: 'main', kind: '5h', usedPct: 10, resetAt: '2030-01-01T04:00:00Z', source: 'm', at: '2029-12-31T23:59:30Z' });
    expect((await c.status({}))[0]?.windows[0]).toMatchObject({ state: 'measured', headroomPct: 90 });
    await c.record({ commandId: 'a', runId: 'r1', provider: 'p', model: 'm', account: 'main', usage: { input: 60, cachedInput: 0, output: 40 } });
    expect((await c.status({}))[0]?.windows[0]).toMatchObject({ headroomPct: 80 });
  });
});
