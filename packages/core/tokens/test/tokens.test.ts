import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GoldenFixture, Storage } from '@kimbiseo/contracts';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { client, createInprocTransport, createPgliteStorage as createStorage, fixedClock, runGolden, sequentialIds } from '@kimbiseo/sdk/testing';
import { tokensContract } from '@kimbiseo/contracts';
import { createTokens } from '@kimbiseo/tokens';

let storage: Storage;
beforeEach(async () => {
  storage = await createStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(() => storage.close());

async function boot() {
  const tokens = await createTokens({ storage: storage.namespace('tokens'), clock: fixedClock('2030-01-01T00:00:00.000Z', 0), ids: sequentialIds('tok') });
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
