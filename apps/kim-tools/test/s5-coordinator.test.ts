// The S5 row of the coordinator against the real ledger, the real tracker and the fake tracker plugin (core 4.14, M5 unit B1).
// Fault injection: the process stops after the intent row, after the mark and after the task; only the dispatcher's rounds
// bring the assignment to its end. After every point: zero orphan marks and zero double executions.
import { afterEach, describe, expect, it } from 'vitest';
import type { ContractClient, Storage, TrackerLookup } from '@kimbiseo/contracts';
import { ledgerContract, nullLogger, trackerContract } from '@kimbiseo/contracts';
import { createDispatcher } from '@kimbiseo/dispatcher';
import { evaluate, trackerInputOf } from '@kimbiseo/health';
import { createLedger } from '@kimbiseo/ledger';
import { createTracker } from '@kimbiseo/tracker';
import type { AssignStep } from '@kimbiseo/tracker';
import { client, createInprocTransport, createMemoryStorage, createTestRegistry, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';

const T0 = '2030-01-01T00:00:00.000Z';
const MIN = 60_000;
const G = MIN;

interface Issue {
  id: string;
  linkMark: string | null;
  liveSession: boolean;
  status: string;
  closed: string | null;
}
interface World {
  issues: Map<string, Issue>;
  down: boolean;
  addIssue(over?: Record<string, unknown>): { id: string };
  close(id: string): void;
}

const open: Storage[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

async function boot(o: { stopAt?: { step: AssignStep } | null; lookup?: (base: TrackerLookup) => TrackerLookup; onStep?: (step: AssignStep) => void } = {}) {
  const storage = await createMemoryStorage();
  open.push(storage);
  const clock = fixedClock(T0, 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
  const lt = createInprocTransport({ validateResponses: true });
  lt.mount(ledgerContract, ledger.handlers);
  const ledgerC = client(ledgerContract, lt);
  const registry = await createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/tracker-fake' }] });
  const base = registry.trackers;
  const world = (base.get('fake') as unknown as { world: World }).world;
  let armed = o.stopAt ?? null;
  const tracker = await createTracker({
    storage: storage.namespace('tracker'),
    ledger: ledgerC,
    plugins: o.lookup ? o.lookup(base) : base,
    clock,
    logger: nullLogger,
    unsafeTestAfterAssignStep: (step) => {
      o.onStep?.(step);
      if (armed && armed.step === step) throw new Error('process stopped');
    },
  });
  const tt = createInprocTransport({ validateResponses: true });
  tt.mount(trackerContract, tracker.handlers);
  const trackerC: ContractClient<typeof trackerContract> = client(trackerContract, tt);
  // The dispatcher has no runs here; only its coordinator matters. Sessions and tokens are never reached.
  const empty = { active: async () => [], get: async () => null, refresh: async () => ({ run: null }), byTask: async () => [], cancel: async () => ({ run: null }) };
  const dispatcher = await createDispatcher({
    storage: storage.namespace('dispatcher'),
    ledger: ledgerC,
    sessions: empty as never,
    tokens: { release: async () => ({ ok: true }), record: async () => ({ ok: true }) } as never,
    tracker: trackerC,
    providers: () => [],
    profiles: {},
    workDir: '/w',
    clock,
    graceMs: G,
    acceptNew: () => false,
  });
  return {
    world,
    clock,
    ledger: ledgerC,
    tracker: trackerC,
    dispatcher,
    disarm: () => {
      armed = null;
    },
    take: (externalId: string, commandId = 'take:1') => trackerC.assign({ commandId, tracker: 'fake', externalId, via: `cli:${commandId}` }),
  };
}
type H = Awaited<ReturnType<typeof boot>>;

/** A link mark on an issue must belong to a link or to an assignment that is still being finished. Anything else is an orphan mark. */
async function orphanMarks(h: H): Promise<string[]> {
  const links = await h.tracker.links({});
  const open = await h.tracker.assignments({ state: 'assigning' });
  const orphans: string[] = [];
  for (const issue of h.world.issues.values()) {
    if (issue.linkMark === null) continue;
    const owned = links.some((l) => l.externalId === issue.id && l.mark === issue.linkMark) || open.some((a) => a.externalId === issue.id && a.commandId === issue.linkMark);
    if (!owned) orphans.push(issue.id);
  }
  return orphans;
}

/** The same issue must not run in both systems: an issue with a live session of the other system has no live task here. */
async function doubleExecutions(h: H): Promise<string[]> {
  const tasks = await h.ledger.find({ limit: 100 });
  const doubles: string[] = [];
  for (const issue of h.world.issues.values()) {
    if (!issue.liveSession) continue;
    const mine = tasks.filter((t) => (t.body as { source?: { externalId?: string } } | null)?.source?.externalId === issue.id && t.state !== 'done' && t.state !== 'held');
    if (mine.length > 0) doubles.push(issue.id);
  }
  return doubles;
}

describe('S5 row: fault injection, only the dispatcher round finishes the assignment', () => {
  for (const step of ['intent', 'mark', 'create'] as const) {
    it(`stopped after ${step}: nothing before G, then one round finishes it (one task, one link, the mark kept), and a repeat changes nothing`, async () => {
      const h = await boot({ stopAt: { step } });
      const issue = h.world.addIssue();
      await expect(h.take(issue.id)).rejects.toThrow(/stopped/);
      h.disarm();
      expect(await orphanMarks(h)).toEqual([]);

      // before G the row is only counted
      h.clock.advance(G - 1000);
      await h.dispatcher.tick();
      expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'assigning' })]);
      expect(await h.ledger.find({ limit: 10 })).toHaveLength(step === 'create' ? 1 : 0);
      const s = await h.dispatcher.handlers.status({});
      expect(s.inconsistencies).toEqual([expect.objectContaining({ row: 'S5-unfinished', taskId: null, assignmentId: 'take:1' })]);
      expect(await orphanMarks(h)).toEqual([]);

      // at G the coordinator sends the same assign again
      h.clock.advance(2000);
      await h.dispatcher.tick();
      expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'done' })]);
      const tasks = await h.ledger.find({ limit: 10 });
      expect(tasks).toHaveLength(1);
      expect(await h.tracker.links({})).toEqual([expect.objectContaining({ taskId: tasks[0]?.id, mark: 'take:1' })]);
      expect(h.world.issues.get(issue.id)?.linkMark).toBe('take:1');
      expect(await orphanMarks(h)).toEqual([]);
      await h.dispatcher.tick(); // the status lists what the last round found, so one more round shows the settled state
    expect((await h.dispatcher.handlers.status({})).inconsistencies).toEqual([]);

      await h.dispatcher.tick();
      await h.take(issue.id);
      expect(await h.ledger.find({ limit: 10 })).toHaveLength(1);
      expect(await h.tracker.links({})).toHaveLength(1);
    });
  }

  it('stopped after the mark, and the issue was closed meanwhile: the round removes the mark and cancels the intent (zero orphan marks, no task)', async () => {
    const h = await boot({ stopAt: { step: 'mark' } });
    const issue = h.world.addIssue();
    await expect(h.take(issue.id)).rejects.toThrow(/stopped/);
    h.disarm();
    expect(h.world.issues.get(issue.id)?.linkMark).toBe('take:1');
    h.world.close(issue.id);
    h.clock.advance(G);
    await h.dispatcher.tick();
    expect(h.world.issues.get(issue.id)?.linkMark).toBeNull();
    expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'cancelled' })]);
    expect(await h.ledger.find({ limit: 10 })).toEqual([]);
    expect(await orphanMarks(h)).toEqual([]);
    await h.dispatcher.tick(); // the status lists what the last round found, so one more round shows the settled state
    expect((await h.dispatcher.handlers.status({})).inconsistencies).toEqual([]);
  });

  it('stopped after the intent, and a session of the other system started meanwhile: no mark, no task, so the issue runs in one system only', async () => {
    const h = await boot({ stopAt: { step: 'intent' } });
    const issue = h.world.addIssue();
    await expect(h.take(issue.id)).rejects.toThrow(/stopped/);
    h.disarm();
    h.world.issues.get(issue.id)!.liveSession = true;
    h.clock.advance(G);
    await h.dispatcher.tick();
    expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'cancelled' })]);
    expect(h.world.issues.get(issue.id)?.linkMark).toBeNull();
    expect(await h.ledger.find({ limit: 10 })).toEqual([]);
    expect(await doubleExecutions(h)).toEqual([]);
    expect(await orphanMarks(h)).toEqual([]);
  });

  it('a session of the other system that starts between the check and the mark makes the conditional mark refuse: never both', async () => {
    let world: World | null = null;
    const h = await boot({
      onStep: (step) => {
        // The other system wins the race right after our intent row is written.
        if (step === 'intent' && world) world.issues.get('EXT-1')!.liveSession = true;
      },
    });
    world = h.world;
    const issue = h.world.addIssue({ id: 'EXT-1' });
    const r = await h.take(issue.id);
    expect(r.ok).toBe(false);
    expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'cancelled' })]);
    expect(await h.ledger.find({ limit: 10 })).toEqual([]);
    expect(await doubleExecutions(h)).toEqual([]);
    expect(await orphanMarks(h)).toEqual([]);
  });

  it('the plugin is down while the row is continued: the row stays, the age grows, and the next round after recovery finishes it', async () => {
    const h = await boot({ stopAt: { step: 'intent' } });
    const issue = h.world.addIssue();
    await expect(h.take(issue.id)).rejects.toThrow(/stopped/);
    h.disarm();
    h.world.down = true;
    h.clock.advance(5 * MIN);
    await h.dispatcher.tick();
    expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'assigning' })]);
    const s = await h.dispatcher.handlers.status({});
    expect(s.inconsistencies).toEqual([expect.objectContaining({ row: 'S5-unfinished', ageSec: 300 })]);
    expect(await orphanMarks(h)).toEqual([]);
    h.world.down = false;
    await h.dispatcher.tick();
    expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'done' })]);
    expect(await h.ledger.find({ limit: 10 })).toHaveLength(1);
    expect(await orphanMarks(h)).toEqual([]);
  });

});

describe('a missing plugin is its own signal, not lag', () => {
  const signals = async (h: H, now: Date) => {
    const status = await h.tracker.status({});
    const links = await h.tracker.links({});
    const report = evaluate({ inputs: { now, tracker: trackerInputOf(status, links) } });
    const by = (id: string) => report.modules.tracker!.signals.find((s) => s.id === id)!;
    return { lag: by('tracker.sync_lag'), missing: by('tracker.plugin_missing') };
  };

  it('with the plugin off, tracker.plugin_missing is yellow and names the tracker while sync_lag stays green; both are green again after recovery', async () => {
    let off = false;
    const h = await boot({ lookup: (base) => ({ get: (id) => (off ? undefined : base.get(id)), list: () => base.list() }) });
    const issue = h.world.addIssue();
    expect((await h.take(issue.id)).ok).toBe(true);
    await h.dispatcher.tick();
    const green = await signals(h, new Date(Date.parse(T0)));
    expect([green.lag.level, green.missing.level]).toEqual(['green', 'green']);

    off = true;
    h.clock.advance(MIN);
    await h.dispatcher.tick();
    h.clock.advance(3 * 60 * MIN);
    await h.dispatcher.tick();
    const now = new Date(Date.parse(T0) + 181 * MIN);
    const bad = await signals(h, now);
    expect(bad.missing.level).toBe('yellow');
    expect(bad.missing.reasons.some((r) => r.note?.startsWith('no plugin is configured for the tracker'))).toBe(true);
    expect(bad.lag.level).toBe('green'); // however long it lasts: it is not lag, and it never turns red
    // tasks keep running in KimBiseo meanwhile: the ledger is untouched by the missing plugin
    expect(await h.ledger.find({ limit: 10 })).toHaveLength(1);

    off = false;
    h.clock.advance(20 * MIN);
    await h.dispatcher.tick();
    await h.dispatcher.tick();
    const back = await signals(h, new Date(now.getTime() + 20 * MIN));
    expect([back.lag.level, back.missing.level]).toEqual(['green', 'green']);
  });
});

describe('release: the lag ends and a mark that could not be removed is removed later', () => {
  const lagOf = async (h: H) => {
    const status = await h.tracker.status({});
    const links = await h.tracker.links({});
    const report = evaluate({ inputs: { now: h.clock.now(), tracker: trackerInputOf(status, links) } });
    return { level: report.modules.tracker!.signals.find((x) => x.id === 'tracker.sync_lag')!.level, status };
  };
  function switchable() {
    const sw = { off: false };
    return { sw, lookup: (base: TrackerLookup): TrackerLookup => ({ get: (id) => (sw.off ? undefined : base.get(id)), list: () => base.list() }) };
  }

  it('a link without its plugin that is released leaves nothing behind: the signals are green and stay green after the plugin is back', async () => {
    const { sw, lookup } = switchable();
    const h = await boot({ lookup });
    const issue = h.world.addIssue();
    expect((await h.take(issue.id)).ok).toBe(true);
    await h.dispatcher.tick();
    sw.off = true;
    h.clock.advance(MIN);
    await h.dispatcher.tick();
    h.clock.advance(3 * 60 * MIN);
    await h.dispatcher.tick();
    // the plugin is missing: that is its own signal (a missing plugin is not lag), and releasing the link ends it
    expect((await h.tracker.status({})).missingPlugins).toHaveLength(1);
    sw.off = false;
    expect((await h.tracker.release({ commandId: 'release:1', tracker: 'fake', externalId: issue.id })).ok).toBe(true);
    const after = await lagOf(h);
    expect(after.level).toBe('green');
    expect(after.status).toEqual(expect.objectContaining({ maxLagSec: 0, reasons: [], missingPlugins: [], links: expect.objectContaining({ unlinked: 1, lagging: 0 }) }));
    h.clock.advance(3 * 60 * MIN);
    await h.dispatcher.tick();
    expect((await lagOf(h)).level).toBe('green');
  });

  it('released while the plugin is off (R5): unlinked and green at once, the mark is removed when the plugin is back, and the issue can be taken again', async () => {
    const { sw, lookup } = switchable();
    const h = await boot({ lookup });
    const issue = h.world.addIssue();
    expect((await h.take(issue.id)).ok).toBe(true);
    sw.off = true;
    h.clock.advance(MIN);
    await h.dispatcher.tick();
    h.clock.advance(30 * MIN);
    await h.dispatcher.tick();
    expect((await h.tracker.release({ commandId: 'release:1', tracker: 'fake', externalId: issue.id })).ok).toBe(true);
    expect((await lagOf(h)).level).toBe('green');
    expect(h.world.issues.get(issue.id)?.linkMark).toBe('take:1'); // still on the issue: it could not be removed
    expect(await h.tracker.links({})).toEqual([expect.objectContaining({ syncState: 'unlinked', mark: 'take:1' })]);

    // the plugin stays off: nothing changes and nothing is counted as lag
    h.clock.advance(3 * 60 * MIN);
    await h.dispatcher.tick();
    expect(h.world.issues.get(issue.id)?.linkMark).toBe('take:1');
    expect((await lagOf(h)).level).toBe('green');

    sw.off = false;
    await h.dispatcher.tick();
    expect(h.world.issues.get(issue.id)?.linkMark).toBeNull();
    expect(await h.tracker.links({})).toEqual([expect.objectContaining({ syncState: 'unlinked', mark: null })]);
    const again = await h.take(issue.id, 'take:2');
    expect(again.ok).toBe(false); // the old link row still exists: the way back is relink, never a second link
    expect(again.ok ? '' : again.reason).toMatch(/already linked/);
    expect((await h.tracker.relink({ commandId: 'relink:1', tracker: 'fake', externalId: issue.id })).ok).toBe(true);
    expect(h.world.issues.get(issue.id)?.linkMark).toBe('relink:1');
  });

  it('a failing mark removal of a released link backs off, never makes lag, and succeeds once the plugin answers', async () => {
    const { sw, lookup } = switchable();
    const h = await boot({ lookup });
    const issue = h.world.addIssue();
    expect((await h.take(issue.id)).ok).toBe(true);
    sw.off = true;
    expect((await h.tracker.release({ commandId: 'release:1', tracker: 'fake', externalId: issue.id })).ok).toBe(true);
    sw.off = false;
    h.world.down = true; // loaded, but the issue cannot be read
    await h.dispatcher.tick();
    expect(h.world.issues.get(issue.id)?.linkMark).toBe('take:1');
    const [row] = await h.tracker.links({});
    expect(row).toEqual(expect.objectContaining({ mark: 'take:1', attempts: 1, failingSince: null }));
    expect((await lagOf(h)).level).toBe('green');
    h.world.down = false;
    await h.dispatcher.tick(); // inside the back-off: not yet tried
    expect(h.world.issues.get(issue.id)?.linkMark).toBe('take:1');
    h.clock.advance(30 * MIN);
    await h.dispatcher.tick();
    expect(h.world.issues.get(issue.id)?.linkMark).toBeNull();
    expect(await h.tracker.links({})).toEqual([expect.objectContaining({ mark: null, attempts: 0 })]);
  });
});

describe('one writer for one commandId', () => {
  it('the coordinator resends the same assign while the first call is still inside a slow plugin call: the resend acts on nothing, and the row ends done once', async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = 0;
    const h = await boot({
      lookup: (base) => ({
        list: () => base.list(),
        get: (id) => {
          const p = base.get(id);
          if (!p) return p;
          return new Proxy(p, {
            get(target, key, recv) {
              const v = Reflect.get(target, key, recv);
              if (key !== 'mark' || typeof v !== 'function') return v;
              return async (...args: unknown[]) => {
                held += 1;
                await gate;
                return (v as (...a: unknown[]) => unknown).apply(target, args);
              };
            },
          });
        },
      }),
    });
    const issue = h.world.addIssue();
    const taking = h.take(issue.id);
    for (let i = 0; i < 50 && held === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(held).toBe(1); // the take call is inside the mark call
    h.clock.advance(G + 1000);
    h.world.close(issue.id); // the conditions would cancel the intent if a second writer looked now
    await h.dispatcher.tick();
    expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'assigning' })]);
    expect(held).toBe(1); // the resend did not reach the plugin
    const direct = await h.take(issue.id);
    expect(direct).toEqual({ ok: false, reason: 'this assignment is in progress' });
    h.world.issues.get(issue.id)!.closed = null;
    release!();
    const r = await taking;
    expect(r.ok).toBe(true);
    expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'done', reason: null })]);
    expect(await h.ledger.find({ limit: 10 })).toHaveLength(1);
    expect(await h.tracker.links({})).toHaveLength(1);
    expect(await orphanMarks(h)).toEqual([]);
  });
});

