import { describe, expect, it } from 'vitest';
import { InvariantError } from '@kimbiseo/ledger';
import { boot, get, mk, ok, start, toAsking, tr } from './helpers.js';
import type { H } from './helpers.js';

// The end of a judgment run is one transaction (core.md, "Settling a judgment run"): the revision is compared once, then everything of the end is written, or nothing.

const limits = { attempts: 2, runFailures: 2 };
const TASK = ['answer', 'promote', 'demote', 'hold', 'close', 'note', 'resolve-judgment'];
const settle = (h: H, o: Record<string, unknown>) => h.c.settleJudgment({ commandId: h.cid(), key: 'thread:1', site: 'thread', limits, ...o } as never);
const reply = (...actions: Array<Record<string, unknown>>) => ({ kind: 'reply', summary: 's', allowed: TASK, actions });
const mark = async (h: H, key = 'thread:1') => (await h.c.judgmentMarks({ keys: [key] }))[0]!;
const readOf = async (h: H, taskId: string) => {
  const c = await h.c.claimJudgment({ key: 'thread:read', taskId, threadLimit: 1 });
  if (!c.ok) throw new Error(c.reason);
  return c.read;
};
const notes = async (h: H, taskId: string) => (await h.c.thread({ taskId, limit: 50 })).filter((e) => e.kind === 'note' && e.by === 'judgment').map((e) => e.text);

describe('settleJudgment', () => {
  it('applies every action of a reply at the revision that was read, whatever number the reply names, and marks the entry done', async () => {
    const h = await boot();
    const t = await mk(h);
    const r = await settle(h, { read: await readOf(h, t.id), end: reply({ op: 'demote', taskId: t.id, rev: 99, reason: 'x' }, { op: 'note', taskId: t.id, text: 'n' }, { op: 'hold', taskId: t.id, reason: 'y' }) });
    expect(r).toMatchObject({ outcome: 'applied', results: [{ ok: true }, { ok: true }, { ok: true }], mark: { state: 'done', attempts: 0 } });
    expect((await get(h, t.id)).state).toBe('held');
    expect(await notes(h, t.id)).toEqual(['n']);
  });

  it('a changed task: nothing of the reply, no charge, the entry open; a number that matches by luck does not help', async () => {
    const h = await boot();
    const t = await mk(h);
    const read = await readOf(h, t.id);
    await start(h, t.id);
    const rev = (await get(h, t.id)).rev;
    for (const end of [reply({ op: 'note', taskId: t.id, text: 'n' }, { op: 'hold', taskId: t.id, rev, reason: 'x' }), reply(), { kind: 'failed', reason: 'invalid-reply', charge: 'attempts' }, { kind: 'failed', reason: 'run-failed', charge: 'runFailures' }])
      expect(await settle(h, { read, end })).toMatchObject({ outcome: 'task-changed', results: [], mark: { state: 'open', attempts: 0, runFailures: 0 } });
    expect((await get(h, t.id)).state).toBe('running');
    expect(await notes(h, t.id)).toEqual([]);
  });

  it.each([
    ['title', (h: H, taskId: string) => h.c.setTitle({ commandId: h.cid(), taskId, actor: 'user', title: 'Fix CSV and Excel export' } as never)],
    ['body', (h: H, taskId: string) => h.c.setBody({ commandId: h.cid(), taskId, actor: 'user', description: 'Excel too' } as never)],
  ])('a task whose %s was edited since it was read is not closed on its old text; the edit keeps the revision, so a run is not discarded', async (_what, edit) => {
    const h = await boot();
    const t = await mk(h, { title: 'Fix CSV export' });
    const read = await readOf(h, t.id);
    expect(await edit(h, t.id)).toMatchObject({ ok: true });
    expect((await get(h, t.id)).rev).toBe(read.rev);
    const close = reply({ op: 'close', taskId: t.id, evidence: 'only covers CSV' });
    expect(await settle(h, { read, end: close })).toMatchObject({ outcome: 'task-changed', results: [], mark: { state: 'open', attempts: 0 } });
    expect((await get(h, t.id)).state).toBe('ready');
    expect(await settle(h, { read: await readOf(h, t.id), end: close })).toMatchObject({ outcome: 'applied' });
    expect((await get(h, t.id)).state).toBe('done');
  });

  it('an action refused on its own data does not stop the others; a reply of which all are refused is charged', async () => {
    const h = await boot();
    const t = await mk(h);
    const until = '2031-01-01T00:00:00.000Z';
    const bad = { op: 'hold', taskId: t.id, reason: 'x', until };
    expect(await settle(h, { read: await readOf(h, t.id), end: reply(bad, { op: 'create' }, { op: 'note', taskId: 'other', text: 'x' }) })).toMatchObject({ outcome: 'refused', results: [{ reason: 'hold-until-removed' }, { reason: 'op-not-allowed' }, { reason: 'task-not-read' }], mark: { state: 'open', attempts: 1 } });
    expect(await settle(h, { read: await readOf(h, t.id), end: reply(bad, { op: 'note', taskId: t.id, text: 'n' }) })).toMatchObject({ outcome: 'partial', mark: { state: 'done', attempts: 1 } });
  });

  it('a broken invariant half way rolls the whole reply back and refuses it', async () => {
    let armed = false;
    const h = await boot({ unsafeTestAfterApply: async (_tx: unknown, id: string) => { if (armed) { armed = false; throw new InvariantError(id, ['I1']); } } } as never);
    const t = await mk(h);
    const read = await readOf(h, t.id);
    armed = true;
    expect(await settle(h, { read, end: reply({ op: 'note', taskId: t.id, text: 'n' }, { op: 'hold', taskId: t.id, reason: 'x' }) })).toMatchObject({ outcome: 'refused', results: [{ ok: false, reason: 'invariant:I1' }, { ok: false, reason: 'invariant:I1' }], mark: { attempts: 1 } });
    expect(await get(h, t.id)).toMatchObject({ state: 'ready', rev: read.rev });
    expect(await notes(h, t.id)).toEqual([]);
  });

  it('counts to the limit in the transaction that charges, says so once, and starts from nothing when reopened', async () => {
    const h = await boot();
    const fail = (charge: string | null) => settle(h, { key: 'inbox:a', site: 'inbox', end: { kind: 'failed', reason: 'invalid-reply', charge } });
    expect((await fail(null)).mark).toMatchObject({ state: 'open', attempts: 0 });
    expect((await fail('attempts')).mark).toMatchObject({ state: 'open', attempts: 1 });
    expect((await fail('runFailures')).mark).toMatchObject({ state: 'open', runFailures: 1 });
    // Only a given-up entry is reopened: an open one keeps its counts.
    expect(await h.c.reopenJudgment({ commandId: 'too-early', key: 'inbox:a' })).toMatchObject({ state: 'open', attempts: 1, runFailures: 1 });
    expect(await mark(h, 'inbox:a')).toMatchObject({ state: 'open', attempts: 1, runFailures: 1 });
    expect((await fail('attempts')).mark).toMatchObject({ state: 'given-up', attempts: 2 });
    await fail('attempts');
    expect((await h.c.traceOutbox({ afterSeq: 0, limit: 1000 })).filter((e) => e.reason === 'attempts-used')).toHaveLength(1);
    await h.c.reopenJudgment({ commandId: 'again', key: 'inbox:a' });
    expect(await mark(h, 'inbox:a')).toEqual({ key: 'inbox:a', state: 'open', attempts: 0, runFailures: 0 });
  });

  it('sent twice it is settled once', async () => {
    const h = await boot();
    const t = await mk(h);
    const req = { commandId: 'same', read: await readOf(h, t.id), end: reply({ op: 'note', taskId: t.id, text: 'n' }) };
    const first = await settle(h, req);
    expect(await settle(h, req)).toEqual(first);
    expect(await notes(h, t.id)).toEqual(['n']);
  });
});

describe('claimJudgment', () => {
  it('gives the task, its open questions and its last thread of one moment, and nothing once the entry is settled', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    const claim = () => h.c.claimJudgment({ key: 'thread:1', taskId: a.id, threadLimit: 10 });
    const c = await claim();
    expect(c).toMatchObject({ ok: true, wait: null, asks: [{ id: a.askId }], read: { taskId: a.id, rev: (await get(h, a.id)).rev } });
    await settle(h, { read: (c as { read: unknown }).read, end: reply() });
    expect(await claim()).toEqual({ ok: false, reason: 'settled' });
    expect(await h.c.claimJudgment({ key: 'thread:2', taskId: '999', threadLimit: 10 })).toEqual({ ok: false, reason: 'task-changed' });
  });

  it('refuses a wait that is closed, and one whose task is held', async () => {
    const h = await boot();
    const t = await mk(h);
    const runId = await start(h, t.id);
    const w = await ok(tr(h, t.id, 'run-end:wait', 'dispatcher', { runId, wait: { kind: 'judgment', on: { question: 'q?' }, label: 'w', until: new Date(h.now() + 3_600_000).toISOString() } }));
    const claim = () => h.c.claimJudgment({ key: 'wait:1:1', taskId: t.id, waitId: w.waitId as string, threadLimit: 10 });
    expect(await claim()).toMatchObject({ ok: true, wait: { id: w.waitId } });
    await ok(tr(h, t.id, 'hold', 'user', { reason: 'later' }));
    expect(await claim()).toEqual({ ok: false, reason: 'task-changed' });
    await ok(tr(h, t.id, 'resume', 'user'));
    await h.c.clearWait({ commandId: 'clear', taskId: t.id, reason: 'go', actor: 'user' });
    expect(await claim()).toEqual({ ok: false, reason: 'task-changed' });
  });
});
