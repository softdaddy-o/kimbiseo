import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { VersionError, nullLogger, readSchemaVersion, systemClock } from '@kimbiseo/contracts';
import { createTestStorage as createStorage } from '@kimbiseo/sdk/testing';
import { createTokens } from '@kimbiseo/tokens';

let storage: Storage;
beforeEach(async () => {
  storage = await createStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(() => storage.close());

describe('tokens data version', () => {
  it('fresh data is stamped; missing is adopted; newer is refused', async () => {
    const ns = storage.namespace('tokens');
    await createTokens({ storage: ns });
    expect(await readSchemaVersion(ns, 'tokens')).toBe(1);
    await ns.transaction((tx) => tx.update('_schema', 'tokens', { version: 0 }));
    await createTokens({ storage: ns });
    expect(await readSchemaVersion(ns, 'tokens')).toBe(1);
    await ns.transaction((tx) => tx.update('_schema', 'tokens', { version: 2 }));
    await expect(createTokens({ storage: ns })).rejects.toBeInstanceOf(VersionError);
  });
});
