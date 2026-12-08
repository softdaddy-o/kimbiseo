import { describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, schemaCollection, systemClock } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock } from '@kimbiseo/sdk/testing';
import { createLedger, ledgerSchema } from '@kimbiseo/ledger';
import { boot, get, ns } from './helpers.js';
import type { H } from './helpers.js';

const entries = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => ({
    at: new Date(Date.UTC(2029, 5, 1, 9, from + i)).toISOString(),
    by: i % 3 === 0 ? 'user' : i % 3 === 1 ? 'worker' : 'system',
    kind: (i % 3 === 2 ? 'system' : 'comment') as 'system' | 'comment',
    text: `entry ${from + i}`,
  }));

const base = (h: H, over: Record<string, unknown> = {}) => ({
  commandId: h.cid(),
  source: 'legacy',
  sourceId: 'L-100',
  title: 'Imported task',
  body: { prompt: 'continue the work' },
  state: 'done' as const,
  createdAt: '2029-05-01T08:00:00.000Z',
  updatedAt: '2029-06-02T10:00:00.000Z',
  thread: entries(12),
  artifacts: [
    { kind: 'report' as const, path: 'reports/L-100/summary.md', hash: 'h1', at: '2029-06-02T09:50:00.000Z' },
    { kind: 'report' as const, path: 'reports/L-100/evidence.md', hash: 'h2', at: '2029-06-02T09:51:00.000Z' },
  ],
  ...over,
});

const counts = async (h: H) => ({
  tasks: (await ns(h, 'tasks')).length,
  thread: (await h.storage.namespace('ledger').transaction((tx) => tx.read('thread', 0, 5000))).length,
  artifacts: (await ns(h, 'artifacts')).length,
});

describe('ledger.importTask', () => {
  it('stores a done task with its thread and reports exactly as given', async () => {
    const h = await boot();
    const r = await h.c.importTask(base(h));
    expect(r).toMatchObject({ ok: true, created: true, threadAdded: 12, artifactsAdded: 2, state: 'done' });
    const id = (r as { id: string }).id;
    const t = await get(h, id);
    expect(t).toMatchObject({ state: 'done', title: 'Imported task', origin: 'local', createdAt: '2029-05-01T08:00:00.000Z', updatedAt: '2029-06-02T10:00:00.000Z' });
    const thread = await h.c.thread({ taskId: id });
    expect(thread.map((e) => [e.at, e.by, e.kind, e.text])).toEqual(entries(12).map((e) => [e.at, e.by, e.kind, e.text]));
    const arts = await h.c.artifactsList({ taskId: id });
    expect(arts.map((a) => [a.kind, a.path, a.hash]).sort()).toEqual([['report', 'reports/L-100/evidence.md', 'h2'], ['report', 'reports/L-100/summary.md', 'h1']]);
    expect(arts.find((a) => a.hash === 'h1')?.registeredAt).toBe('2029-06-02T09:50:00.000Z');
    const events = (await h.c.events({ afterSeq: 0, limit: 100 })).filter((e) => e.type === 'task.imported');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ taskId: id, payload: { source: 'legacy', sourceId: 'L-100', threadAdded: 12, artifactsAdded: 2 } });
  });

  it('importing the same source task again changes nothing', async () => {
    const h = await boot();
    const first = (await h.c.importTask(base(h))) as { id: string };
    const before = await counts(h);
    const again = await h.c.importTask(base(h));
    expect(again).toMatchObject({ ok: true, created: false, id: first.id, threadAdded: 0, artifactsAdded: 0 });
    expect(await counts(h)).toEqual(before);
    expect((await h.c.events({ afterSeq: 0, limit: 100 })).filter((e) => e.type === 'task.imported')).toHaveLength(1);
  });

  it('writes nothing the second time the same commandId is sent', async () => {
    const h = await boot();
    const req = base(h);
    const a = await h.c.importTask(req);
    const before = await counts(h);
    expect(await h.c.importTask(req)).toEqual(a);
    expect(await counts(h)).toEqual(before);
  });

  it('a re-run appends only the thread entries and artifacts it has not seen', async () => {
    const h = await boot();
    const first = (await h.c.importTask(base(h))) as { id: string };
    const r = await h.c.importTask(
      base(h, {
        thread: entries(14),
        artifacts: [...base(h).artifacts, { kind: 'evidence' as const, path: 'reports/L-100/log.txt', hash: 'h3', at: '2029-06-03T09:00:00.000Z' }],
      }),
    );
    expect(r).toMatchObject({ ok: true, created: false, id: first.id, threadAdded: 2, artifactsAdded: 1 });
    const thread = await h.c.thread({ taskId: first.id });
    expect(thread).toHaveLength(14);
    expect(thread.slice(12).map((e) => e.text)).toEqual(['entry 12', 'entry 13']);
    expect(await h.c.artifactsList({ taskId: first.id })).toHaveLength(3);
  });

  it('moves the state forward on a re-run only while the task has had no local change', async () => {
    const h = await boot();
    const first = (await h.c.importTask(base(h, { state: 'ready', updatedAt: '2029-06-01T00:00:00.000Z' }))) as { id: string };
    const fwd = await h.c.importTask(base(h, { state: 'done', updatedAt: '2029-06-05T00:00:00.000Z' }));
    expect(fwd).toMatchObject({ ok: true, state: 'done', stateApplied: true });
    expect(await get(h, first.id)).toMatchObject({ state: 'done', updatedAt: '2029-06-05T00:00:00.000Z' });
    // an older source time never moves the state back
    expect(await h.c.importTask(base(h, { state: 'ready', updatedAt: '2029-06-02T00:00:00.000Z' }))).toMatchObject({ state: 'done', stateApplied: false });

    const second = (await h.c.importTask(base(h, { sourceId: 'L-200', state: 'ready', updatedAt: '2029-06-01T00:00:00.000Z' }))) as { id: string };
    const t = await get(h, second.id);
    await h.c.transition({ commandId: h.cid(), taskId: second.id, event: 'hold', rev: t.rev, actor: 'user', evidence: { reason: 'local decision' } });
    const r = await h.c.importTask(base(h, { sourceId: 'L-200', state: 'done', updatedAt: '2029-06-09T00:00:00.000Z' }));
    expect(r).toMatchObject({ ok: true, created: false, stateApplied: false });
    expect(await get(h, second.id)).toMatchObject({ state: 'held' });
  });

  it('a re-run never reopens a done task, however new the source time is; the new thread entries still arrive', async () => {
    const h = await boot();
    const first = (await h.c.importTask(base(h, { state: 'done', updatedAt: '2029-06-02T00:00:00.000Z' }))) as { id: string };
    const r = await h.c.importTask(base(h, { state: 'ready', updatedAt: '2029-07-01T00:00:00.000Z', thread: [...entries(12), ...entries(1, 30)] }));
    expect(r).toMatchObject({ ok: true, created: false, state: 'done', stateApplied: false, threadAdded: 1 });
    const t = await get(h, first.id);
    expect(t).toMatchObject({ state: 'done', updatedAt: '2029-06-02T00:00:00.000Z' });
    const rows = await ns(h, 'transitions');
    expect(rows.filter((x) => (x as { event?: string }).event === 'import-sync')).toHaveLength(0);
  });

  it('imports a held task so that resume works', async () => {
    const h = await boot();
    const r = (await h.c.importTask(base(h, { state: 'held', heldFrom: 'ready', heldAt: '2029-06-02T10:00:00.000Z', thread: [], artifacts: [] }))) as { id: string };
    const t = await get(h, r.id);
    expect(t).toMatchObject({ state: 'held', heldFrom: 'ready', heldAt: '2029-06-02T10:00:00.000Z' });
    expect(await h.c.transition({ commandId: h.cid(), taskId: r.id, event: 'resume', rev: t.rev, actor: 'user', evidence: {} })).toMatchObject({ ok: true, state: 'ready' });
  });

  it('a ready task is picked up like any other', async () => {
    const h = await boot();
    const r = (await h.c.importTask(base(h, { state: 'ready' }))) as { id: string };
    expect((await h.c.find({ states: ['ready'] })).map((t) => t.id)).toEqual([r.id]);
  });

  it('refuses and writes nothing for a missing project, a bad time order, an empty entry or an unknown state', async () => {
    const h = await boot();
    const none = await counts(h);
    expect(await h.c.importTask(base(h, { project: 'nope' }))).toMatchObject({ ok: false, reason: 'no-such-project' });
    expect(await h.c.importTask(base(h, { createdAt: '2029-06-03T00:00:00.000Z', updatedAt: '2029-06-01T00:00:00.000Z' }))).toMatchObject({ ok: false, reason: 'time-order' });
    expect(await h.c.importTask(base(h, { thread: [{ at: 'not a time', by: 'user', kind: 'comment', text: 'x' }] }))).toMatchObject({ ok: false, reason: 'bad-time' });
    expect(await h.c.importTask(base(h, { title: '  ' }))).toMatchObject({ ok: false, reason: 'title-required' });
    await expect(h.c.importTask(base(h, { state: 'running' }))).rejects.toThrow();
    await expect(h.c.importTask(base(h, { thread: [{ at: '2029-06-01T00:00:00.000Z', by: 'user', kind: 'comment', text: '' }] }))).rejects.toThrow();
    expect(await counts(h)).toEqual(none);
    expect(await h.c.find({})).toEqual([]);
  });

  it('keeps the invariants for every state it can create and never creates a wait or a question', async () => {
    const h = await boot();
    for (const [i, state] of (['backlog', 'ready', 'held', 'done'] as const).entries()) {
      // the invariant check runs inside the same transaction as the write, so a violation would refuse the import
      expect(await h.c.importTask(base(h, { sourceId: `S-${i}`, state, thread: [], artifacts: [] }))).toMatchObject({ ok: true, state });
    }
    expect(await ns(h, 'waits')).toEqual([]);
    expect(await ns(h, 'asks')).toEqual([]);
    expect((await h.c.find({})).every((t) => t.runId === null && t.origin === 'local' && t.blockedBy.length === 0)).toBe(true);
  });

  it('keeps tasks of different sources apart', async () => {
    const h = await boot();
    await h.c.importTask(base(h));
    await h.c.importTask(base(h, { source: 'other' }));
    expect((await h.c.find({})).length).toBe(2);
  });
});

describe('ledger.importTask: portable V2 profile (MG2c)', () => {
  const KINDS = ['comment', 'note', 'system', 'decision', 'question', 'answer', 'result'] as const;
  const kinded = () => KINDS.map((kind, i) => ({ at: new Date(Date.UTC(2029, 5, 1, 9, i)).toISOString(), by: 'worker', kind, text: `${kind} entry` }));
  const v2 = (h: H, over: Record<string, unknown> = {}) => base(h, { portableVersion: 2, importOutcome: 'succeeded', thread: kinded(), ...over });
  const profileOf = async (h: H, sourceId = 'L-100') => ((await ns(h, 'imports')).find((r) => r.id === JSON.stringify(['legacy', sourceId])) as { profile?: string } | undefined)?.profile;

  it('a done V2 task is history: only the selected entries are stored, in order, with the outcome', async () => {
    const h = await boot();
    const r = await h.c.importTask(v2(h));
    expect(r).toMatchObject({ ok: true, profile: 'history', threadAdded: 4, artifactsAdded: 2 });
    const id = (r as { id: string }).id;
    expect((await h.c.thread({ taskId: id })).map((e) => e.kind)).toEqual(['decision', 'question', 'answer', 'result']);
    expect(await get(h, id)).toMatchObject({ state: 'done', importOutcome: 'succeeded' });
    expect(await profileOf(h)).toBe('history');
  });

  it.each(['succeeded', 'failed', 'cancelled', 'abandoned', null] as const)('stores import outcome %s', async (o) => {
    const h = await boot();
    const r = (await h.c.importTask(v2(h, { importOutcome: o }))) as { id: string };
    expect((await get(h, r.id)).importOutcome).toBe(o);
  });

  it('an imported question entry creates no asks row', async () => {
    const h = await boot();
    await h.c.importTask(v2(h));
    expect(await ns(h, 'asks')).toHaveLength(0);
  });

  it('a done V1 task stays full and keeps every entry; its outcome is null', async () => {
    const h = await boot();
    const r = await h.c.importTask(base(h));
    expect(r).toMatchObject({ ok: true, profile: 'full', threadAdded: 12 });
    expect(await get(h, (r as { id: string }).id)).toMatchObject({ importOutcome: null });
    expect(await profileOf(h)).toBe('full');
  });

  it('an open V2 task is full and keeps all seven kinds', async () => {
    const h = await boot();
    const r = await h.c.importTask(v2(h, { state: 'ready', importOutcome: null }));
    expect(r).toMatchObject({ profile: 'full', threadAdded: 7 });
    expect((await get(h, (r as { id: string }).id)).importOutcome).toBeNull();
  });

  it('a second import never changes the recorded profile, even when the source state changes', async () => {
    const h = await boot();
    const open = (await h.c.importTask(v2(h, { state: 'ready', importOutcome: null, updatedAt: '2029-06-01T00:00:00.000Z' }))) as { id: string };
    const again = await h.c.importTask(v2(h, { state: 'done', updatedAt: '2029-06-05T00:00:00.000Z' }));
    expect(again).toMatchObject({ ok: true, profile: 'full', stateApplied: true, threadAdded: 0 });
    expect(await profileOf(h)).toBe('full');
    expect(await get(h, open.id)).toMatchObject({ state: 'done', importOutcome: 'succeeded' });

    const hist = await boot();
    await hist.c.importTask(v2(hist));
    const before = await counts(hist);
    expect(await hist.c.importTask(v2(hist))).toMatchObject({ profile: 'history', threadAdded: 0, artifactsAdded: 0 });
    expect(await hist.c.importTask(v2(hist, { portableVersion: 1 }))).toMatchObject({ profile: 'history', threadAdded: 0 });
    expect(await counts(hist)).toEqual(before);
    expect(await profileOf(hist)).toBe('history');
  });
});

describe('ledger.importTask: MG2c review fixes', () => {
  const entry = (kind: string, at = '2029-06-01T09:00:00.000Z') => ({ at, by: 'worker', kind: kind as 'comment', text: 'same text' });

  it('a V1 import re-imported from a V2 file that refines comment into decision adds no duplicate', async () => {
    const h = await boot();
    const first = (await h.c.importTask(base(h, { state: 'ready', thread: [entry('comment'), entry('note', '2029-06-01T09:01:00.000Z')] }))) as { id: string };
    const again = await h.c.importTask(base(h, { state: 'ready', portableVersion: 2, thread: [entry('decision'), entry('note', '2029-06-01T09:01:00.000Z')] }));
    expect(again).toMatchObject({ ok: true, created: false, profile: 'full', threadAdded: 0 });
    expect(await h.c.thread({ taskId: first.id })).toHaveLength(2);
  });

  it('history stores the result and report files only, not evidence', async () => {
    const h = await boot();
    const arts = [
      { kind: 'result' as const, path: 'r/result.md', hash: 'a', at: '2029-06-02T09:50:00.000Z' },
      { kind: 'report' as const, path: 'r/report.md', hash: 'b', at: '2029-06-02T09:51:00.000Z' },
      { kind: 'evidence' as const, path: 'r/log.txt', hash: 'c', at: '2029-06-02T09:52:00.000Z' },
    ];
    const r = await h.c.importTask(base(h, { portableVersion: 2, thread: [entry('result')], artifacts: arts }));
    expect(r).toMatchObject({ profile: 'history', artifactsAdded: 2 });
    expect((await h.c.artifactsList({ taskId: (r as { id: string }).id })).map((a) => a.kind).sort()).toEqual(['report', 'result']);
    const full = await h.c.importTask(base(h, { sourceId: 'L-9', portableVersion: 1, artifacts: arts }));
    expect(full).toMatchObject({ profile: 'full', artifactsAdded: 3 });
  });

  it('refuses an import outcome on a task that is not done, and writes nothing', async () => {
    const h = await boot();
    for (const state of ['backlog', 'ready', 'held'] as const) {
      expect(await h.c.importTask(base(h, { state, portableVersion: 2, importOutcome: 'failed', heldAt: '2029-06-02T10:00:00.000Z' }))).toMatchObject({ ok: false, reason: 'import-outcome-needs-done' });
    }
    expect((await ns(h, 'tasks')).length).toBe(0);
  });

  it('keeps the import outcome when a done task is reopened (a fact of how the source ended it)', async () => {
    const h = await boot();
    const r = (await h.c.importTask(base(h, { portableVersion: 2, importOutcome: 'cancelled' }))) as { id: string };
    const t = await get(h, r.id);
    await h.c.transition({ commandId: h.cid(), taskId: r.id, event: 'reopen', rev: t.rev, actor: 'user', evidence: { text: 'again' } });
    expect(await get(h, r.id)).toMatchObject({ state: 'ready', importOutcome: 'cancelled' });
  });

  it('opens a database made by an older program (version 1, thread.kind CHECK with three kinds) and imports a V2 history task into it', async () => {
    // The storage `define` replaces the enum CHECK of a widened column and `ensureSchema` validates it after the migrations (RG1b-2).
    const h = await boot();
    const storage = await createTestStorage({ id: 'old', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
    const space = storage.namespace('ledger');
    const old = ledgerSchema.map((c) => (c.name === 'thread' ? { ...c, fields: { ...c.fields, kind: { type: 'string' as const, enum: ['comment', 'note', 'system'] } } } : c));
    await space.define(old);
    await space.define([schemaCollection]);
    await space.transaction(async (tx) => {
      await tx.insert('_schema', { id: 'ledger', version: 1, appliedAt: h.iso(), appVersion: '0.0.0' });
      await tx.insert('imports', { id: JSON.stringify(['legacy', 'OLD']), taskId: 'x', importedRev: 1, entries: [], artifacts: [], at: h.iso() });
    });
    const ledger = await createLedger({ storage: space, clock: fixedClock('2030-01-01T00:00:00.000Z', 0) });
    const rec = await space.transaction((tx) => tx.get('imports', JSON.stringify(['legacy', 'OLD'])));
    expect(rec?.profile).toBe('full');
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const r = await client(ledgerContract, t).importTask(base(h, { portableVersion: 2, thread: [entry('decision'), entry('comment', '2029-06-01T09:05:00.000Z')] }));
    expect(r).toMatchObject({ ok: true, profile: 'history', threadAdded: 1 });
    await storage.close();
  });
});
