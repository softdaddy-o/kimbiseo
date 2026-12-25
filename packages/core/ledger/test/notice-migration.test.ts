import { describe, expect, it } from 'vitest';
import { nullLogger, readSchemaVersion, systemClock } from '@kimbiseo/contracts';
import { createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { T0 } from './helpers.js';

// Schema 16 (action-items-ai6.md section 1): `asks.kind` takes `notice`, `asks.noticeKey` is added, with the unique index on (taskId, noticeKey).
// The `asks` collection as schema 15 defined it is made first and holds an old question; the ledger of this build is then opened on it.

const ASKS_V15 = {
  name: 'asks',
  fields: {
    taskId: { type: 'intid' as const, nullable: true },
    kind: { type: 'string' as const, enum: ['direction', 'decision', 'user_action', 'result_review', 'spec_gap'] },
    ownerKind: { type: 'string' as const, enum: ['task', 'milestone'], nullable: true },
    ownerId: { type: 'string' as const, nullable: true },
    items: { type: 'json' as const, nullable: true },
    subject: { type: 'string' as const },
    question: { type: 'string' as const },
    options: { type: 'json' as const },
    recommend: { type: 'string' as const, nullable: true },
    reversible: { type: 'bool' as const },
    status: { type: 'string' as const, enum: ['open', 'answered', 'cancelled'] },
    createdAt: { type: 'timestamp' as const },
    answeredAt: { type: 'timestamp' as const, nullable: true },
    answer: { type: 'json' as const, nullable: true },
    answeredBy: { type: 'string' as const, nullable: true },
    fromWait: { type: 'json' as const, nullable: true },
    decision: { type: 'string' as const, nullable: true },
    conclusion: { type: 'json' as const, nullable: true },
    assignee: { type: 'string' as const, nullable: true },
    targets: { type: 'json' as const, nullable: true },
    dueAt: { type: 'timestamp' as const, nullable: true },
    onDue: { type: 'string' as const, enum: ['escalate', 'default', 'cancel'], nullable: true },
    defaultOption: { type: 'string' as const, nullable: true },
  },
  indexes: [['taskId']],
};

describe('ledger schema 16 on data written by schema 15', () => {
  it('keeps an old question, takes a notice, refuses a repeated key and a kind outside the list', async () => {
    const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
    const ns = storage.namespace('ledger');
    await ns.define([ASKS_V15] as never);
    await ns.transaction((tx) => tx.insert('asks', { id: 'old', taskId: null, kind: 'decision', subject: 's', question: 'q', options: ['a'], reversible: true, status: 'open', createdAt: T0 }));
    await createLedger({ storage: ns, clock: fixedClock(T0, 0), ids: sequentialIds('id') });
    expect(await readSchemaVersion(ns, 'ledger')).toBe(21);
    // the old row reads unchanged and has no key
    const old = await ns.transaction((tx) => tx.get('asks', 'old'));
    expect(old).toMatchObject({ kind: 'decision', status: 'open' });
    expect(old?.noticeKey ?? null).toBeNull();
    // a notice can be written, the same key on the same task cannot, a null key never collides, a value outside the list is refused
    const row = (id: string, over: Record<string, unknown>) => ({ id, taskId: '7', kind: 'notice', subject: 'notice:k', question: 'q', options: ['seen'], reversible: true, status: 'open', createdAt: T0, ...over });
    await ns.transaction((tx) => tx.insert('asks', row('n1', { noticeKey: 'k' })));
    await expect(ns.transaction((tx) => tx.insert('asks', row('n2', { noticeKey: 'k' })))).rejects.toThrow(/unique/i);
    await ns.transaction((tx) => tx.insert('asks', row('n3', { noticeKey: 'other' })));
    await ns.transaction((tx) => tx.insert('asks', row('d1', { kind: 'decision', noticeKey: null })));
    await ns.transaction((tx) => tx.insert('asks', row('d2', { kind: 'decision', noticeKey: null })));
    await expect(ns.transaction((tx) => tx.insert('asks', row('bad', { kind: 'nonsense' })))).rejects.toThrow();
  });
});
