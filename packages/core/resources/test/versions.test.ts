import { describe, expect, it } from 'vitest';
import { VersionError, nullLogger, readSchemaVersion, systemClock } from '@kimbiseo/contracts';
import { createDatabaseStorage } from '@kimbiseo/sdk/testing';
import { createResources } from '@kimbiseo/resources';
import { boot, cid, def, sync, ask } from './helpers.js';

describe('resources data version', () => {
  it('fresh data is stamped; missing is adopted; newer is refused', async () => {
    const storage = await createDatabaseStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
    const ns = storage.namespace('resources');
    const plugins = { get: () => undefined };
    await createResources({ storage: ns, plugins });
    expect(await readSchemaVersion(ns, 'resources')).toBe(2);
    await ns.transaction((tx) => tx.update('_schema', 'resources', { version: 0 }));
    await createResources({ storage: ns, plugins });
    expect(await readSchemaVersion(ns, 'resources')).toBe(2);
    await ns.transaction((tx) => tx.update('_schema', 'resources', { version: 3 }));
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
});
