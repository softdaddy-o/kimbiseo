import { describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { HOUR, MIN, T0, artifact, boot, get, mk, ok, start, toWaiting, tr } from './helpers.js';
import type { H } from './helpers.js';

// V26 set-wake and V27 wake (roadmap WK): the wake is a field of the task, set by a caller and fired by the dispatcher. It keeps the task's state unless the state is `done`, `held` or `backlog`.

const setWake = (h: H, id: string, o: { at?: string; everySec?: number; note?: string; clear?: boolean }, actor = 'user') => h.c.setWake({ commandId: h.cid(), taskId: id, actor, ...o });
const fire = async (h: H, id: string) => tr(h, id, 'wake', 'dispatcher', { wakeAt: (await get(h, id)).wakeAt });

async function done(h: H) {
  const t = await mk(h, { ack: 'auto' });
  const runId = await start(h, t.id);
  await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: await artifact(h, t.id, 'result') }));
  return t.id;
}

describe('V26 set-wake', () => {
  it('sets once and repeating wakes, with a note on the thread and an event; rev is untouched', async () => {
    const h = await boot();
    const id = (await mk(h)).id;
    const rev = (await get(h, id)).rev;
    expect(await setWake(h, id, { at: h.iso(HOUR), note: 'look again' })).toMatchObject({ ok: true, rev });
    expect(await get(h, id)).toMatchObject({ wakeAt: h.iso(HOUR), wakeEverySec: null, wakeNote: 'look again', rev });
    expect(await setWake(h, id, { everySec: 3600 })).toMatchObject({ ok: true });
    expect(await get(h, id)).toMatchObject({ wakeAt: h.iso(HOUR), wakeEverySec: 3600, wakeNote: null });
    expect(await setWake(h, id, { at: h.iso(2 * HOUR), everySec: 86_400, note: 'daily' })).toMatchObject({ ok: true });
    expect(await get(h, id)).toMatchObject({ wakeAt: h.iso(2 * HOUR), wakeEverySec: 86_400 });
    const thread = (await h.c.thread({ taskId: id })).map((e) => [e.by, e.kind]);
    expect(thread).toEqual([['user', 'note'], ['user', 'note'], ['user', 'note']]);
    const events = (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.taskId === id && e.type === 'task.wake.changed');
    expect(events).toHaveLength(3);
  });

  it('a time without milliseconds is stored in the one spelling with them, and the same instant spelled the other way is the same wake (wake test gap)', async () => {
    const h = await boot();
    const t = await mk(h);
    const short = h.iso(3 * HOUR).replace(/\.\d+Z$/, 'Z');
    expect(await setWake(h, t.id, { at: short })).toMatchObject({ ok: true });
    const stored = (await get(h, t.id)).wakeAt as string;
    expect(stored).toBe(new Date(Date.parse(short)).toISOString());
    const rev = (await get(h, t.id)).rev;
    expect(await setWake(h, t.id, { at: stored })).toMatchObject({ ok: true });
    expect(await get(h, t.id)).toMatchObject({ rev, wakeAt: stored });
    const thread = (await h.c.thread({ taskId: t.id, limit: 20 })).filter((e) => e.text.startsWith('wake '));
    expect(thread).toHaveLength(1);
  });

  it('the same wake again writes nothing; clear removes all three fields', async () => {
    const h = await boot();
    const id = (await mk(h)).id;
    await setWake(h, id, { at: h.iso(HOUR), note: 'n' });
    await setWake(h, id, { at: h.iso(HOUR), note: 'n' });
    expect(await h.c.thread({ taskId: id })).toHaveLength(1);
    expect(await setWake(h, id, { clear: true })).toMatchObject({ ok: true });
    expect(await get(h, id)).toMatchObject({ wakeAt: null, wakeEverySec: null, wakeNote: null });
    expect((await h.c.thread({ taskId: id })).at(-1)!.text).toBe('wake cleared');
  });

  it('refuses a past time, nothing to set, a clear with a time, and an interval outside 5 minutes to 365 days', async () => {
    const h = await boot();
    const id = (await mk(h)).id;
    expect(await setWake(h, id, { at: h.iso(-MIN) })).toMatchObject({ ok: false, reason: 'wake-in-past' });
    expect(await setWake(h, id, {})).toMatchObject({ ok: false, reason: 'evidence-invalid:at' });
    expect(await setWake(h, id, { clear: true, at: h.iso(HOUR) })).toMatchObject({ ok: false, reason: 'evidence-invalid:clear' });
    expect(await setWake(h, id, { everySec: 60 })).toMatchObject({ ok: false, reason: 'evidence-invalid:everySec' });
    expect(await setWake(h, id, { everySec: 31_536_001 })).toMatchObject({ ok: false });
    expect((await get(h, id)).wakeAt).toBeNull();
  });

  it('an every-only wake starts one interval from now; any state may carry one, a running task too', async () => {
    const h = await boot();
    const id = (await mk(h)).id;
    await start(h, id);
    expect(await setWake(h, id, { everySec: 3600 })).toMatchObject({ ok: true, state: 'running' });
    expect((await get(h, id)).wakeAt).toBe(h.iso(HOUR));
  });
});

describe('V27 wake', () => {
  it('done reopens with the note as the next step and a system entry; a one-shot wake is cleared', async () => {
    const h = await boot();
    const id = await done(h);
    await setWake(h, id, { at: h.iso(HOUR), note: 'check the build again' });
    h.clock.advance(HOUR);
    expect(await fire(h, id)).toMatchObject({ ok: true, state: 'ready' });
    const t = await get(h, id);
    expect(t).toMatchObject({ state: 'ready', runId: null, wakeAt: null, wakeEverySec: null, wakeNote: null });
    expect(t.nextStep).toMatchObject({ kind: 'work', text: 'check the build again', by: 'dispatcher' });
    expect((await h.c.thread({ taskId: id })).at(-1)).toMatchObject({ by: 'dispatcher', kind: 'system', text: 'woken: check the build again' });
    expect((await h.c.transitions({ taskId: id })).at(-1)).toMatchObject({ rule: 'V27', event: 'wake', actor: 'dispatcher' });
  });

  it('a repeating wake moves to the first slot after now (one catch-up after an outage, not one per slot) and keeps the note', async () => {
    const h = await boot();
    const id = await done(h);
    await setWake(h, id, { at: h.iso(HOUR), everySec: 3600, note: 'hourly' });
    h.clock.advance(5 * HOUR + 10 * MIN);
    expect(await fire(h, id)).toMatchObject({ ok: true });
    expect(await get(h, id)).toMatchObject({ state: 'ready', wakeAt: h.iso(50 * MIN), wakeEverySec: 3600, wakeNote: 'hourly' });
  });

  it('is refused before it is due, for a running task, and when the time changed after the read', async () => {
    const h = await boot();
    const id = await done(h);
    await setWake(h, id, { at: h.iso(HOUR) });
    const stale = (await get(h, id)).wakeAt;
    expect(await fire(h, id)).toMatchObject({ ok: false, reason: 'not-due' });
    h.clock.advance(2 * HOUR);
    await setWake(h, id, { at: h.iso(HOUR) });
    expect(await tr(h, id, 'wake', 'dispatcher', { wakeAt: stale })).toMatchObject({ ok: false, reason: 'wake-changed' });
    // a running task keeps its wake for the next round
    const r = (await mk(h)).id;
    await start(h, r);
    await setWake(h, r, { at: h.iso(MIN) });
    h.clock.advance(HOUR);
    expect(await fire(h, r)).toMatchObject({ ok: false, reason: 'running-task' });
    expect((await get(h, r)).wakeAt).not.toBeNull();
    expect(await tr(h, id, 'wake', 'user', { wakeAt: stale })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
  });

  it('held resumes like V16; backlog is promoted; ready and waiting only get an entry', async () => {
    const h = await boot();
    const held = (await mk(h)).id;
    await ok(tr(h, held, 'hold', 'user', { reason: 'later' }));
    await setWake(h, held, { at: h.iso(HOUR), note: 'resume it' });
    const backlog = (await mk(h, { state: 'backlog' })).id;
    await setWake(h, backlog, { at: h.iso(HOUR) });
    const ready = (await mk(h)).id;
    await setWake(h, ready, { at: h.iso(HOUR) });
    h.clock.advance(2 * HOUR);
    expect(await fire(h, held)).toMatchObject({ ok: true });
    expect(await get(h, held)).toMatchObject({ state: 'ready', heldAt: null, wakeAt: null, nextStep: { text: 'resume it' } });
    expect(await fire(h, backlog)).toMatchObject({ ok: true });
    expect(await get(h, backlog)).toMatchObject({ state: 'ready', wakeAt: null });
    const revBefore = (await get(h, ready)).rev;
    expect(await fire(h, ready)).toMatchObject({ ok: true });
    expect(await get(h, ready)).toMatchObject({ state: 'ready', wakeAt: null, rev: revBefore + 1, nextStep: { text: 'Woken on schedule' } });
    // a ready task that already has a next step keeps it and its rev
    const withStep = (await mk(h)).id;
    const runId = await start(h, withStep);
    await ok(tr(h, withStep, 'run-end:next', 'dispatcher', { runId, next: { text: 'own step' } }));
    await setWake(h, withStep, { at: h.iso(MIN) });
    h.clock.advance(HOUR);
    const rev2 = (await get(h, withStep)).rev;
    expect(await fire(h, withStep)).toMatchObject({ ok: true });
    expect(await get(h, withStep)).toMatchObject({ rev: rev2, nextStep: { text: 'own step' }, wakeAt: null });
  });

  it('a waiting task keeps its wait and state; the wake only leaves an entry and is consumed', async () => {
    const h = await boot();
    const { id } = await toWaiting(h);
    await setWake(h, id, { at: h.iso(MIN), note: 'peek' });
    h.clock.advance(HOUR);
    expect(await fire(h, id)).toMatchObject({ ok: true });
    expect(await get(h, id)).toMatchObject({ state: 'waiting', wakeAt: null });
    expect((await h.c.thread({ taskId: id })).at(-1)).toMatchObject({ kind: 'system', text: 'woken: peek' });
  });

  it('a done task comes back with a fresh work step', async () => {
    const h = await boot();
    const id = await done(h);
    await setWake(h, id, { at: h.iso(MIN) });
    h.clock.advance(HOUR);
    expect(await fire(h, id)).toMatchObject({ ok: true });
    expect((await get(h, id)).nextStep).toMatchObject({ kind: 'work', by: 'dispatcher', text: 'Woken on schedule' });
  });

  it('find with wakeDue returns the due tasks earliest first', async () => {
    const h = await boot();
    const a = (await mk(h)).id;
    const b = (await mk(h)).id;
    const c = (await mk(h)).id;
    await setWake(h, a, { at: h.iso(3 * HOUR) });
    await setWake(h, b, { at: h.iso(HOUR) });
    await setWake(h, c, { at: h.iso(10 * HOUR) });
    h.clock.advance(4 * HOUR);
    expect((await h.c.find({ wakeDue: h.iso(), limit: 10, order: 'created_asc' })).map((t) => t.id)).toEqual([b, a]);
  });

  it('a stored wake survives a restart: a new ledger over the same storage fires it', async () => {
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
    await c1.setWake({ commandId: 'b', taskId: made.id, actor: 'user', at: new Date(clock.now().getTime() + HOUR).toISOString(), note: 'after restart' });
    clock.advance(2 * HOUR);
    const c2 = await open();
    const due = await c2.find({ wakeDue: clock.now().toISOString(), limit: 10, order: 'created_asc' });
    expect(due.map((t) => t.id)).toEqual([made.id]);
    const r = await c2.transition({ commandId: `wake:${made.id}:${due[0]!.wakeAt}`, taskId: made.id, event: 'wake', rev: due[0]!.rev, actor: 'dispatcher', evidence: { wakeAt: due[0]!.wakeAt } });
    expect(r).toMatchObject({ ok: true });
    expect((await c2.get({ id: made.id }))!.wakeAt).toBeNull();
  });
});
