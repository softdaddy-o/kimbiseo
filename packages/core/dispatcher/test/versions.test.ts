import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { VersionError, nullLogger, readSchemaVersion, systemClock } from '@kimbiseo/contracts';
import { createTestStorage } from '@kimbiseo/sdk/testing';
import { createDispatcher } from '@kimbiseo/dispatcher';

let storage: Storage;
beforeEach(async () => {
  storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(() => storage.close());

describe('dispatcher data version', () => {
  it('fresh data is stamped; missing is adopted; newer is refused', async () => {
    const make = () =>
      createDispatcher({ storage, ledger: {} as never, sessions: {} as never, tokens: {} as never, providers: () => [], profiles: {}, workDir: 'work' });
    await make();
    expect(await readSchemaVersion(storage, 'dispatcher')).toBe(2);
    await storage.transaction((tx) => tx.update('_schema', 'dispatcher', { version: 0 }));
    await make();
    expect(await readSchemaVersion(storage, 'dispatcher')).toBe(2);
    await storage.transaction((tx) => tx.update('_schema', 'dispatcher', { version: 3 }));
    await expect(make()).rejects.toBeInstanceOf(VersionError);
  });
});
