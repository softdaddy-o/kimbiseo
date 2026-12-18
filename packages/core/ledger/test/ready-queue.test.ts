import { describe, expect, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { createTestStorage } from '@kimbiseo/sdk/testing';
import { HOUR, MIN, boot, mk, ok, start, tr } from './helpers.js';

// `ledger.readyQueue`: the tasks the dispatcher serves that wait to start, and since when.

describe('ledger.readyQueue', () => {
  it('lists a ready task with the default assignee, and leaves out a task meant for someone else', async () => {
    const h = await boot();
    const mine = await mk(h, { title: 'for the dispatcher' });
    const theirs = await mk(h, { title: 'for alice' });
    await ok(h.c.setAssignees({ commandId: h.cid(), taskId: theirs.id, actor: 'user', assignees: ['person:alice'], reason: '' }));
    const q = await h.c.readyQueue({});
    expect(q.map((r) => r.taskId)).toEqual([mine.id]);
  });

  it('follows the project assignees, and a task of its own set wins', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings: { assignees: ['person:carol'] } }));
    const a = await mk(h, { title: 'inherits carol', project: 'alpha' });
    const b = await mk(h, { title: 'own set', project: 'alpha' });
    await ok(h.c.setAssignees({ commandId: h.cid(), taskId: b.id, actor: 'user', assignees: ['kimbiseo:auto'], reason: '' }));
    expect(a.id).toBeTruthy();
    expect((await h.c.readyQueue({})).map((r) => r.taskId)).toEqual([b.id]);
  });

  it('since is when the task became ready, not the time of its last write', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'waits' });
    const first = (await h.c.readyQueue({}))[0]!.since;
    h.clock.advance(10 * MIN);
    await ok(h.c.setPriority({ commandId: h.cid(), taskId: t.id, actor: 'user', priority: 5, reason: 'bump' }));
    expect((await h.c.get({ id: t.id }))?.updatedAt).not.toBe(first);
    expect((await h.c.readyQueue({}))[0]!.since).toBe(first);
  });

  it('a task that left ready is gone, and one that came back ready is aged from its latest return', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'runs' });
    const first = (await h.c.readyQueue({}))[0]!.since;
    const runId = await start(h, t.id);
    expect(await h.c.readyQueue({})).toEqual([]);
    h.clock.advance(20 * MIN);
    await ok(tr(h, t.id, 'run-end:fail', 'dispatcher', { runId, attempt: 1, retryable: true }));
    const back = await h.c.readyQueue({});
    expect(back).toHaveLength(1);
    expect(back[0]!.since > first).toBe(true);
  });

  it('the limit cuts the answer, not the tasks looked at: an autonomous task behind more than 500 tasks of a person is still listed', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'people', title: 'People', status: 'active', settings: { assignees: ['person:alice'] } }));
    for (let i = 0; i < 505; i++) await mk(h, { title: `for alice ${i}`, project: 'people' });
    const mine = await mk(h, { title: 'for the dispatcher' });
    const q = await h.c.readyQueue({ limit: 500 });
    expect(q.map((r) => r.taskId)).toEqual([mine.id]);
  });

  it('more than 200 writes that leave the task ready do not push the real entry out: since stays the time it became ready', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'busy' });
    const entered = (await h.c.readyQueue({}))[0]!.since;
    h.clock.advance(MIN);
    for (let i = 1; i <= 205; i++) await ok(h.c.setPriority({ commandId: h.cid(), taskId: t.id, actor: 'user', priority: i, reason: 'bump' }));
    expect((await h.c.readyQueue({}))[0]!.since).toBe(entered);
  });

  it('the number of reads does not depend on the number of tasks', async () => {
    const reads = async (n: number): Promise<number> => {
      const storage = await createTestStorage({ id: `q${n}`, options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
      const base = storage.namespace('ledger');
      let count = 0;
      const counted = Object.create(base) as typeof base;
      counted.transaction = (fn) => base.transaction((tx) => fn(new Proxy(tx, { get: (t, k, r) => (k === 'find' || k === 'get' ? (...a: unknown[]) => { count += 1; return (t as never as Record<string, (...x: unknown[]) => unknown>)[k as string]!(...a); } : Reflect.get(t, k, r)) })));
      const h = await boot({ storage: counted });
      for (let i = 0; i < n; i++) await mk(h, { title: `t${i}` });
      count = 0;
      expect(await h.c.readyQueue({})).toHaveLength(n);
      return count;
    };
    const few = await reads(3);
    expect(await reads(40)).toBe(few);
  });

  // The entry into ready from a state whose name sorts below or above `ready` is found alike (the storage has no not-equal operator: a value below and a value above are joined).
  const addEntry = async (h: Awaited<ReturnType<typeof boot>>, taskId: string, from: string | null, at: string) => {
    await h.storage.namespace('ledger').transaction((tx) => tx.append('transitions', { v: 1, taskId, from, to: 'ready', rule: 'test', event: 'test', actor: 'user', rev: 1, evidence: {}, commandId: `entry-${taskId}-${at}`, at }) as never);
  };

  it('finds the entry into ready from a state below and from a state above the name ready, and keeps the newest', async () => {
    const h = await boot();
    const lo = await mk(h, { title: 'from below' });
    const hi = await mk(h, { title: 'from above' });
    const both = await mk(h, { title: 'both' });
    await addEntry(h, lo.id, 'aaa-new', h.iso(HOUR));
    await addEntry(h, hi.id, 'zzz-new', h.iso(2 * HOUR));
    await addEntry(h, both.id, 'zzz-new', h.iso(3 * HOUR));
    await addEntry(h, both.id, 'aaa-new', h.iso(4 * HOUR));
    await addEntry(h, both.id, null, h.iso(HOUR));
    const since = new Map((await h.c.readyQueue({})).map((r) => [r.taskId, r.since]));
    expect(since.get(lo.id)).toBe(h.iso(HOUR));
    expect(since.get(hi.id)).toBe(h.iso(2 * HOUR));
    expect(since.get(both.id)).toBe(h.iso(4 * HOUR));
  });

  it('a chunk boundary and a task whose entries come from different queries and chunks: five tasks, two ids per query', async () => {
    const h = await boot({ readyQueueChunk: 2 });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await mk(h, { title: `t${i}` })).id);
    await addEntry(h, ids[0]!, 'zzz-new', h.iso(HOUR));
    await addEntry(h, ids[2]!, 'aaa-new', h.iso(2 * HOUR));
    await addEntry(h, ids[2]!, 'zzz-new', h.iso(HOUR));
    await addEntry(h, ids[4]!, 'aaa-new', h.iso(3 * HOUR));
    const since = new Map((await h.c.readyQueue({})).map((r) => [r.taskId, r.since]));
    expect(since.size).toBe(5);
    expect(since.get(ids[0]!)).toBe(h.iso(HOUR));
    expect(since.get(ids[2]!)).toBe(h.iso(2 * HOUR));
    expect(since.get(ids[4]!)).toBe(h.iso(3 * HOUR));
    expect(since.get(ids[1]!)! < h.iso(HOUR)).toBe(true); // the others keep the time of their creation
    expect(since.get(ids[3]!)! < h.iso(HOUR)).toBe(true);
  });
});
