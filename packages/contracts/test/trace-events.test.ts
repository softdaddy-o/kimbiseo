import { describe, expect, it } from 'vitest';
import { ROUND_STAGES, TRACE_COMPONENT, TRACE_NAMES, TraceInputSchema, percentileOf, traceContract } from '@kimbiseo/contracts';

describe('trace event names for the observation', () => {
  it('the auditor component id is accepted, and an unknown component is still refused', () => {
    expect(TRACE_COMPONENT.test('auditor')).toBe(true);
    expect(TRACE_COMPONENT.test('auditors')).toBe(false);
    expect(TRACE_COMPONENT.test('plugin:x')).toBe(true);
  });

  it('has the dispatcher, session and server names, each once, and the input of each is accepted as a trace input', () => {
    const added = ['dispatcher.rounds.window', 'dispatcher.round.slow', 'dispatcher.round.discarded', 'sessions.run.idle', 'server.load.window', 'server.started', 'server.watchdog.killed', 'server.watchdog.cap_reached'];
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
});
