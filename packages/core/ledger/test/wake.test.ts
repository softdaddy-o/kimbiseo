import { describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { HOUR, MIN, T0, artifact, boot, get, mk, ok, start, toAsking, toWaiting, tr } from './helpers.js';
import type { H } from './helpers.js';

// V26 set-wake (held-and-waiting.md, stage W2): a wake is a `time` wait. V12 releases it when it is due and leaves its note as the next
// work step; V27 is retired. The task fields `wakeAt`, `wakeEverySec`, `wakeNote` are only read and cleared (old data).

const setWake = (h: H, id: string, o: { at?: string; everySec?: number; note?: string; for?: 'owner' | 'task'; clear?: boolean }, actor = 'user') => h.c.setWake({ commandId: h.cid(), taskId: id, actor, ...o });
const openWait = async (h: H, id: string) => (await h.c.waits({ taskId: id, open: true }))[0];
const met = async (h: H, id: string) => tr(h, id, 'wait-met', 'dispatcher', { waitId: (await openWait(h, id))!.id });

async function done(h: H) {
  const t = await mk(h, { ack: 'auto' });
  const runId = await start(h, t.id);
  await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: await artifact(h, t.id, 'result'), resultKind: 'done' }));
  return t.id;
}

describe('V26 set-wake: a wake is a time wait', () => {
  it('from ready: waiting with a time wait, a note entry and an event; rev is raised; due, V12 sets the note as the next step', async () => {
    const h = await boot();
    const id = (await mk(h)).id;
    const rev = (await get(h, id)).rev;
    expect(await setWake(h, id, { at: h.iso(HOUR), note: 'look again', for: 'task' })).toMatchObject({ ok: true, state: 'waiting', rev: rev + 1 });
    expect(await openWait(h, id)).toMatchObject({ kind: 'time', on: { at: h.iso(HOUR), note: 'look again' }, label: 'look again' });
    expect(await get(h, id)).toMatchObject({ wakeAt: null, wakeEverySec: null, wakeNote: null });
    expect((await h.c.thread({ taskId: id })).map((e) => [e.by, e.kind, e.text])).toEqual([['user', 'note', `wake ${h.iso(HOUR)}: look again`]]);
    expect((await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.taskId === id && e.type === 'task.wake.changed')).toHaveLength(1);
    expect(await met(h, id)).toMatchObject({ ok: false, reason: 'wait-not-met' });
    h.clock.advance(HOUR);
    expect(await met(h, id)).toMatchObject({ ok: true, state: 'ready' });
    expect(await get(h, id)).toMatchObject({ nextStep: { kind: 'work', text: 'look again', by: 'dispatcher' } });
    expect((await h.c.thread({ taskId: id })).at(-1)).toMatchObject({ by: 'dispatcher', kind: 'system', text: 'woken: look again' });
    expect((await h.c.events({ afterSeq: 0, limit: 1000 })).some((e) => e.taskId === id && e.type === 'task.woken')).toBe(true);
  });

  it('a note needs the one it is for; for the owner the task is assigned to the owner in the same transition (2198)', async () => {
    const h = await boot();
    const id = (await mk(h)).id;
    const before = await get(h, id);
    expect(await setWake(h, id, { at: h.iso(HOUR), note: 'ask the vendor' })).toMatchObject({ ok: false, reason: 'wake-for-required' });
    for (const who of ['judgment', 'judgment:triage', 'session:s-1', 'declared:x']) expect(await setWake(h, id, { at: h.iso(HOUR), note: 'ask the vendor', for: 'owner' }, who), who).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await get(h, id)).toEqual(before);
    expect(await setWake(h, id, { clear: true, for: 'owner' })).toMatchObject({ ok: false, reason: 'evidence-invalid:clear' });
    expect(await setWake(h, id, { at: h.iso(HOUR), note: 'ask the vendor', for: 'owner' })).toMatchObject({ ok: true, state: 'waiting' });
    expect((await get(h, id)).assignees).toEqual(['person:owner']);
    expect((await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.taskId === id && e.type === 'task.assignees.changed')).toHaveLength(1);
    h.clock.advance(HOUR);
    expect(await met(h, id)).toMatchObject({ ok: true, state: 'ready' });
    expect((await h.c.todo({ actor: 'person:owner' })).map((i) => i.taskId)).toContain(id);
    // assigned to the owner already: no second note or event; a finished task is reopened for the owner
    await ok(setWake(h, id, { at: h.iso(HOUR), note: 'again', for: 'owner' }, 'coordinator:c1'));
    expect((await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.taskId === id && e.type === 'task.assignees.changed')).toHaveLength(1);
    const ended = await done(h);
    await ok(setWake(h, ended, { at: h.iso(HOUR), note: 'ask again', for: 'owner' }));
    expect(await get(h, ended)).toMatchObject({ state: 'waiting', assignees: ['person:owner'] });
    // for the task: the assignees stay as they are
    const other = (await mk(h)).id;
    await ok(setWake(h, other, { at: h.iso(HOUR), note: 'look again', for: 'task' }));
    expect((await get(h, other)).assignees).toEqual(before.assignees);
  });

  it('a time without milliseconds is stored in the one spelling with them', async () => {
    const h = await boot();
    const t = await mk(h);
    const short = h.iso(3 * HOUR).replace(/\.\d+Z$/, 'Z');
    expect(await setWake(h, t.id, { at: short })).toMatchObject({ ok: true });
    expect((await openWait(h, t.id))!.on).toEqual({ at: new Date(Date.parse(short)).toISOString() });
  });

  it('refuses a past time, nothing to set, a clear with a time, a repeating wake, a waiting and a running task', async () => {
    const h = await boot();
    const id = (await mk(h)).id;
    expect(await setWake(h, id, { at: h.iso(-MIN) })).toMatchObject({ ok: false, reason: 'wake-in-past' });
    expect(await setWake(h, id, {})).toMatchObject({ ok: false, reason: 'evidence-invalid:at' });
    expect(await setWake(h, id, { clear: true, at: h.iso(HOUR) })).toMatchObject({ ok: false, reason: 'evidence-invalid:clear' });
    expect(await setWake(h, id, { everySec: 3600 })).toMatchObject({ ok: false, reason: 'wake-repeat-removed' });
    expect(await setWake(h, id, { clear: true })).toMatchObject({ ok: false, reason: 'no-wake' });
    const w = await toWaiting(h);
    expect(await setWake(h, w.id, { at: h.iso(HOUR) })).toMatchObject({ ok: false, reason: 'already-waiting' });
    const r = await mk(h);
    await start(h, r.id);
    expect(await setWake(h, r.id, { at: h.iso(HOUR) })).toMatchObject({ ok: false, reason: 'running-task' });
  });

  it('from held: the V16 caller rule, and the hold ends; a held task with an open question or wait is refused', async () => {
    const h = await boot();
    const t = await mk(h);
    await ok(tr(h, t.id, 'hold', 'user', { reason: 'r', decider: 'session:s-1' }));
    expect(await setWake(h, t.id, { at: h.iso(HOUR) }, 'session:s-2')).toMatchObject({ ok: false, reason: 'not-decider' });
    expect(await setWake(h, t.id, { at: h.iso(HOUR) }, 'judgment')).toMatchObject({ ok: false, reason: 'not-decider' });
    expect(await setWake(h, t.id, { at: h.iso(HOUR) }, 'session:s-1')).toMatchObject({ ok: true, state: 'waiting' });
    expect(await get(h, t.id)).toMatchObject({ heldAt: null });
    const a = await toAsking(h);
    await ok(tr(h, a.id, 'hold', 'user', { reason: 'r' }));
    expect(await setWake(h, a.id, { at: h.iso(HOUR) })).toMatchObject({ ok: false, reason: 'open-question' });
    const w = await toWaiting(h);
    await ok(tr(h, w.id, 'hold', 'user', { reason: 'r' }));
    expect(await setWake(h, w.id, { at: h.iso(HOUR) })).toMatchObject({ ok: false, reason: 'already-waiting' });
  });

  it('from done: the task reopens into the wait with the note as its work step; from backlog the gate passes first', async () => {
    const h = await boot();
    const id = await done(h);
    expect(await setWake(h, id, { at: h.iso(HOUR), note: 'check the result again', for: 'task' })).toMatchObject({ ok: true, state: 'waiting' });
    expect(await get(h, id)).toMatchObject({ nextStep: { kind: 'work', text: 'check the result again' } });
    const b = await mk(h, { state: 'backlog' });
    expect(await setWake(h, b.id, { at: h.iso(HOUR) })).toMatchObject({ ok: true, state: 'waiting' });
  });

  it('clear: the open time wait is cancelled and the task is ready (or waits for its predecessors, rule X); another wait kind is not a wake', async () => {
    const h = await boot();
    const id = (await mk(h)).id;
    await setWake(h, id, { at: h.iso(HOUR) });
    expect(await setWake(h, id, { clear: true })).toMatchObject({ ok: true, state: 'ready' });
    expect(await h.c.waits({ taskId: id, open: true })).toHaveLength(0);
    expect((await h.c.thread({ taskId: id })).at(-1)!.text).toBe('wake cleared');
    const before = await mk(h);
    const b = await mk(h, { blockedBy: [before.id] });
    await setWake(h, b.id, { at: h.iso(HOUR) });
    expect(await setWake(h, b.id, { clear: true })).toMatchObject({ ok: true, state: 'waiting' });
    expect(await openWait(h, b.id)).toMatchObject({ kind: 'task' });
    const w = await toWaiting(h);
    expect(await setWake(h, w.id, { clear: true })).toMatchObject({ ok: false, reason: 'no-wake' });
  });

  it('clear of a wake written before wakes were waits (old task fields) removes the fields and keeps the state and rev', async () => {
    const h = await boot();
    const id = (await mk(h)).id;
    await h.storage.namespace('ledger').transaction((tx) => tx.update('tasks', id, { wakeAt: h.iso(HOUR), wakeNote: 'old' }));
    const rev = (await get(h, id)).rev;
    expect(await setWake(h, id, { clear: true })).toMatchObject({ ok: true, state: 'ready', rev });
    expect(await get(h, id)).toMatchObject({ wakeAt: null, wakeNote: null });
  });

  it('a wake met while the task is held keeps the hold and leaves the note as the next step', async () => {
    const h = await boot();
    const id = (await mk(h)).id;
    await ok(setWake(h, id, { at: h.iso(HOUR), note: 'check the build', for: 'task' }));
    await ok(tr(h, id, 'hold', 'user', { reason: 'pause' }));
    h.clock.advance(HOUR);
    expect(await met(h, id)).toMatchObject({ ok: true, state: 'held' });
    expect(await get(h, id)).toMatchObject({ nextStep: { kind: 'work', text: 'check the build' } });
    expect((await h.c.thread({ taskId: id })).at(-1)!.text).toBe('woken: check the build');
  });

  it('V27 is retired: a wake event is refused for every caller', async () => {
    const h = await boot();
    const id = (await mk(h)).id;
    expect(await tr(h, id, 'wake', 'dispatcher', { wakeAt: h.iso() })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
  });

  it('a wake survives a restart: it is a wait row, and a new ledger over the same storage releases it', async () => {
    const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
    const clock = fixedClock(T0, 0);
    const open = async () => {
      const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('id') });
      const t = createInprocTransport({ validateResponses: true });
      t.mount(ledgerContract, ledger.handlers);
      return client(ledgerContract, t);
    };
    const c1 = await open();
    const made = await c1.create({ commandId: 'a', title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: null, blockedBy: [], origin: 'local' });
    if (!made.ok) throw new Error(made.reason);
    await c1.setWake({ commandId: 'b', taskId: made.id, actor: 'user', at: new Date(clock.now().getTime() + HOUR).toISOString(), note: 'after restart', for: 'task' });
    clock.advance(2 * HOUR);
    const c2 = await open();
    const w = (await c2.waits({ taskId: made.id, open: true }))[0]!;
    const t = (await c2.get({ id: made.id }))!;
    expect(await c2.transition({ commandId: 'met', taskId: made.id, event: 'wait-met', rev: t.rev, actor: 'dispatcher', evidence: { waitId: w.id } })).toMatchObject({ ok: true, state: 'ready' });
    // the command id makes a repeat after a crash harmless
    expect(await c2.transition({ commandId: 'met', taskId: made.id, event: 'wait-met', rev: t.rev, actor: 'dispatcher', evidence: { waitId: w.id } })).toMatchObject({ ok: true, state: 'ready' });
    expect((await c2.thread({ taskId: made.id })).filter((e) => e.text === 'woken: after restart')).toHaveLength(1);
  });
});

describe('V34 set-wait, V35 clear-wait, waitFor (held-and-waiting.md)', () => {
  const setWait = (h: H, id: string, o: { kind: 'time' | 'task'; on: Record<string, unknown>; reason?: string; blockedBy?: string[] }, actor = 'user') => h.c.setWait({ commandId: h.cid(), taskId: id, actor, reason: o.reason ?? 'r', kind: o.kind, on: o.on, ...(o.blockedBy ? { blockedBy: o.blockedBy } : {}) });
  const clearWait = (h: H, id: string, o: { clearBlockedBy?: boolean } = {}, actor = 'user') => h.c.clearWait({ commandId: h.cid(), taskId: id, actor, reason: 'r', ...o });
  const waitFor = (h: H, id: string, after: string[], o: { mode?: 'all' | 'any'; clear?: boolean } = {}, actor = 'user') => h.c.waitFor({ commandId: h.cid(), taskId: id, actor, after, reason: 'needs the editor', mode: o.mode ?? 'all', clear: o.clear ?? false });

  it('V34 time and task waits for the owner or a coordinator; a session is not-owner; any other kind or a finished set is refused', async () => {
    const h = await boot();
    const a = await mk(h);
    const t = await mk(h);
    expect(await setWait(h, t.id, { kind: 'task', on: { mode: 'all' }, blockedBy: [a.id] }, 'session:s-1')).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await setWait(h, t.id, { kind: 'task', on: { mode: 'all' }, blockedBy: [a.id] }, 'coordinator:c1')).toMatchObject({ ok: true, state: 'waiting' });
    expect(await get(h, t.id)).toMatchObject({ blockedBy: [a.id] });
    expect((await h.c.thread({ taskId: t.id })).at(-1)!.text).toMatch(/: r$/);
    const u = await mk(h);
    expect(await setWait(h, u.id, { kind: 'time', on: { at: h.iso(HOUR), note: 'n' } })).toMatchObject({ ok: false, reason: 'wake-for-required' });
    expect(await setWait(h, u.id, { kind: 'time', on: { at: h.iso(HOUR) } })).toMatchObject({ ok: true, state: 'waiting' });
    const v = await mk(h);
    // the contract takes only time and task
    await expect(h.c.setWait({ commandId: h.cid(), taskId: v.id, actor: 'user', reason: 'r', kind: 'lease' as never, on: {} })).rejects.toThrow(/expected one of/);
    expect(await setWait(h, v.id, { kind: 'task', on: { mode: 'all' } })).toMatchObject({ ok: false, reason: 'nothing-to-wait-for' });
    await ok(tr(h, a.id, 'close', 'user', { reason: 'done' }));
    expect(await setWait(h, v.id, { kind: 'task', on: { mode: 'all' }, blockedBy: [a.id] })).toMatchObject({ ok: false, reason: 'nothing-to-wait-for' });
    expect(await get(h, v.id)).toMatchObject({ blockedBy: [], state: 'ready' });
    expect(await setWait(h, v.id, { kind: 'task', on: { mode: 'all' }, blockedBy: [v.id] })).toMatchObject({ ok: false, reason: 'blockedBy-self' });
    // V34 has no done row: only a wake (V26) reopens a finished task
    const fin = await done(h);
    const other = await mk(h);
    expect(await setWait(h, fin, { kind: 'task', on: { mode: 'all' }, blockedBy: [other.id] })).toMatchObject({ ok: false, reason: 'done-task' });
    expect(await setWait(h, fin, { kind: 'time', on: { at: h.iso(HOUR) } })).toMatchObject({ ok: false, reason: 'done-task' });
    expect(await waitFor(h, fin, [other.id])).toMatchObject({ ok: false, reason: 'done-task' });
    expect(await get(h, fin)).toMatchObject({ state: 'done' });
  });

  it('waitFor: one transition; a running task is refused; another wait is already-waiting; a task wait gets the new ids', async () => {
    const h = await boot();
    const a = await mk(h);
    const b = await mk(h);
    const t = await mk(h);
    const before = (await h.c.transitions({ taskId: t.id })).length;
    expect(await waitFor(h, t.id, [a.id], {}, 'session:s-1')).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await waitFor(h, t.id, [a.id])).toMatchObject({ ok: true, state: 'waiting' });
    const after = await h.c.transitions({ taskId: t.id });
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toMatchObject({ rule: 'V34', to: 'waiting' });
    // the same caller rule once the task waits (the V21 route), and the mode of the open wait is kept
    expect(await waitFor(h, t.id, [b.id], {}, 'session:s-1')).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await waitFor(h, t.id, [b.id], { mode: 'any' })).toMatchObject({ ok: false, reason: 'wait-mode-differs' });
    expect(await waitFor(h, t.id, [b.id])).toMatchObject({ ok: true, state: 'waiting' });
    expect(await get(h, t.id)).toMatchObject({ blockedBy: [a.id, b.id] });
    const w = await toWaiting(h);
    expect(await waitFor(h, w.id, [a.id])).toMatchObject({ ok: false, reason: 'already-waiting' });
    const r = await mk(h);
    await start(h, r.id);
    expect(await waitFor(h, r.id, [a.id])).toMatchObject({ ok: false, reason: 'running-task' });
    expect(await waitFor(h, 'nope', [a.id])).toMatchObject({ ok: false, reason: 'no-such-task' });
    // `any`: one finished predecessor releases it
    const x = await mk(h);
    await ok(waitFor(h, x.id, [a.id, b.id], { mode: 'any' }));
    await ok(tr(h, a.id, 'close', 'user', { reason: 'done' }));
    expect(await met(h, x.id)).toMatchObject({ ok: true, state: 'ready' });
    // a refused V34 leaves blockedBy unchanged
    const y = await mk(h);
    expect(await waitFor(h, y.id, ['nope'])).toMatchObject({ ok: false, reason: 'blockedBy-unknown' });
    expect(await get(h, y.id)).toMatchObject({ blockedBy: [] });
  });

  it('from held: waitFor ends the hold for the owner; the decider rule applies', async () => {
    const h = await boot();
    const a = await mk(h);
    const t = await mk(h);
    await ok(tr(h, t.id, 'hold', 'user', { reason: 'resume after the editor run ends' }));
    expect(await waitFor(h, t.id, [a.id])).toMatchObject({ ok: true, state: 'waiting' });
    expect(await get(h, t.id)).toMatchObject({ heldAt: null, blockedBy: [a.id] });
    expect((await h.c.stateLabels({ taskIds: [t.id] }))[0]!.text).toBe(`waiting — until #${a.id} is done`);
  });

  it('V35: a cleared wait goes to ready; a task wait with an unfinished predecessor is still-blocked', async () => {
    const h = await boot();
    const a = await mk(h);
    const t = await mk(h);
    await ok(waitFor(h, t.id, [a.id]));
    expect(await clearWait(h, t.id)).toMatchObject({ ok: false, reason: 'still-blocked' });
    expect(await clearWait(h, t.id, {}, 'session:s-1')).toMatchObject({ ok: false, reason: 'not-owner' });
    const u = await mk(h);
    await setWake(h, u.id, { at: h.iso(HOUR) });
    expect(await clearWait(h, u.id)).toMatchObject({ ok: true, state: 'ready' });
    expect(await clearWait(h, u.id)).toMatchObject({ ok: false, reason: 'not-waiting' });
  });

  it('V35u through waitFor --clear: the precedence goes; a composite keeps its other parts with the old clock', async () => {
    const h = await boot();
    const a = await mk(h);
    const t = await mk(h);
    await ok(waitFor(h, t.id, [a.id]));
    expect(await waitFor(h, t.id, [], { clear: true })).toMatchObject({ ok: true, state: 'ready' });
    expect(await get(h, t.id)).toMatchObject({ blockedBy: [] });
    // composite all of task and time: a time wait with the cancelled wait's clock
    const c = await mk(h, { blockedBy: [a.id] });
    const runId = await start(h, c.id);
    const parts = [{ kind: 'task', on: { mode: 'all' } }, { kind: 'time', on: { at: h.iso(2 * HOUR) } }];
    await ok(tr(h, c.id, 'run-end:wait', 'dispatcher', { runId, wait: { kind: 'composite', on: { mode: 'all', parts }, until: h.iso(3 * HOUR), label: 'both' } }));
    const old = (await openWait(h, c.id))!;
    h.clock.advance(MIN);
    expect(await waitFor(h, c.id, [], { clear: true })).toMatchObject({ ok: true, state: 'waiting' });
    const kept = (await openWait(h, c.id))!;
    expect(kept).toMatchObject({ kind: 'time', on: { at: h.iso(2 * HOUR - MIN) }, until: old.until, escalateAfter: old.escalateAfter, createdAt: old.createdAt, span: old.span });
    expect(await get(h, c.id)).toMatchObject({ blockedBy: [] });
    // composite any of task, external and time: a composite any of the other two
    const d = await mk(h, { blockedBy: [a.id] });
    const r2 = await start(h, d.id);
    const parts2 = [{ kind: 'task', on: { mode: 'all' } }, { kind: 'external', on: { source: 'jira', key: 'k' } }, { kind: 'time', on: { at: h.iso(HOUR) } }];
    await ok(tr(h, d.id, 'run-end:wait', 'dispatcher', { runId: r2, wait: { kind: 'composite', on: { mode: 'any', parts: parts2 }, until: h.iso(3 * HOUR), label: 'any' } }));
    expect(await waitFor(h, d.id, [], { clear: true })).toMatchObject({ ok: true, state: 'waiting' });
    expect(await openWait(h, d.id)).toMatchObject({ kind: 'composite', on: { mode: 'any', parts: [parts2[1], parts2[2]] } });
    // no task wait open: --clear only empties blockedBy (V21)
    const e = await mk(h, { blockedBy: [a.id] });
    expect(await waitFor(h, e.id, [], { clear: true })).toMatchObject({ ok: true, state: 'ready' });
    expect(await get(h, e.id)).toMatchObject({ blockedBy: [] });
  });
});
