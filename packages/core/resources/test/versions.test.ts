import { describe, expect, it } from 'vitest';
import { VersionError, nullLogger, readSchemaVersion, systemClock } from '@kimbiseo/contracts';
import { createDatabaseStorage } from '@kimbiseo/sdk/testing';
import { createResources, writeGrantReviewNote } from '@kimbiseo/resources';
import { PGlite } from '@electric-sql/pglite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boot, cid, def, sync, ask } from './helpers.js';

describe('resources data version', () => {
  it('fresh data is stamped; missing is adopted; newer is refused', async () => {
    const storage = await createDatabaseStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
    const ns = storage.namespace('resources');
    const plugins = { get: () => undefined };
    await createResources({ storage: ns, plugins });
    expect(await readSchemaVersion(ns, 'resources')).toBe(3);
    await ns.transaction((tx) => tx.update('_schema', 'resources', { version: 0 }));
    await createResources({ storage: ns, plugins });
    expect(await readSchemaVersion(ns, 'resources')).toBe(3);
    await ns.transaction((tx) => tx.update('_schema', 'resources', { version: 4 }));
    await expect(createResources({ storage: ns, plugins })).rejects.toBeInstanceOf(VersionError);
    await storage.close();
  });

  it('trace rows carry the event version', async () => {
    const b = await boot({ db: true });
    await sync(b, def('editor'));
    await ask(b, 'a', 'editor');
    const rows = await b.c.traceOutbox({ afterSeq: 0, limit: 10 });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.v === 1 && r.component === 'resources')).toBe(true);
    expect(await b.c.traceAck({ commandId: cid(), uptoSeq: rows[rows.length - 1]!.outboxSeq })).toEqual({ removed: rows.length });
    await b.storage.close();
  });

  it('data of version 2 migrates to version 3 and is stamped', async () => {
    const storage = await createDatabaseStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
    const ns = storage.namespace('resources');
    const plugins = { get: () => undefined };
    await createResources({ storage: ns, plugins });
    await ns.transaction((tx) => tx.update('_schema', 'resources', { version: 2 }));
    await createResources({ storage: ns, plugins });
    expect(await readSchemaVersion(ns, 'resources')).toBe(3);
    await storage.close();
  });
  it('a real version 2 table (no evidenceSource column) migrates; its lease reads back with unknown evidence and a note with usedMs null', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kb-rg1g-'));
    const dataDir = join(root, 'db');
    try {
      const first = await boot({ db: true, dataDir, ns: 'resources' });
      await sync(first, def('m1'));
      const lease = await ask(first, 'a', 'm1');
      first.clock.advance(60_000);
      await first.c.heartbeat({ leaseId: lease.id, caller: { sessionId: lease.holder } });
      await first.storage.close();
      // Make it look like data written by version 2: no column, stamped 2.
      const raw = await PGlite.create(dataDir);
      await raw.exec('ALTER TABLE "resources__leases" DROP COLUMN "evidenceSource"');
      await raw.exec(`UPDATE "resources___schema" SET "version" = 2 WHERE "id" = 'resources'`);
      expect((await raw.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'resources__leases' AND column_name = 'evidenceSource'`)).rows).toHaveLength(0);
      await raw.close();
      const second = await boot({ db: true, dataDir, ns: 'resources' });
      try {
        expect(await readSchemaVersion(second.storage.namespace('resources'), 'resources')).toBe(3);
        const old = await second.c.lease({ leaseId: lease.id });
        expect(old.evidenceSource ?? null).toBeNull();
        expect(await writeGrantReviewNote({ lease: (id) => second.c.lease({ leaseId: id }) }, { leaseId: lease.id, state: 'retrospective' })).toMatchObject({ used: false, usedMs: null, quality: { usedMs: 'unknown' } });
      } finally {
        await second.storage.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
