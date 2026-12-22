import { describe, expect, it } from 'vitest';
import { ROUND_STAGES, TRACE_COMPONENT, TRACE_INPUT_SCHEMAS, TRACE_NAMES, TraceInputSchema, parseTraceInputs, percentileOf, traceContract } from '@kimbiseo/contracts';

describe('trace event names for the observation', () => {
  it('the auditor component id is accepted, and an unknown component is still refused', () => {
    expect(TRACE_COMPONENT.test('auditor')).toBe(true);
    expect(TRACE_COMPONENT.test('auditors')).toBe(false);
    expect(TRACE_COMPONENT.test('plugin:x')).toBe(true);
  });

  it('has the dispatcher, session and server names, each once, and the input of each is accepted as a trace input', () => {
    const added = ['dispatcher.rounds.window', 'dispatcher.round.slow', 'dispatcher.round.discarded', 'sessions.run.idle', 'server.load.window', 'server.loop.blocked', 'server.started', 'server.watchdog.killed', 'server.watchdog.cap_reached'];
    for (const name of added) {
      expect(TRACE_NAMES.filter((n) => n === name)).toHaveLength(1);
      const component = name.split('.')[0]!;
      expect(TraceInputSchema.safeParse({ component, kind: 'action', name, actor: 'x' }).success).toBe(true);
    }
    expect(new Set(TRACE_NAMES).size).toBe(TRACE_NAMES.length);
  });

  it('the dispatcher step list is the one the round timer uses', () => {
    expect([...ROUND_STAGES]).toEqual(['settle', 'tracker', 'reconcile', 'schedules', 'start', 'afterTick']);
  });

  it('the trace query can filter by name and by time', () => {
    const q = traceContract.queries.query.req.parse({ name: 'server.started', since: '2030-01-01T00:00:00.000Z' });
    expect(q).toEqual(expect.objectContaining({ name: 'server.started', since: '2030-01-01T00:00:00.000Z', limit: 1000 }));
  });

  it('percentileOf is the nearest rank', () => {
    expect(percentileOf([], 95)).toBeNull();
    expect(percentileOf([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentileOf([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
  });

  it('percentileOf at 0 or below gives the smallest value, at 100 or above the largest, and one value is every percentile', () => {
    expect(percentileOf([3, 1, 2], 0)).toBe(1);
    expect(percentileOf([3, 1, 2], -10)).toBe(1);
    expect(percentileOf([3, 1, 2], 100)).toBe(3);
    expect(percentileOf([3, 1, 2], 250)).toBe(3);
    for (const p of [-5, 0, 1, 50, 100, 120]) expect(percentileOf([7], p)).toBe(7);
  });
});

const stage = { p95Ms: 1, maxMs: 2 };
const stageMs = { settle: 1, tracker: 1, reconcile: 1, schedules: 1, start: 1, afterTick: 1 };
/** One valid `inputs` for each name that has a schema. */
const VALID: Record<keyof typeof TRACE_INPUT_SCHEMAS, Record<string, unknown>> = {
  'dispatcher.rounds.window': {
    windowStart: '2030-01-01T00:00:00.000Z',
    windowMs: 300000,
    n: 3,
    p50Ms: 1,
    p95Ms: 2,
    maxMs: 3,
    maxGapMs: 30000,
    stages: { settle: stage, tracker: stage, reconcile: stage, schedules: stage, start: stage, afterTick: stage },
    skipped: { 'no-profile': 2 },
    started: 0,
    discarded: 0,
  },
  'dispatcher.round.slow': { durationMs: 6000, slowRoundMs: 5000, stages: stageMs, started: 0, candidates: null },
  'dispatcher.round.discarded': { stage: 'schedules', limitMs: null, elapsedMs: 10 },
  'sessions.run.idle': { sinceOutputMs: 700000, lastEvent: 'assistant', idleAfterMs: 600000 },
  'server.load.window': {
    windowStart: '2030-01-01T00:00:00.000Z',
    windowMs: 300000,
    samples: 60,
    cpuPct: { p95: 40, max: 80 },
    procCpuPct: 3,
    rssMb: 200,
    loopLagMs: { p95: 5, max: 20 },
    diskQueue: null,
    headlessRuns: 1,
    tokenRatePct: null,
  },
  'server.config.rejected': { file: 'config/media.json', problem: 'capBytes: expected number' },
  'server.loop.blocked': { lagMs: 60000, blockedLoopMs: 2000, inRound: true, roundMs: 61000 },
  'server.started': { previousExit: 'clean', downMs: 1000, pid: 123 },
  'server.watchdog.killed': { reason: 'no-heartbeat', silentMs: 120000, restartCount: 1 },
  'server.watchdog.cap_reached': { restartCount: 3, windowMs: 3600000 },
};
/** One change that makes each valid input invalid. */
const BROKEN: Record<keyof typeof TRACE_INPUT_SCHEMAS, Record<string, unknown>> = {
  'dispatcher.rounds.window': { ...VALID['dispatcher.rounds.window'], n: 1.5 },
  'dispatcher.round.slow': { ...VALID['dispatcher.round.slow'], stages: { settle: 1 } },
  'dispatcher.round.discarded': { ...VALID['dispatcher.round.discarded'], stage: 'warp' },
  'sessions.run.idle': { sinceOutputMs: 'long', lastEvent: 'x', idleAfterMs: 1 },
  'server.load.window': { ...VALID['server.load.window'], loopLagMs: { p95: 1 } },
  'server.config.rejected': { file: 'config/media.json' },
  'server.loop.blocked': { ...VALID['server.loop.blocked'], inRound: 'yes' },
  'server.started': { ...VALID['server.started'], previousExit: 'sleeping' },
  'server.watchdog.killed': { reason: 'x', silentMs: 1 },
  'server.watchdog.cap_reached': { restartCount: 'three', windowMs: 1 },
};

describe('the input schema of each measurement event', () => {
  const names = Object.keys(TRACE_INPUT_SCHEMAS) as Array<keyof typeof TRACE_INPUT_SCHEMAS>;
  it('every schema has a valid and a broken example, and every named schema is a trace name', () => {
    expect(Object.keys(VALID).sort()).toEqual([...names].sort());
    expect(Object.keys(BROKEN).sort()).toEqual([...names].sort());
    for (const n of names) expect((TRACE_NAMES as readonly string[]).includes(n)).toBe(true);
  });
  for (const name of ['dispatcher.rounds.window', 'dispatcher.round.slow', 'dispatcher.round.discarded', 'sessions.run.idle', 'server.load.window', 'server.loop.blocked', 'server.started', 'server.watchdog.killed', 'server.watchdog.cap_reached'] as const) {
    it(`${name}: a valid input passes and a broken one is refused with the field named`, () => {
      expect(parseTraceInputs(name, VALID[name])).toEqual({ ok: true });
      const bad = parseTraceInputs(name, BROKEN[name]);
      expect(bad.ok).toBe(false);
      expect(bad.ok ? '' : bad.problems).not.toMatch(/^:/);
    });
  }
  it('a value that is not an object names no field and has no leading colon', () => {
    const bad = parseTraceInputs('server.started', 5);
    expect(bad.ok).toBe(false);
    expect(bad.ok ? '' : bad.problems).toMatch(/^[A-Za-z]/);
  });
});
