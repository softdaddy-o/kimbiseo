import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage, TaskView } from '@kimbiseo/contracts';
import { TRACE_INPUT_SCHEMAS, nullLogger, parseTraceInputs, systemClock } from '@kimbiseo/contracts';
import { createTestStorage } from '@kimbiseo/sdk/testing';
import { createDispatcher } from '@kimbiseo/dispatcher';

// Round measurements (core 4.4): one window event per window, one event per slow round, one for a round that stopped.
// The time of a round comes from an injected timer and the clock is moved by hand, so every number below is exact.

let storage: Storage;
beforeEach(async () => {
  storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(async () => {
  await storage.close();
});

const T0 = Date.parse('2030-01-01T00:00:00.000Z');

function ready(over: Partial<TaskView> = {}): TaskView {
  return { id: 't1', rev: 1, state: 'ready', title: 'job', body: { prompt: 'job' }, lane: 'fast', tier: 'small', priority: 0, runId: null, nextRunAt: null, ack: 'auto', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), ...over } as TaskView;
}

async function boot(o: { tasks?: TaskView[]; schedules?: () => never[]; profiles?: Record<string, unknown>; windowMs?: number; slowMs?: number } = {}) {
  let wall = T0;
  let mono = 0;
  let lastMs = 0;
  const ledger = {
    registerArtifact: async () => ({ ok: true, id: 'a' }),
    transitions: async () => [],
    asks: async () => [],
    get: async () => null,
    find: async ({ states }: { states?: string[] }) => (o.tasks ?? []).filter((t) => !states || states.includes(t.state)),
    transition: async () => ({ ok: true, state: 'x', rev: 1, rule: 'x', replayed: false }),
  };
  const sessions = { active: async () => [], byTask: async () => [], get: async () => null, refresh: async () => ({ run: null }), start: async () => ({ ok: false, reason: 'x', run: null }), cancel: async () => ({ run: null }), reserveRun: async () => ({ run: null, created: false }) };
  const tokens = { record: async () => ({ ok: true }), reserve: async () => ({ allow: true, reservationId: 'r', account: null, reasonCode: 'ok' }), release: async () => ({ ok: true }) };
  const spend = { afterTick: 0 };
  const d = await createDispatcher({
    storage,
    ledger: ledger as never,
    sessions: sessions as never,
    tokens: tokens as never,
    providers: () => [{ id: 'fake', capabilities: { structuredOutput: 'none' } }] as never,
    profiles: o.profiles ?? { 'worker-small': { model: 'm', timeoutSec: 5, prefer: ['fake'] } },
    workDir: '/w',
    clock: { now: () => new Date(wall) },
    timer: () => mono,
    roundWindowMs: o.windowMs ?? 300_000,
    slowRoundMs: o.slowMs ?? 5000,
    schedules: (o.schedules ?? (() => [])) as never,
    afterTick: async () => {
      mono += spend.afterTick;
    },
  } as never);
  const events = async () => {
    const rows = await d.handlers.traceOutbox({ afterSeq: 0, limit: 1000 });
    return rows.filter((r) => r.name.startsWith('dispatcher.round'));
  };
  return {
    d,
    events,
    /** Runs one round that lasts `ms` in the afterTick step, starting `afterMs` after the previous round. */
    round: async (ms: number, afterMs = 30_000) => {
      wall += afterMs;
      mono += Math.max(0, afterMs - lastMs); // rounds start `afterMs` apart on the monotonic timer too
      lastMs = ms;
      spend.afterTick = ms;
      return d.tick();
    },
    advanceMono: (ms: number) => {
      mono += ms;
    },
    jumpWall: (ms: number) => {
      wall += ms;
    },
  };
}

describe('dispatcher.rounds.window', () => {
  it('is written when the window is over, with the percentiles, the largest gap, the steps and the counts, and it matches its schema', async () => {
    const h = await boot({ tasks: [ready()], profiles: {} }); // the ready task is skipped each round: no profile
    // rounds start at 30 s, 60 s, 150 s (a gap of 90 s), 180 s and 330 s; the window began with the first round, so the last one closes it
    for (const [ms, after] of [[100, 30_000], [200, 30_000], [300, 90_000], [400, 30_000]] as const) await h.round(ms, after);
    expect(await h.events()).toEqual([]); // still inside the window
    await h.round(1000, 150_000);
    const [w, ...more] = await h.events();
    expect(more).toEqual([]);
    expect(w).toEqual(expect.objectContaining({ name: 'dispatcher.rounds.window', component: 'dispatcher', kind: 'action', outcome: 'recorded' }));
    expect(parseTraceInputs('dispatcher.rounds.window', w!.inputs)).toEqual({ ok: true });
    expect(w!.inputs).toEqual(
      expect.objectContaining({
        windowStart: new Date(T0 + 30_000).toISOString(),
        windowMs: 301_000, // measured: from the first round start to the end of the round that closed it
        n: 5,
        p50Ms: 300,
        p95Ms: 1000,
        maxMs: 1000,
        maxGapMs: 150_000,
        started: 0,
        discarded: 0,
        skipped: { 'no-profile': 5 },
      }),
    );
    const stages = (w!.inputs as { stages: Record<string, { p95Ms: number; maxMs: number }> }).stages;
    expect(stages.afterTick).toEqual({ p95Ms: 1000, maxMs: 1000 });
    expect(stages.settle).toEqual({ p95Ms: 0, maxMs: 0 });
  });

  it('a change of the wall clock does not distort the largest gap or the window length', async () => {
    const h = await boot();
    await h.round(10, 30_000);
    h.jumpWall(86_400_000); // the system clock is set forward by a day
    await h.round(10, 30_000);
    await h.d.flushRoundWindow();
    const w = (await h.events()).find((e) => e.name === 'dispatcher.rounds.window')!;
    expect(w.inputs).toEqual(expect.objectContaining({ n: 2, maxGapMs: 30_000, windowMs: 30_010 }));
  });

  it('the skipped count is every skipped candidate, also when the event of the skip is written once per key', async () => {
    const h = await boot({ tasks: [ready()], profiles: {} });
    await h.round(10);
    await h.round(10);
    await h.d.flushRoundWindow();
    const w = (await h.events()).find((e) => e.name === 'dispatcher.rounds.window')!;
    expect(w.inputs).toEqual(expect.objectContaining({ skipped: { 'no-profile': 2 } }));
  });

  it('flushRoundWindow writes the open window at once (a clean stop), and a window with no rounds writes nothing', async () => {
    const h = await boot();
    await h.d.flushRoundWindow();
    expect(await h.events()).toEqual([]);
    await h.round(250);
    await h.d.flushRoundWindow();
    const evs = await h.events();
    expect(evs).toHaveLength(1);
    expect(evs[0]!.inputs).toEqual(expect.objectContaining({ n: 1, p95Ms: 250 }));
    await h.d.flushRoundWindow(); // nothing is left open
    expect(await h.events()).toHaveLength(1);
  });
});

describe('dispatcher.round.slow', () => {
  it('a round over the limit names the slow step: a fault in one step shows up in that step and no other', async () => {
    let injected = 0;
    const h = await boot({
      slowMs: 5000,
      schedules: (() => {
        h2.advanceMono(injected); // the schedule step takes `injected` ms
        return [];
      }) as never,
    });
    const h2 = h;
    await h.round(10); // a quick round writes nothing
    expect(await h.events()).toEqual([]);
    injected = 6000;
    await h.round(10);
    const slow = (await h.events()).filter((e) => e.name === 'dispatcher.round.slow');
    expect(slow).toHaveLength(1);
    expect(parseTraceInputs('dispatcher.round.slow', slow[0]!.inputs)).toEqual({ ok: true });
    expect(slow[0]!.inputs).toEqual(expect.objectContaining({ durationMs: 6010, slowRoundMs: 5000, started: 0, candidates: 0, stages: { settle: 0, tracker: 0, reconcile: 0, schedules: 6000, start: 0, afterTick: 10 } }));
    // The schedules step is split into its parts: here the cron part is the slow one.
    expect(slow[0]!.inputs).toEqual(expect.objectContaining({ scheduleParts: { cron: 6000, batch: 0, specGaps: 0 } }));
    expect(slow[0]!.durationMs).toBe(6010);
  });

  it('a slow-round row written before the schedule parts existed still parses', () => {
    const old = { durationMs: 6010, slowRoundMs: 5000, stages: { settle: 0, tracker: 0, reconcile: 0, schedules: 6000, start: 0, afterTick: 10 }, started: 0, candidates: 0 };
    expect(parseTraceInputs('dispatcher.round.slow', old)).toEqual({ ok: true });
  });
});

describe('dispatcher.round.discarded', () => {
  it('a round that throws is recorded with the step it stopped in, counted in the window, and still throws', async () => {
    let boom = false;
    const h = await boot({
      schedules: (() => {
        if (boom) throw new Error('schedule file unreadable');
        return [];
      }) as never,
    });
    await h.round(50);
    boom = true;
    await expect(h.round(50)).rejects.toThrow('schedule file unreadable');
    const bad = (await h.events()).filter((e) => e.name === 'dispatcher.round.discarded');
    expect(bad).toHaveLength(1);
    expect(bad[0]).toEqual(expect.objectContaining({ kind: 'failure', outcome: 'discarded', reason: 'round-threw' }));
    expect(bad[0]!.inputs).toEqual({ stage: 'schedules', limitMs: null, elapsedMs: 0 });
    expect(parseTraceInputs('dispatcher.round.discarded', bad[0]!.inputs)).toEqual({ ok: true });
    await h.d.flushRoundWindow();
    const w = (await h.events()).find((e) => e.name === 'dispatcher.rounds.window')!;
    expect(w.inputs).toEqual(expect.objectContaining({ n: 2, discarded: 1 }));
  });
});

describe('discarded rounds and the step times', () => {
  it('the steps a discarded round never reached are not recorded as zero times', async () => {
    let boom = false;
    const h = await boot({
      windowMs: 10_000_000, // one window holds all the rounds
      schedules: (() => {
        if (boom) throw new Error('schedule file unreadable');
        return [];
      }) as never,
    });
    await h.round(700); // one whole round: its last step took 700 ms
    boom = true;
    for (let i = 0; i < 20; i++) await expect(h.round(700)).rejects.toThrow();
    await h.d.flushRoundWindow();
    const w = (await h.events()).find((e) => e.name === 'dispatcher.rounds.window')!;
    // With a zero for every unreached step the p95 of the last step would be 0; only the one round that reached it counts.
    const stages = (w.inputs as { stages: Record<string, { p95Ms: number; maxMs: number }> }).stages;
    expect(stages.afterTick).toEqual({ p95Ms: 700, maxMs: 700 });
    expect(stages.start).toEqual({ p95Ms: 0, maxMs: 0 });
    expect(w.inputs).toEqual(expect.objectContaining({ n: 21, discarded: 20 }));
  });
});

describe('event volume', () => {
  it('a quiet day of rounds every 30 seconds writes one window event per 5 minutes and nothing else', async () => {
    const h = await boot();
    for (let i = 0; i < 2880; i++) await h.round(20); // 24 hours
    await h.d.flushRoundWindow();
    const evs = await h.events();
    expect(evs.filter((e) => e.name === 'dispatcher.rounds.window').length).toBeLessThanOrEqual(289);
    expect(evs.filter((e) => e.name !== 'dispatcher.rounds.window')).toEqual([]);
  }, 120_000);
});

describe('the input schemas', () => {
  it('refuse a window that lacks a step, and accept names that have no schema', () => {
    expect(parseTraceInputs('dispatcher.rounds.window', { windowStart: 'x' }).ok).toBe(false);
    expect(parseTraceInputs('dispatcher.run.applied', { anything: 1 })).toEqual({ ok: true });
    expect(Object.keys(TRACE_INPUT_SCHEMAS).sort()).toEqual(['dispatcher.round.discarded', 'dispatcher.round.slow', 'dispatcher.rounds.window', 'server.config.rejected', 'server.load.window', 'server.loop.blocked', 'server.started', 'server.watchdog.cap_reached', 'server.watchdog.killed', 'sessions.run.idle']);
  });
});
