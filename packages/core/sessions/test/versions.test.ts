import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { VersionError, nullLogger, readSchemaVersion, systemClock } from '@kimbiseo/contracts';
import { createTestStorage as createStorage } from '@kimbiseo/sdk/testing';
import { createSessions } from '@kimbiseo/sessions';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';

let storage: Storage;
let dir: string;
beforeEach(async () => {
  storage = await createStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  dir = mkdtempSync(join(tmpdir(), 'kb-sessv-'));
});
afterEach(async () => {
  await storage.close();
  await removeDirPatiently(dir);
});

describe('sessions data version', () => {
  it('fresh data is stamped; missing is adopted; newer is refused', async () => {
    const ns = storage.namespace('sessions');
    const make = () => createSessions({ storage: ns, providers: { get: () => undefined, list: () => [] }, runRoot: join(dir, 'runs') });
    await make();
    expect(await readSchemaVersion(ns, 'sessions')).toBe(1);
    await ns.transaction((tx) => tx.update('_schema', 'sessions', { version: 0 }));
    await make();
    expect(await readSchemaVersion(ns, 'sessions')).toBe(1);
    await ns.transaction((tx) => tx.update('_schema', 'sessions', { version: 2 }));
    await expect(make()).rejects.toBeInstanceOf(VersionError);
  });
});
