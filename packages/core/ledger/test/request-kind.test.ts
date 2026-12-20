import { describe, expect, it } from 'vitest';
import { nullLogger, readSchemaVersion, systemClock } from '@kimbiseo/contracts';
import { createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { T0, boot, mk, ok } from './helpers.js';

// Schema 17 (write-requests.md 2): `artifacts.kind` takes `request`. The `artifacts` collection as schema 16 defined it is made first and holds an old artifact.

const ARTIFACTS_V16 = {
  name: 'artifacts',
  fields: {
    taskId: { type: 'intid' as const, nullable: true },
    projectId: { type: 'string' as const, nullable: true },
    runId: { type: 'string' as const, nullable: true },
    kind: { type: 'string' as const, enum: ['result', 'report', 'evidence', 'change', 'review'] },
    path: { type: 'string' as const },
    hash: { type: 'string' as const },
    meta: { type: 'json' as const },
    registeredAt: { type: 'timestamp' as const },
  },
  indexes: [['taskId']],
};

describe('ledger schema 17 on data written by schema 16', () => {
  it('keeps an old artifact, takes the kind request and still refuses a kind outside the list', async () => {
    const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
    const ns = storage.namespace('ledger');
    await ns.define([ARTIFACTS_V16] as never);
    await ns.transaction((tx) => tx.insert('artifacts', { id: 'old', taskId: null, projectId: 'p', runId: null, kind: 'report', path: 'r', hash: '', meta: {}, registeredAt: T0 }));
    await createLedger({ storage: ns, clock: fixedClock(T0, 0), ids: sequentialIds('id') });
    expect(await readSchemaVersion(ns, 'ledger')).toBe(18);
    expect(await ns.transaction((tx) => tx.get('artifacts', 'old'))).toMatchObject({ kind: 'report' });
    const row = (id: string, kind: string) => ({ id, taskId: null, projectId: 'p', runId: null, kind, path: 'r', hash: '', meta: {}, registeredAt: T0 });
    await ns.transaction((tx) => tx.insert('artifacts', row('req', 'request')));
    await expect(ns.transaction((tx) => tx.insert('artifacts', row('bad', 'nonsense')))).rejects.toThrow();
  });

  it('registerArtifact does not file a request: the kind has its own command (decision-requests.md, registerArtifact guard)', async () => {
    const h = await boot();
    const t = await mk(h);
    const meta = { op: 'milestone.add', args: {}, state: 'open', dryRun: { ok: true, reason: null, diff: {} }, resolution: null };
    expect(await h.c.registerArtifact({ commandId: h.cid(), taskId: t.id, kind: 'request', path: 'request:1', hash: '', meta } as never)).toMatchObject({ ok: false, reason: 'kind-has-its-own-command' });
    expect(await h.c.artifactsList({ taskId: t.id, kind: 'request' })).toEqual([]);
  });
});
