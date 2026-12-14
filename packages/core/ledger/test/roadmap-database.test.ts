import { afterEach, describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, schemaCollection, systemClock } from '@kimbiseo/contracts';
import type { Storage } from '@kimbiseo/contracts';
import { client, createDatabaseStorage, createInprocTransport, fixedClock } from '@kimbiseo/sdk/testing';
import { createLedger, ledgerSchema } from '@kimbiseo/ledger';

// Integration level: a real database made by the program before reports of projects, which must open, keep its rows and take a project report.
const open: Storage[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});
const AT = '2030-01-01T00:00:00.000Z';

describe('a database from before the roadmap import', () => {
  it('migrates to the current version, keeps an old artifact and accepts a report of a project and the status done', async () => {
    const storage = await createDatabaseStorage({ options: {}, clock: systemClock, logger: nullLogger });
    open.push(storage);
    const space = storage.namespace('ledger');
    const before = ledgerSchema.map((c) => {
      if (c.name === 'projects') return { ...c, fields: { ...c.fields, status: { type: 'string' as const, enum: ['planned', 'active', 'parked', 'retired'] } } };
      if (c.name === 'artifacts') {
        const { projectId: _p, ...fields } = c.fields;
        return { ...c, fields: { ...fields, taskId: { type: 'intid' as const } }, indexes: [['taskId'], ['kind']] };
      }
      if (c.name === 'milestones') {
        const { importedBy: _i, ...fields } = c.fields;
        return { ...c, fields };
      }
      return c;
    });
    await space.define([...before, schemaCollection]);
    await space.transaction(async (tx) => {
      await tx.insert('_schema', { id: 'ledger', version: 5, appliedAt: AT, appVersion: '0.0.0' });
      await tx.insert('projects', { id: 'p', title: 'P', status: 'retired', goal: {}, settings: {} });
    });
    const ledger = await createLedger({ storage: space, clock: fixedClock(AT, 0) });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const c = client(ledgerContract, t);
    const made = await c.create({ commandId: 'c1', title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: 'p', blockedBy: [], origin: 'local' } as never);
    if (!made.ok) throw new Error(made.reason);
    expect(await c.registerArtifact({ commandId: 'a1', taskId: made.id, kind: 'result', path: 'out.md' })).toMatchObject({ ok: true });
    expect(await c.registerArtifact({ commandId: 'a2', projectId: 'p', kind: 'report', path: '/r.md', meta: { legacyId: '1' } })).toMatchObject({ ok: true });
    expect(await c.artifactsList({ projectId: 'p' })).toMatchObject([{ taskId: null, projectId: 'p', path: '/r.md' }]);
    expect(await c.artifactsList({ taskId: made.id })).toMatchObject([{ taskId: made.id, projectId: null }]);
    expect(await c.putMilestone({ commandId: 'm1', id: 'm', projectId: 'p', order: 1, origin: 'import:roadmap' })).toMatchObject({ ok: true });
    expect(await c.milestones({ projectId: 'p' })).toMatchObject([{ id: 'm', importedBy: 'import:roadmap' }]);
    expect(await c.putProject({ commandId: 'p1', id: 'p', title: 'P', status: 'done' })).toMatchObject({ ok: true });
    expect(await space.storedType?.('artifacts', 'taskId')).toBe('bigint');
  });
});
