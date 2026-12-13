import { describe, expect, it } from 'vitest';
import { VersionError, readSchemaVersion } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { boot, mk } from './helpers.js';

describe('ledger data versions', () => {
  it('a fresh ledger is stamped with the current version', async () => {
    const h = await boot();
    expect(await readSchemaVersion(h.storage.namespace('ledger'), 'ledger')).toBe(10);
  });

  it('a ledger without a _schema row (data from before versions) is adopted and brought to the current version and keeps its rows', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    await ns.transaction(async (tx) => {
      await tx.append('thread', { taskId: '1', at: h.iso(), by: 'u', kind: 'comment', text: 'old', runId: null });
      await tx.update('_schema', 'ledger', { version: 0 });
    });
    await createLedger({ storage: ns, clock: h.clock });
    expect(await readSchemaVersion(ns, 'ledger')).toBe(10);
    const rows = await ns.transaction((tx) => tx.read('thread', 0, 10));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.v ?? null).toBeNull();
  });

  it('a ledger from a newer program refuses to start and changes nothing', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    await ns.transaction((tx) => tx.update('_schema', 'ledger', { version: 11 }));
    await expect(createLedger({ storage: ns, clock: h.clock })).rejects.toBeInstanceOf(VersionError);
    expect(await readSchemaVersion(ns, 'ledger')).toBe(11);
  });

  it('migration 8 to 9 rewrites executor session to external on tasks and project settings', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    const a = await mk(h);
    const b = await mk(h);
    await ns.transaction(async (tx) => {
      await tx.update('tasks', a.id, { executor: 'session' });
      await tx.insert('projects', { id: 'old', title: 'old', status: 'active', goal: {}, settings: { executor: 'session', requireReview: true } });
      await tx.update('_schema', 'ledger', { version: 8 });
    });
    await createLedger({ storage: ns, clock: h.clock });
    const rows = await ns.transaction(async (tx) => ({ a: await tx.get('tasks', a.id), b: await tx.get('tasks', b.id), p: await tx.get('projects', 'old') }));
    expect(rows.a?.executor).toBe('external');
    expect(rows.b?.executor ?? null).toBeNull();
    expect(rows.p?.settings).toEqual({ executor: 'external', requireReview: true });
    expect(await readSchemaVersion(ns, 'ledger')).toBe(10);
  });

  it('migration 9 to 10 gives a question written before its decision', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    const t = await mk(h);
    const row = (id: string, kind: string, subject: string) => ({ id, taskId: t.id, kind, subject, question: 'q', options: [], recommend: null, reversible: true, status: 'open', createdAt: h.iso(), answeredAt: null, answer: null, answeredBy: null, fromWait: null });
    await ns.transaction(async (tx) => {
      await tx.insert('asks', row('a1', 'result_review', 'result-review:r1'));
      await tx.insert('asks', { ...row('a2', 'decision', 'wait-expired:w1'), fromWait: { kind: 'external', on: {}, span: 60 } });
      await tx.insert('asks', row('a3', 'decision', 'vcs-conflict:k:1'));
      await tx.insert('asks', row('a4', 'direction', 'which'));
      await tx.update('_schema', 'ledger', { version: 9 });
    });
    await createLedger({ storage: ns, clock: h.clock });
    const got = await ns.transaction(async (tx) => Promise.all(['a1', 'a2', 'a3', 'a4'].map((id) => tx.get('asks', id))));
    expect(got.map((a) => a?.decision)).toEqual(['accept-result', 'escalation', 'vcs-conflict', 'run-question']);
    expect(got[0]?.conclusion).toEqual({ resultKind: 'done' });
  });

  it('appended rows carry v; a row of a newer v is kept but not returned', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    await ns.transaction((tx) => tx.append('events', { v: 99, type: 'future.kind', taskId: 'T', actor: 'x', payload: {}, at: h.iso() }));
    await ns.transaction((tx) => tx.append('events', { type: 'legacy.kind', taskId: 'T', actor: 'x', payload: {}, at: h.iso() }));
    await mk(h);
    const rows = (await h.c.events({ afterSeq: 0, limit: 10 })) as Array<{ type: string }>;
    expect(rows.map((r) => r.type)).not.toContain('future.kind');
    expect(rows.map((r) => r.type)).toContain('legacy.kind');
    const stored = await ns.transaction((tx) => tx.read('events', 0, 50));
    expect(stored.some((r) => r.type === 'future.kind')).toBe(true);
    expect(stored.filter((r) => r.type !== 'future.kind' && r.type !== 'legacy.kind').every((r) => r.v === 2)).toBe(true);
    const t0 = await mk(h);
    await h.c.addThread({ commandId: h.cid(), taskId: t0.id, by: 'user', kind: 'comment', text: 'hi' });
    const thread = await ns.transaction((tx) => tx.read('thread', 0, 10));
    expect(thread.length).toBeGreaterThan(0);
    expect(thread.every((r) => r.v === 2)).toBe(true);
    const moves = await ns.transaction((tx) => tx.find('transitions', {}));
    expect(moves.length).toBeGreaterThan(0);
    expect(moves.every((r) => r.v === 2)).toBe(true);
  });
});

describe('ledger events with rows of a newer version', () => {
  it('a subscriber moves past a whole batch of skipped rows', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    await ns.transaction(async (tx) => {
      for (let i = 0; i < 5; i++) await tx.append('events', { v: 99, type: 'future.kind', taskId: 'T', actor: 'x', payload: {}, at: h.iso() });
      await tx.append('events', { v: 2, type: 'known.kind', taskId: 'T', actor: 'x', payload: {}, at: h.iso() });
    });
    const rows = (await h.c.events({ afterSeq: 0, limit: 3 })) as Array<{ seq: number; type: string }>;
    expect(rows.map((r) => r.type)).toEqual(['known.kind']);
    expect(rows[0]!.seq).toBe(6);
    expect(await h.c.events({ afterSeq: 6, limit: 3 })).toEqual([]);
  });
});

describe('ledger health: pending enum checks', () => {
  it('reports ok when every enum check is validated', async () => {
    const h = await boot();
    expect(await h.c.healthSignals({})).toEqual([
      { name: 'ledger.enum_check_pending', level: 'ok', value: 0, reason: 'every enum check is validated' },
      { name: 'ledger.spec_gap_stale', level: 'ok', value: 0, reason: 'no specification question is stale' },
    ]);
  });
});
