import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { VersionError, nullLogger, readSchemaVersion, schemaCollection, systemClock } from '@kimbiseo/contracts';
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
    expect(await readSchemaVersion(ns, 'tokens')).toBe(3);
    await ns.transaction((tx) => tx.update('_schema', 'tokens', { version: 0 }));
    await createTokens({ storage: ns });
    expect(await readSchemaVersion(ns, 'tokens')).toBe(3);
    await ns.transaction((tx) => tx.update('_schema', 'tokens', { version: 4 }));
    await expect(createTokens({ storage: ns })).rejects.toBeInstanceOf(VersionError);
  });

  it('brings version 1 data to the current version (the steps of version 2 shown): the stub reservations that have no end time are released, settled ones stay', async () => {
    const ns = storage.namespace('tokens');
    // The layout of version 1: reservations without provider, tier and expiresAt, and no accounts or windows.
    await ns.define([
      schemaCollection,
      {
        name: 'reservations',
        fields: { runKey: { type: 'string' }, taskId: { type: 'intid', nullable: true }, account: { type: 'string' }, estimate: { type: 'int' }, state: { type: 'string', enum: ['held', 'settled', 'released'] }, at: { type: 'timestamp' } },
        unique: [['runKey']],
      },
    ]);
    const at = '2030-01-01T00:00:00.000Z';
    await ns.transaction(async (tx) => {
      await tx.insert('_schema', { id: 'tokens', version: 1, appliedAt: at, appVersion: '1.0.0' });
      await tx.insert('reservations', { id: 'a', runKey: 'k1', taskId: null, account: 'default', estimate: 10, state: 'held', at });
      await tx.insert('reservations', { id: 'b', runKey: 'k2', taskId: null, account: 'default', estimate: 10, state: 'settled', at });
    });
    await createTokens({ storage: ns });
    expect(await readSchemaVersion(ns, 'tokens')).toBe(3);
    const rows = Object.fromEntries((await ns.transaction((tx) => tx.find('reservations', {}))).map((r) => [r.id as string, r]));
    expect(rows.a).toMatchObject({ state: 'released', expiresAt: null });
    expect(rows.b).toMatchObject({ state: 'settled' });
  });
});
