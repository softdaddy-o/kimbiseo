// The data version 1 -> 2 step on a real database file: a store written by the layout of version 1 (old value lists, `shared` leases)
// opens with the current code, the old rows are rewritten and the new values can be written.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SCHEMA_VERSIONS, nullLogger, readSchemaVersion, resourcesContract, systemClock } from '@kimbiseo/contracts';
import { client, createInprocTransport } from '@kimbiseo/sdk/testing';
import type { Storage } from '@kimbiseo/contracts';
import { create } from '@kimbiseo/storage-pglite';
import { createResources } from '@kimbiseo/resources';

const open: Storage[] = [];
const scratch: string[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const boot = async (dir: string) => {
  const s = await create({ id: 'm', options: { dataDir: join(dir, 'db') }, clock: systemClock, logger: nullLogger });
  open.push(s);
  return s.namespace('resources');
};

describe('resources data 1 -> 2 on a version 1 pglite database', () => {
  it('rewrites `shared` to `read` and accepts the new mode and end reason values', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-mig-'));
    scratch.push(dir);
    const ns = await boot(dir);
    // The leases table of version 1: the old value lists and no grant-design columns.
    await ns.define([
      {
        name: 'leases',
        fields: {
          requestKey: { type: 'string' },
          resourceId: { type: 'string' },
          mode: { type: 'string', enum: ['exclusive', 'shared'] },
          state: { type: 'string', enum: ['requested', 'granted', 'revoked', 'expired', 'released'] },
          holder: { type: 'string' },
          holderKind: { type: 'string', enum: ['run', 'external'] },
          taskId: { type: 'string', nullable: true },
          runId: { type: 'string', nullable: true },
          host: { type: 'string', nullable: true },
          priority: { type: 'int', nullable: true },
          requestedAt: { type: 'timestamp' },
          grantedAt: { type: 'timestamp', nullable: true },
          startBy: { type: 'timestamp', nullable: true },
          expiresAt: { type: 'timestamp', nullable: true },
          heartbeatAt: { type: 'timestamp', nullable: true },
          ttlSec: { type: 'int' },
          endedAt: { type: 'timestamp', nullable: true },
          endReason: { type: 'string', nullable: true, enum: ['not-started', 'expired', 'returned', 'withdrawn'] },
          blockedReason: { type: 'string', nullable: true },
          reclaim: { type: 'string', enum: ['none', 'pending', 'confirmed'] },
          binding: { type: 'json', nullable: true },
        },
        unique: [['requestKey', 'resourceId']],
        indexes: [['resourceId'], ['state']],
      },
    ]);
    const base = { holder: 'h', holderKind: 'run', taskId: null, runId: null, host: null, priority: 0, requestedAt: '2030-01-01T00:00:00.000Z', grantedAt: null, startBy: null, expiresAt: null, heartbeatAt: null, ttlSec: 60, endedAt: null, endReason: null, blockedReason: 'capacity', reclaim: 'none', binding: null };
    await ns.transaction(async (tx) => {
      await tx.insert('leases', { id: 'l1', requestKey: 'k1', resourceId: 'r', mode: 'shared', state: 'requested', ...base });
      await tx.insert('leases', { id: 'l2', requestKey: 'k2', resourceId: 'r', mode: 'exclusive', state: 'released', ...base, endReason: 'returned', endedAt: '2030-01-01T00:01:00.000Z' });
      // Free text that version 1 stored: on waiting leases and, because version 1 did not clear it, on a released one.
      await tx.insert('leases', { id: 'l3', requestKey: 'k3', resourceId: 'r', mode: 'exclusive', state: 'requested', ...base, blockedReason: 'busy:keyboard active' });
      await tx.insert('leases', { id: 'l4', requestKey: 'k4', resourceId: 'r', mode: 'exclusive', state: 'requested', ...base, blockedReason: 'exclusive-with:editor-b' });
      await tx.insert('leases', { id: 'l5', requestKey: 'k5', resourceId: 'r', mode: 'exclusive', state: 'requested', ...base, blockedReason: 'directive-open' });
      await tx.insert('leases', { id: 'l6', requestKey: 'k6', resourceId: 'r', mode: 'exclusive', state: 'released', ...base, blockedReason: 'busy:old', endReason: 'returned' });
    });
    await ns.define([{ name: '_schema', fields: { version: { type: 'int' }, appliedAt: { type: 'timestamp' }, appVersion: { type: 'string' } } }]);
    await ns.transaction((tx) => tx.insert('_schema', { id: 'resources', version: 1, appliedAt: '2030-01-01T00:00:00.000Z', appVersion: '1.0.0' }));
    await open.pop()!.close();

    const ns2 = await boot(dir);
    const mod = await createResources({ storage: ns2, plugins: { get: () => undefined } });
    expect(await readSchemaVersion(ns2, 'resources')).toBe(SCHEMA_VERSIONS.resources);
    const rows = await ns2.transaction((tx) => tx.find('leases', { orderBy: [{ field: 'id' }] }));
    // the column that the version 3 step added is there and empty on every old row
    expect(rows.map((r) => r.evidenceSource ?? null)).toEqual([null, null, null, null, null, null]);
    expect(rows.map((r) => [r.id, r.mode, r.endReason, r.blockedReason, r.holdDetail ?? null])).toEqual([
      ['l1', 'read', null, 'capacity', null],
      ['l2', 'exclusive', 'returned', null, null],
      ['l3', 'exclusive', null, 'resource-lock', { cause: 'busy' }],
      ['l4', 'exclusive', null, 'resource-lock', { cause: 'exclusive-with', with: 'editor-b' }],
      ['l5', 'exclusive', null, 'resource-lock', { cause: 'directive-open' }],
      ['l6', 'exclusive', 'returned', null, null],
    ]);
    // the answers of the contract read every migrated row, with response validation on
    const t = createInprocTransport({ validateResponses: true });
    t.mount(resourcesContract, mod.handlers);
    const c = client(resourcesContract, t);
    expect((await c.leases({})).map((l) => l.id)).toEqual(['l1', 'l2', 'l3', 'l4', 'l5', 'l6']);
    // the check that was added while old rows existed is valid now: a value outside the list is refused
    await expect(ns2.transaction((tx) => tx.update('leases', 'l2', { mode: 'nope' }))).rejects.toThrow();
    // the new values are accepted by the database
    await ns2.transaction(async (tx) => {
      await tx.update('leases', 'l1', { mode: 'write', endReason: 'superseded' });
      await tx.update('leases', 'l2', { endReason: 'inactive' });
    });
    expect(Object.keys(mod.handlers)).toContain('amend');
  });
});
