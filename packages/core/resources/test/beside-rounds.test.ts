// The resources are checked beside the rounds (#2308, grant-decisions.md 9.4): a round starts checks, never waits for one, and decides from the last results by their age.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LeaseView, LivenessReading, ResourceObservation } from '@kimbiseo/contracts';
import { PROBE_AGE, PROBE_FORGET_MS, PROBE_PAUSE } from '../src/probe.js';
import type { Booted } from './helpers.js';
import { ask, boot, cid, def, sync } from './helpers.js';

const open: Array<Booted & { woken: () => number }> = [];
const make = async (o: Parameters<typeof boot>[0] = {}) => {
  let n = 0;
  const b = await boot({ ...o, options: { besideRounds: { onResult: () => n++ }, ...o.options } });
  b.world.observed = [];
  b.world.hang = new Set();
  const w = Object.assign(b, { woken: () => n });
  open.push(w);
  return w;
};
afterEach(async () => {
  while (open.length) await open.pop()!.storage.close();
});

/** Lets the checks that can end do so. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
const round = async (b: Booted) => {
  const r = await b.c.sweep({});
  await settle();
  return r;
};
const get = async (b: Booted, id: string): Promise<LeaseView> => (await b.c.lease({ leaseId: id }))!;
const signal = async (b: Booted, name: string) => (await b.c.healthSignals({})).find((x) => x.name === name);
const external = async (b: Booted, key: string, resource: string, o: { etaMin?: number } = {}): Promise<LeaseView> =>
  (
    await b.c.request({
      commandId: cid(),
      requestKey: key,
      holder: { key: `session-${key}`, taskId: `task-${key}`, kind: 'external', runId: null },
      needs: [{ resource, mode: 'write' }],
      priority: 0,
      etaMin: o.etaMin ?? 5,
    })
  ).leases[0]!;
/** An answer that comes when the test says so. */
const later = (b: Booted, id: string) => {
  let give: (o: ResourceObservation) => void = () => undefined;
  b.world.obs.set(id, new Promise<ResourceObservation>((r) => (give = r)) as unknown as ResourceObservation);
  return (o: ResourceObservation) => {
    b.world.obs.set(id, o);
    give(o);
  };
};
/** Holds the next answer of a plugin back until `give`. */
const gateNextObserve = (plugin: { observe: () => Promise<ResourceObservation> }) => {
  const now = plugin.observe;
  let give!: () => void;
  const wait = new Promise<void>((r) => (give = r));
  plugin.observe = async () => {
    plugin.observe = now;
    await wait;
    return now();
  };
  return { give };
};
const pid = (n: number, bornAt: string) => ({ pid: n, bornAt });
const quiet = { idle: (b: Booted, n: number): ResourceObservation => ({ present: true, pids: [n], activity: [{ pid: n, bornAt: b.at(0), lastAt: b.at(0) }] }) };

describe('a round never waits for a check', () => {
  it('goes on while every check of three held resources and of a wanted one never ends, and starts each check once', async () => {
    const b = await make({ availability: true });
    const ids = ['m.a', 'm.b', 'm.c'];
    await sync(b, ...ids.map((i) => def(i)), def('m.d'));
    for (const i of ids) expect((await external(b, i, i, { etaMin: 1 })).state).toBe('granted');
    for (const i of [...ids, 'm.d']) b.world.hang!.add(i);
    b.world.observed!.length = 0;
    b.clock.advance(PROBE_AGE.endMs + 1);
    const w = await ask(b, 'w', 'm.d');
    const t = Date.now();
    for (let i = 0; i < 10; i++) {
      await round(b);
      b.clock.advance(PROBE_PAUSE.silentMaxMs);
    }
    expect(Date.now() - t).toBeLessThan(3000);
    expect([...b.world.observed!].sort()).toEqual([...ids, 'm.d']);
    // No grant is taken away and none is marked: what cannot be read ends nothing.
    for (const i of ids) expect((await b.c.leases({ requestKey: i }))[0]).toMatchObject({ state: 'granted', notices: [] });
    expect(await get(b, w.id)).toMatchObject({ state: 'requested', blockedReason: 'resource-lock', holdDetail: { cause: 'not-checked' } });
  });

  it('tells the host when a check ended that a decision waited for, and only then', async () => {
    const b = await make({ availability: true });
    await sync(b, def('held'), def('m'));
    await external(b, 'h', 'held');
    const before = b.woken();
    b.clock.advance(PROBE_PAUSE.normalMs);
    await round(b); // only a held resource is checked again: display, nobody waits
    expect(b.woken()).toBe(before);
    const answer = later(b, 'm');
    const w = await ask(b, 'w', 'm');
    expect(w.state).toBe('requested');
    expect(b.woken()).toBe(before);
    answer({ present: true, available: true });
    await settle();
    expect(b.woken()).toBe(before + 1);
    await round(b);
    expect((await get(b, w.id)).state).toBe('granted');
  });
});

describe('grants', () => {
  it('a machine whose answer needs nothing from outside this process is granted in the same pass, also to a run', async () => {
    const b = await make({ availability: true });
    await sync(b, def('pc'));
    expect((await ask(b, 'a', 'pc')).state).toBe('granted');
  });

  it('an old "available" waits for the next check, an old "not available" goes on holding, and neither changes the reason to and fro', async () => {
    const b = await make({ availability: true });
    await sync(b, def('up'), def('down'));
    b.world.obs.set('down', { present: false, available: false, busyReason: 'unreachable' });
    await external(b, 'first', 'up');
    const d = await ask(b, 'd', 'down');
    await settle();
    await round(b);
    expect(await get(b, d.id)).toMatchObject({ holdDetail: { cause: 'busy' } });
    b.world.hang!.add('up').add('down');
    b.clock.advance(PROBE_AGE.grantMs + 1);
    await b.c.release({ commandId: cid(), leaseId: (await b.c.leases({ requestKey: 'first' }))[0]!.id, reason: 'done', caller: { sessionId: 'session-first' }, contractProtection: 'free' });
    const u = await ask(b, 'u', 'up');
    await round(b);
    expect(await get(b, u.id)).toMatchObject({ state: 'requested', holdDetail: { cause: 'not-checked' } });
    expect(await get(b, d.id)).toMatchObject({ state: 'requested', holdDetail: { cause: 'busy' } });
    expect((await b.c.traceOutbox({ afterSeq: 0, limit: 1000 })).filter((r) => r.name === 'resources.lease.blocked' && r.leaseId === d.id)).toHaveLength(1);
  });

  it('a failed check is counted by one sweep, not again by every sweep that reads its result', async () => {
    const b = await make({ availability: true });
    await sync(b, def('m'), def('presence'), def('desk', { gatedBy: ['presence'] }));
    b.world.failing.add('presence');
    await ask(b, 'x', 'desk');
    await settle();
    expect((await round(b)).observeFailures).toBe(1);
    expect((await round(b)).observeFailures).toBe(0);
    b.clock.advance(PROBE_PAUSE.silentMaxMs);
    // The check is made again and fails again: one more, whichever of the two sweeps sees its end.
    expect((await round(b)).observeFailures + (await round(b)).observeFailures).toBe(1);
  });

  it('a check that failed grants as before, a gate that failed or is old does not', async () => {
    const b = await make({ availability: true });
    await sync(b, def('m'), def('presence'), def('desk', { gatedBy: ['presence'] }));
    b.world.failing.add('m');
    const m = await ask(b, 'm', 'm');
    await settle();
    await round(b);
    expect((await get(b, m.id)).state).toBe('granted');
    b.world.failing.add('presence');
    const x = await ask(b, 'x', 'desk');
    await settle();
    await round(b);
    expect(await get(b, x.id)).toMatchObject({ state: 'requested', blockedReason: 'presence-unknown' });
    b.world.failing.clear();
    b.clock.advance(PROBE_PAUSE.silentMaxMs);
    await round(b);
    await round(b);
    expect((await get(b, x.id)).state).toBe('granted');
  });

  it('an old "nobody is there" of the user presence does not grant', async () => {
    const b = await make({ availability: true });
    await sync(b, def('presence'), def('desk', { gatedBy: ['presence'] }));
    const first = await external(b, 'first', 'desk');
    expect(first.state).toBe('granted');
    b.world.hang!.add('presence');
    b.clock.advance(PROBE_AGE.grantMs + 1);
    await b.c.release({ commandId: cid(), leaseId: first.id, reason: 'done', caller: { sessionId: 'session-first' }, contractProtection: 'free' });
    const x = await ask(b, 'x', 'desk');
    await round(b);
    // The desk itself answers at once: only the result of its gate ran out, and that is a wait for a check, not a failure of the gate.
    expect(await get(b, x.id)).toMatchObject({ state: 'requested', blockedReason: 'resource-lock', holdDetail: { cause: 'not-checked' } });
  });

  it('an application, whose presence holds nothing back, needs one answer and then is granted at any age', async () => {
    const b = await make({ availability: false });
    await sync(b, def('editor', { capacity: 3 }));
    const answer = later(b, 'editor');
    const first = await ask(b, 'a', 'editor', { mode: 'read' });
    expect(first).toMatchObject({ state: 'requested', holdDetail: { cause: 'not-checked' } });
    answer({ present: false });
    await settle();
    await round(b);
    expect((await get(b, first.id)).state).toBe('granted');
    b.world.hang!.add('editor');
    b.clock.advance(20 * 60_000);
    const w = b.c.request({ commandId: cid(), requestKey: 'w', holder: { key: 'r', taskId: 't', kind: 'run', runId: null }, needs: [{ resource: 'editor', mode: 'write' }], priority: 0 });
    // Nobody asked for 20 minutes, so the answer was forgotten; while it is held it is asked for all the time and stays.
    expect((await w).leases[0]!.state).toBe('requested');
  });

  it('an application that is held keeps its answer, so the next one is granted while the check hangs', async () => {
    const b = await make({ availability: false });
    await sync(b, def('editor', { capacity: 3 }));
    await external(b, 'h', 'editor');
    b.world.hang!.add('editor');
    for (let i = 0; i < 6; i++) {
      b.clock.advance(PROBE_AGE.grantMs);
      await round(b);
    }
    expect((await ask(b, 'n', 'editor', { mode: 'write' })).state).toBe('granted');
  });

  it('a closed window reported by any plugin is known before the first grant and ages like an availability', async () => {
    const b = await make({ availability: false });
    await sync(b, def('shared', { capacity: 3 }));
    const answer = later(b, 'shared');
    const w = await ask(b, 'w', 'shared', { mode: 'write' });
    answer({ present: true, windowOpen: false });
    await settle();
    await round(b);
    expect(await get(b, w.id)).toMatchObject({ state: 'requested', blockedReason: 'window-closed' });
    b.world.obs.set('shared', { present: true, windowOpen: true });
    b.clock.advance(PROBE_PAUSE.normalMs);
    await round(b);
    b.world.hang!.add('shared');
    b.clock.advance(PROBE_AGE.grantMs + 1);
    const late = await ask(b, 'late', 'shared', { mode: 'write' });
    expect(late).toMatchObject({ state: 'requested', holdDetail: { cause: 'not-checked' } });
  });

  it('two machines whose checks take 12 s and began at different times have usable answers at once, and a request for both is granted', async () => {
    for (const offset of [3, 6, 9]) {
      const b = await make({ availability: true });
      await sync(b, def('m'), def('n'));
      const ends: Array<{ at: number; give: () => void }> = [];
      const slow = (id: string) => (b.world.slow ??= new Map()).set(id, () => new Promise<void>((give) => ends.push({ at: b.clock.now().getTime() + 12_000, give })));
      slow('m');
      slow('n');
      const second = async () => {
        b.clock.advance(1000);
        for (const e of ends.splice(0)) if (e.at <= b.clock.now().getTime()) e.give(); else ends.push(e);
        await settle();
      };
      await b.c.uncheckedFor({ resourceIds: ['m'] });
      for (let i = 0; i < offset; i++) await second();
      let ready = 0;
      let lost = 0;
      for (let i = 0; i < 90; i++) {
        if ((await b.c.uncheckedFor({ resourceIds: ['m', 'n'] })).waitingFor.length === 0) ready++;
        else if (ready > 0) lost++;
        await second();
      }
      expect(ready, `offset ${offset}`).toBeGreaterThan(60);
      expect(lost, `offset ${offset}`).toBe(0);
    }
  });

  it('no fact of an answer that is too old holds a request back under its own name: the request waits for the check', async () => {
    const facts: Array<Partial<ResourceObservation>> = [{ windowOpen: false }, { prepare: 'pending' }, { workspace: { revision: 1, head: 9 } } as Partial<ResourceObservation>, { free: { memGiB: 0, diskGiB: 0 } }];
    for (const fact of facts) {
      const b = await make({ availability: true });
      await sync(b, def('m', { minimum: { memGiB: 1, diskGiB: 1 } }));
      b.world.obs.set('m', { present: true, available: true, ...fact });
      const x = (
        await b.c.request({ commandId: cid(), requestKey: 'x', holder: { key: 'run-x', taskId: 't', kind: 'run', runId: 'x' }, needs: [{ resource: 'm', mode: 'write' }], ttlSec: 86_400, ...('workspace' in fact ? { reference: { type: 'head' as const } } : {}) })
      ).leases[0]!;
      await round(b);
      const held = (await get(b, x.id)).blockedReason;
      expect(held, JSON.stringify(fact)).not.toBe('resource-lock');
      b.world.hang!.add('m');
      b.clock.advance(PROBE_AGE.grantMs + 1);
      await round(b);
      expect(await get(b, x.id), JSON.stringify(fact)).toMatchObject({ state: 'requested', blockedReason: 'resource-lock', holdDetail: { cause: 'not-checked' } });
      expect((await b.c.uncheckedFor({ resourceIds: ['m'] })).waitingFor).toEqual(['m']);
    }
  });

  it('a request for a machine that is being checked and one that is busy says busy, in either order', async () => {
    for (const ids of [['m', 'n'], ['n', 'm']]) {
      const b = await make({ availability: true });
      await sync(b, def('m'), def('n'));
      b.world.hang!.add('m');
      b.world.obs.set('n', { present: true, available: false, busyReason: 'user-active' });
      const leases = (await b.c.request({ commandId: cid(), requestKey: 'x', holder: { key: 'run-x', taskId: 't', kind: 'run', runId: 'x' }, needs: ids.map((resource) => ({ resource, mode: 'exclusive' as const })), ttlSec: 86_400 })).leases;
      await round(b);
      await round(b);
      for (const l of leases) expect(await get(b, l.id), ids.join()).toMatchObject({ state: 'requested', blockedReason: 'resource-lock', holdDetail: { cause: 'busy' } });
    }
  });

  it('the same for a request whose other resource has no room left', async () => {
    for (const ids of [['m', 'n'], ['n', 'm']]) {
      const b = await make({ availability: true });
      await sync(b, def('m'), def('n', { capacity: 1 }));
      expect((await ask(b, 'first', 'n', { mode: 'write' })).state).toBe('granted');
      b.world.hang!.add('m');
      const leases = (await b.c.request({ commandId: cid(), requestKey: 'x', holder: { key: 'run-x', taskId: 't', kind: 'run', runId: 'x' }, needs: ids.map((resource) => ({ resource, mode: 'write' as const })), ttlSec: 86_400 })).leases;
      await round(b);
      for (const l of leases) expect(await get(b, l.id), ids.join()).toMatchObject({ state: 'requested', blockedReason: 'capacity' });
    }
  });

  it('a gate without a recent check does not hide what the machine itself says: its disk is full', async () => {
    const b = await make({ availability: true });
    await sync(b, def('gate'), def('m', { gatedBy: ['gate'], minimum: { memGiB: 1, diskGiB: 5 } }));
    b.world.obs.set('m', { present: true, available: true, free: { memGiB: 9, diskGiB: 1 } });
    b.world.hang!.add('gate');
    const x = await ask(b, 'x', 'm');
    await round(b);
    expect(await get(b, x.id)).toMatchObject({ state: 'requested', blockedReason: 'capacity-disk' });
    b.world.obs.set('m', { present: true, available: true, free: { memGiB: 9, diskGiB: 9 } });
    b.clock.advance(PROBE_PAUSE.normalMs);
    await round(b);
    await round(b);
    expect(await get(b, x.id)).toMatchObject({ state: 'requested', blockedReason: 'resource-lock', holdDetail: { cause: 'not-checked' } });
  });

  it('a missing check is not the reason while a lease stands in the way: the holder or a linked resource is', async () => {
    const late = async (b: Booted) => {
      b.world.hang!.add('m');
      b.clock.advance(PROBE_AGE.grantMs + 1);
      return ask(b, 'x', 'm');
    };
    const a = await make({ availability: true });
    await sync(a, def('m'));
    expect((await ask(a, 'first', 'm')).state).toBe('granted');
    expect(await late(a)).toMatchObject({ blockedReason: 'resource-lock', holdDetail: null });
    const b = await make({ availability: true });
    await sync(b, def('m', { exclusiveWith: ['n'] }), def('n'));
    expect((await ask(b, 'first', 'n')).state).toBe('granted');
    expect((await late(b)).holdDetail).toEqual({ cause: 'exclusive-with', with: 'n' });
  });

  it('a gate that says nothing a grant rests on does not age, and one that failed is not "too old" either', async () => {
    const b = await make({ availability: false });
    await sync(b, def('app'), def('desk', { gatedBy: ['app'], capacity: 3 }));
    await external(b, 'first', 'desk');
    b.world.hang!.add('app');
    b.clock.advance(PROBE_AGE.grantMs * 3);
    expect((await b.c.uncheckedFor({ resourceIds: ['desk'] })).waitingFor).toEqual([]);
    expect((await ask(b, 'x', 'desk', { mode: 'write' })).state).toBe('granted');
    const c = await make({ availability: true });
    await sync(c, def('presence'), def('desk', { gatedBy: ['presence'] }));
    c.world.failing.add('presence');
    const y = await ask(c, 'y', 'desk');
    await settle();
    c.world.hang!.add('presence');
    c.clock.advance(PROBE_AGE.grantMs + 1);
    await round(c);
    expect(await get(c, y.id)).toMatchObject({ state: 'requested', blockedReason: 'presence-unknown' });
  });

  it('before a run is made, a resource without a recent answer is named and checked; an answer of any kind lets the request decide', async () => {
    const b = await make({ availability: true });
    await sync(b, def('m'), def('presence'), def('desk', { gatedBy: ['presence'] }));
    const answer = later(b, 'm');
    const need = (...resourceIds: string[]) => b.c.uncheckedFor({ resourceIds }).then((r) => r.waitingFor);
    expect(await need('m', 'desk')).toEqual(['m']); // the others answer at once
    const woken = b.woken();
    answer({ present: true, available: true });
    await settle();
    expect(b.woken()).toBe(woken + 1);
    expect(await need('m')).toEqual([]);
    expect((await ask(b, 'run', 'm')).state).toBe('granted');
    b.world.hang!.add('m').add('presence');
    b.clock.advance(PROBE_AGE.grantMs - 1000);
    expect(await need('m', 'desk')).toEqual([]); // the same limit as the grant itself
    b.clock.advance(1001);
    expect([...(await need('m', 'desk'))].sort()).toEqual(['m', 'presence']); // the desk itself answers at once
    const c = await make({ availability: true });
    await sync(c, def('down'), def('broken'));
    c.world.obs.set('down', { present: false, available: false, busyReason: 'unreachable' });
    c.world.failing.add('broken');
    await c.c.uncheckedFor({ resourceIds: ['down', 'broken'] });
    await settle();
    c.world.hang!.add('down').add('broken');
    c.clock.advance(PROBE_AGE.grantMs + 1);
    expect((await c.c.uncheckedFor({ resourceIds: ['down', 'broken'] })).waitingFor).toEqual([]);
  });

  it('a session that asks gets its check made and its answer at once', async () => {
    const b = await make({ availability: true });
    await sync(b, def('m'));
    const answer = later(b, 'm');
    const asked = external(b, 'a', 'm');
    setTimeout(() => answer({ present: true, available: true }), 30);
    expect((await asked).state).toBe('granted');
  });
});

describe('what ends a lease or clears something', () => {
  const held = async (b: Booted, id = 'editor') => {
    const l = await external(b, 'h', id, { etaMin: 5 });
    await b.c.heartbeat({ leaseId: l.id, caller: { sessionId: 'session-h' } });
    await b.c.attribute({ commandId: cid(), leaseId: l.id, runId: null, host: null, processes: [pid(7, b.at(0))] });
    return l;
  };

  it('an overdue silent lease is reclaimed only from a recent check, never from an old or a failed one', async () => {
    const b = await make({ availability: false, options: { inactiveMin: 30 } });
    await sync(b, def('editor'));
    b.world.obs.set('editor', quiet.idle(b, 7));
    const l = await held(b);
    await round(b);
    b.world.hang!.add('editor');
    b.clock.advance(60 * 60_000);
    for (let i = 0; i < 3; i++) await round(b);
    expect((await get(b, l.id)).state).toBe('granted');

    const c = await make({ availability: false, options: { inactiveMin: 30 } });
    await sync(c, def('editor'));
    c.world.failing.add('editor');
    const f = await held(c);
    c.clock.advance(60 * 60_000);
    for (let i = 0; i < 3; i++) await round(c);
    expect((await get(c, f.id)).state).toBe('granted');
    c.world.failing.clear();
    c.world.obs.set('editor', quiet.idle(c, 7));
    c.clock.advance(PROBE_PAUSE.silentMaxMs);
    await round(c);
    await round(c);
    expect(await get(c, f.id)).toMatchObject({ state: 'released', endReason: 'inactive' });
  });

  it('the lease is judged at the start of the check, so a use just after it is never counted as silence', async () => {
    const b = await make({ availability: false, options: { inactiveMin: 30 } });
    await sync(b, def('editor'));
    // The last use the check saw is 29 min 30 s old at its start; by the next round, 40 s later, it would be more than 30 minutes.
    b.world.obs.set('editor', { present: true, pids: [7], activity: [{ pid: 7, bornAt: b.at(0), lastAt: b.at(60) }] });
    const l = await held(b);
    b.clock.advance(60_000 + 29.5 * 60_000);
    await round(b);
    b.world.hang!.add('editor');
    b.clock.advance(40_000);
    await round(b);
    expect((await get(b, l.id)).state).toBe('granted');
  });

  it('a person reclaims with a check that starts after the command, whatever the last one says', async () => {
    const b = await make({ availability: false, options: { inactiveMin: 30 } });
    await sync(b, def('editor'));
    b.world.obs.set('editor', quiet.idle(b, 7));
    const l = await held(b);
    b.clock.advance(60 * 60_000);
    b.world.obs.set('editor', { present: true, pids: [7], activity: [{ pid: 7, bornAt: b.at(0), lastAt: b.at(3599) }] });
    expect(await b.c.reclaim({ commandId: cid(), leaseId: l.id })).toMatchObject({ reclaimed: false, why: 'active' });
    b.world.obs.set('editor', quiet.idle(b, 7));
    b.clock.advance(1000);
    expect(await b.c.reclaim({ commandId: cid(), leaseId: l.id })).toMatchObject({ reclaimed: true });
  });

  it('a person who reclaims while the check does not answer gets no answer from an older one', async () => {
    const b = await make({ availability: false, options: { inactiveMin: 30 } });
    await sync(b, def('editor', { reclaimMode: 'warn' }));
    b.world.obs.set('editor', quiet.idle(b, 7));
    const l = await held(b);
    b.clock.advance(60 * 60_000);
    await round(b);
    await round(b);
    b.world.hang!.add('editor');
    b.clock.advance(PROBE_PAUSE.normalMs);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const asked = b.c.reclaim({ commandId: cid(), leaseId: l.id });
      await settle();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await asked).toMatchObject({ reclaimed: false, why: 'unknown' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a release works at once; without a usable check the recorded processes count as left over until a check from after the release finds them gone', async () => {
    const b = await make({ availability: false });
    await sync(b, def('editor'));
    b.world.obs.set('editor', { present: true, pids: [7] });
    const l = await held(b);
    await round(b);
    b.world.obs.set('editor', { present: false });
    b.world.hang!.add('editor');
    b.clock.advance(PROBE_AGE.endMs + 1);
    const t = Date.now();
    const r = await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done', caller: { sessionId: 'session-h' }, contractProtection: 'free' });
    expect(Date.now() - t).toBeLessThan(1000);
    expect(r.lease).toMatchObject({ state: 'released', leftover: { pids: [7] } });
    const next = await ask(b, 'n', 'editor');
    expect(next.state).toBe('requested');
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(1);
  });

  it('a changed process filter cannot clear an open leftover, even after a second edit', async () => {
    let missing = false;
    let alive = true;
    let unreadable = false;
    const b = await make({ options: { plugins: {
      get: (kind) => kind === 'fake' && missing ? undefined : {
        kind,
        observe: async (d) => {
          if (d.match?.['name'] !== 'original') return { present: false };
          if (unreadable) throw new Error('no reading');
          return alive ? { present: true, pids: [7] } : { present: false };
        },
      },
    } } });
    const edit = (name: string) => sync(b, def('editor', { plugin: name === 'original' ? 'fake' : 'replacement', match: { name } }));
    await edit('original');
    const l = await held(b);
    await round(b);
    await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done', caller: { sessionId: 'session-h' }, contractProtection: 'free' });
    await edit('changed');
    b.clock.advance(PROBE_PAUSE.normalMs);
    await round(b);
    const waiting = await external(b, 'next', 'editor');
    expect(waiting.state).toBe('requested');
    expect((await get(b, l.id)).leftover).toEqual({ pids: [7], at: expect.any(String) });
    await edit('again');
    unreadable = true;
    b.clock.advance(PROBE_PAUSE.normalMs);
    await round(b);
    await round(b);
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(1);
    expect((await get(b, waiting.id)).state).toBe('requested');
    unreadable = false;
    alive = false;
    missing = true;
    b.clock.advance(PROBE_PAUSE.silentMaxMs);
    await round(b);
    expect((await get(b, waiting.id)).state).toBe('requested');
    expect((await signal(b, 'resources.lease_leftover'))?.reason).toMatch(/editor since \d{4}-.*plugin "fake" is not loaded/);
    missing = false;
    b.clock.advance(PROBE_PAUSE.silentMaxMs);
    await round(b);
    await round(b);
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(0);
    expect((await get(b, waiting.id)).state).toBe('granted');
  });

  it('a good answer from before its plugin went away does not close a leftover', async () => {
    let missing = false;
    let alive = true;
    const plugin = { kind: 'fake', observe: async () => (alive ? { present: true, pids: [7] } : { present: false }) };
    const b = await make({ availability: false, options: { plugins: { get: () => (missing ? undefined : plugin) } } });
    await sync(b, def('editor'));
    const l = await held(b);
    await round(b);
    await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done', caller: { sessionId: 'session-h' }, contractProtection: 'free' });
    alive = false;
    b.clock.advance(PROBE_PAUSE.normalMs);
    // This round only asks. The answer "gone" comes after its decisions, and then the plugin goes away.
    const answer = gateNextObserve(plugin);
    await b.c.sweep({});
    answer.give();
    await settle();
    missing = true;
    await round(b);
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(1);
    missing = false;
    await round(b);
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(0);
  });

  it('a definition that is removed and comes back changed does not clear a leftover', async () => {
    let alive = true;
    const b = await make({ availability: false, options: { plugins: { get: () => ({
      kind: 'fake',
      observe: async (d) => (d.match?.['name'] === 'original' && alive ? { present: true, pids: [7] } : { present: false }),
    }) } } });
    await sync(b, def('editor', { match: { name: 'original' } }));
    const l = await held(b);
    await round(b);
    await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done', caller: { sessionId: 'session-h' }, contractProtection: 'free' });
    await sync(b, def('other', { match: { name: 'other' } }));
    await sync(b, def('editor', { match: { name: 'changed' } }), def('other', { match: { name: 'other' } }));
    for (let i = 0; i < 2; i++) {
      b.clock.advance(PROBE_PAUSE.normalMs);
      await round(b);
    }
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(1);
    alive = false;
    b.clock.advance(PROBE_PAUSE.normalMs);
    await round(b);
    await round(b);
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(0);
  });

  it('a plugin that never lists processes keeps no leftover once it reached the machine', async () => {
    const b = await make({ availability: false });
    await sync(b, def('editor'));
    b.world.obs.set('editor', { present: true, pids: [7] });
    const l = await held(b);
    await round(b);
    b.world.failing.add('editor');
    b.clock.advance(PROBE_AGE.endMs + 1);
    await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done', caller: { sessionId: 'session-h' }, contractProtection: 'free' });
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(1);
    b.world.failing.clear();
    b.world.obs.set('editor', { present: true });
    b.clock.advance(PROBE_PAUSE.silentMaxMs);
    await round(b);
    await round(b);
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(0);
  });

  it('a check from before the release does not clear a leftover, the next one does', async () => {
    const b = await make({ availability: false });
    await sync(b, def('editor'));
    b.world.failing.add('editor');
    const l = await held(b);
    await round(b);
    await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done', caller: { sessionId: 'session-h' }, contractProtection: 'free' });
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(1);
    b.world.failing.clear();
    b.world.obs.set('editor', { present: false });
    b.clock.advance(PROBE_PAUSE.silentMaxMs);
    await round(b);
    await round(b);
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(0);
  });

  it('a good check from before the end of the lease says nothing about a process that started after it', async () => {
    const b = await make({ availability: false });
    await sync(b, def('editor'));
    b.world.obs.set('editor', { present: false });
    const l = await external(b, 'h', 'editor');
    await round(b);
    b.clock.advance(2000);
    await b.c.attribute({ commandId: cid(), leaseId: l.id, runId: null, host: null, processes: [pid(9, b.at(1))] });
    const r = await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done', caller: { sessionId: 'session-h' }, contractProtection: 'free' });
    expect(r.lease).toMatchObject({ leftover: { pids: [9] } });
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(1);
  });

  it('a process that ran before the check and was registered after it is judged by the list of that check: left over when listed, gone when not', async () => {
    const b = await make({ availability: false });
    await sync(b, def('editor'));
    b.world.obs.set('editor', { present: true, pids: [7, 8] });
    const l = await external(b, 'h', 'editor');
    b.clock.advance(PROBE_PAUSE.normalMs);
    await round(b);
    b.clock.advance(2000);
    await b.c.attribute({ commandId: cid(), leaseId: l.id, runId: null, host: null, processes: [pid(8, b.at(-60)), pid(9, b.at(-60))] });
    const r = await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done', caller: { sessionId: 'session-h' }, contractProtection: 'free' });
    expect(r.lease).toMatchObject({ leftover: { pids: [8] } });
  });

  it('a machine that cannot be reached clears no leftover', async () => {
    const b = await make({ availability: true });
    await sync(b, def('m'));
    const l = await held(b, 'm');
    b.world.obs.set('m', { present: false, available: false, busyReason: 'unreachable' });
    b.clock.advance(PROBE_PAUSE.normalMs);
    await round(b);
    await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done', caller: { sessionId: 'session-h' }, contractProtection: 'free' });
    for (let i = 0; i < 3; i++) {
      b.clock.advance(PROBE_PAUSE.silentMaxMs);
      await round(b);
    }
    expect((await signal(b, 'resources.lease_leftover'))?.value).toBe(1);
  });

  it('an overdue directive waits for the check that is on its way before a person is asked, and not longer than a check may take', async () => {
    for (const answers of [true, false]) {
      const b = await make({ availability: false });
      await sync(b, def('editor'));
      await held(b);
      await round(b);
      await b.c.directRelease({ commandId: cid(), resourceId: 'editor', reason: 'wanted', leaseId: null });
      b.clock.advance(Date.parse((await b.c.directives({}))[0]!.ackBy as string) - b.clock.now().getTime() + 1);
      const answer = later(b, 'editor');
      await round(b);
      expect((await b.c.directives({}))[0]!.state).toBe('requested');
      if (answers) {
        answer({ present: false });
        await settle();
        await round(b);
        expect((await b.c.directives({}))[0]!.state).toBe('done');
      } else {
        b.clock.advance(PROBE_AGE.endMs);
        await round(b);
        expect((await b.c.directives({}))[0]!.state).toBe('escalated');
      }
    }
  });

  it('a directive closes from a check that began after it was opened, not from one before', async () => {
    const b = await make({ availability: false });
    await sync(b, def('editor'));
    b.world.obs.set('editor', { present: false });
    await held(b);
    await round(b);
    b.clock.advance(1000);
    await b.c.directRelease({ commandId: cid(), resourceId: 'editor', reason: 'wanted', leaseId: null });
    await round(b); // the last check is one second older than the directive, and the next one is not due
    expect((await b.c.directives({}))[0]!.state).toBe('requested');
    b.clock.advance(PROBE_PAUSE.normalMs);
    await round(b);
    await round(b);
    expect((await b.c.directives({}))[0]!.state).toBe('done');
  });
});

describe('a result answers only the question it was made for', () => {
  const idle: LivenessReading = { process: 'absent', useReadable: false, lastUseAt: null, signals: [] };

  it('a liveness reading made for another process record ends nothing', async () => {
    const b = await make({ availability: false, liveness: true, options: { inactiveMin: 30 } });
    await sync(b, def('editor', { reclaimMode: 'warn' }));
    const asked: number[][] = [];
    b.world.liveness = async (pids) => (asked.push(pids), pids.includes(8) ? { process: 'present', useReadable: true, lastUseAt: new Date(b.clock.now()).toISOString(), signals: [] } : idle);
    const l = await external(b, 'h', 'editor', { etaMin: 5 });
    await b.c.attribute({ commandId: cid(), leaseId: l.id, runId: null, host: null, processes: [pid(7, b.at(0))] });
    b.clock.advance(60 * 60_000);
    await round(b);
    expect(asked).toEqual([[7]]);
    // An editor that ran all the time is put into the record: the reading "7 is gone" says nothing about it.
    await b.c.attribute({ commandId: cid(), leaseId: l.id, runId: null, host: null, processes: [pid(8, b.at(0))] });
    await b.c.syncDefs({ commandId: cid(), defs: [def('editor', { reclaimMode: 'on' })] });
    await round(b);
    await round(b);
    expect((await get(b, l.id)).state).toBe('granted');
    expect(asked.at(-1)).toEqual([8]);
  });

  it('the record that changed while the check of the sweep ran is not judged by that check', async () => {
    const b = await boot({ availability: false, liveness: true, options: { inactiveMin: 30 } });
    open.push(Object.assign(b, { woken: () => 0 }));
    await sync(b, def('editor'));
    let give: (r: LivenessReading) => void = () => undefined;
    b.world.liveness = () => new Promise((r) => (give = r));
    const l = await external(b, 'h', 'editor', { etaMin: 5 });
    b.clock.advance(60 * 60_000);
    const swept = b.c.sweep({});
    await settle();
    await b.c.attribute({ commandId: cid(), leaseId: l.id, runId: null, host: null, processes: [pid(8, b.at(0))] });
    give(idle);
    await swept;
    expect((await get(b, l.id)).state).toBe('granted');
  });

  it('a process registered while a release reads the resource is in the record of what is left over', async () => {
    const b = await boot({ availability: false });
    open.push(Object.assign(b, { woken: () => 0 }));
    await sync(b, def('editor'));
    const l = await external(b, 'h', 'editor');
    const answer = later(b, 'editor');
    const released = b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done', caller: { sessionId: 'session-h' }, contractProtection: 'free' });
    await settle();
    await b.c.attribute({ commandId: cid(), leaseId: l.id, runId: null, host: null, processes: [pid(9, b.at(0))] });
    answer({ present: true, pids: [9] });
    expect((await released).lease).toMatchObject({ leftover: { pids: [9] } });
  });

  it('a definition that changed while its check ran is not granted by that check', async () => {
    const b = await boot({ availability: true });
    open.push(Object.assign(b, { woken: () => 0 }));
    await sync(b, def('m'));
    const answer = later(b, 'm');
    const asked = ask(b, 'a', 'm');
    await settle();
    await sync(b, def('m', { options: { host: 'another' } }));
    answer({ present: true, available: true });
    expect((await asked).state).toBe('requested');
    await b.c.sweep({});
    expect((await b.c.leases({ requestKey: 'a' }))[0]!.state).toBe('granted');
  });

  it('a gate that changed or was switched off while its check ran does not let a request through', async () => {
    for (const changed of [def('presence', { options: { idle: 5 } }), def('presence', { enabled: false })]) {
      const b = await boot({ availability: true });
      open.push(Object.assign(b, { woken: () => 0 }));
      const desk = def('desk', { gatedBy: ['presence'] });
      await sync(b, def('presence'), desk);
      const answer = later(b, 'presence');
      const asked = ask(b, 'x', 'desk');
      await settle();
      await sync(b, changed, desk);
      answer({ present: true, available: true });
      expect(await asked).toMatchObject({ state: 'requested', ...(changed.enabled ? { holdDetail: { cause: 'not-checked' } } : { blockedReason: 'presence-unknown' }) });
    }
  });

  it('a check that ran into its time limit is a failure and grants, however long ago it began', async () => {
    const b = await make({ availability: true, options: { observeTimeoutMs: 40 } });
    await sync(b, def('m'));
    b.world.hang!.add('m');
    const w = await ask(b, 'w', 'm');
    expect(w.state).toBe('requested');
    b.clock.advance(PROBE_AGE.endMs);
    await new Promise((r) => setTimeout(r, 100));
    await round(b);
    expect((await get(b, w.id)).state).toBe('granted');
  });
});

describe('what a person sees', () => {
  it('the time shown is the start of the check, also when it is old', async () => {
    const b = await make({ availability: true });
    await sync(b, def('m'));
    await external(b, 'a', 'm');
    b.world.hang!.add('m');
    b.clock.advance(90_000);
    await round(b);
    expect((await b.c.resources({})).find((r) => r.id === 'm')).toMatchObject({ present: true, observedAt: b.at(0) });
  });

  it('after ten minutes without a good check the health signal names the resource, and it is quiet again after a good one', async () => {
    const b = await make({ availability: true });
    await sync(b, def('m'), def('ok'));
    await external(b, 'a', 'm');
    await external(b, 'b', 'ok');
    b.world.failing.add('m');
    for (let i = 0; i < 61; i++) {
      expect(await signal(b, 'resources.check_unread')).toMatchObject({ level: 'ok', value: 0 });
      b.clock.advance(PROBE_PAUSE.normalMs);
      await round(b);
      if (i === 59) break;
    }
    expect(await signal(b, 'resources.check_unread')).toMatchObject({ level: 'warn', value: 1, reason: expect.stringMatching(/: m$/) });
    b.world.failing.clear();
    b.clock.advance(PROBE_PAUSE.silentMaxMs);
    await round(b);
    expect((await signal(b, 'resources.check_unread'))?.value).toBe(0);
    expect(PROBE_FORGET_MS).toBeGreaterThan(PROBE_PAUSE.silentMaxMs);
  });

  it('a changed definition is not judged by a check of the old one', async () => {
    const b = await make({ availability: true });
    await sync(b, def('m'));
    await external(b, 'a', 'm');
    b.world.hang!.add('m');
    await sync(b, def('m', { capacity: 2 }));
    const w = await ask(b, 'w', 'm', { mode: 'read' });
    expect(w).toMatchObject({ state: 'requested' });
  });
});
