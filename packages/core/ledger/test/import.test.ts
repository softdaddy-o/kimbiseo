import { describe, expect, it } from 'vitest';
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
