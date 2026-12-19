import { describe, expect, it } from 'vitest';
import {
  DIRECTIVE_EVENTS,
  DIRECTIVE_OPEN,
  DIRECTIVE_STATES,
  DIRECTIVE_TRANSITIONS,
  LEASE_EVENTS,
  LEASE_FINAL,
  LEASE_STATES,
  LEASE_TRANSITIONS,
  directiveNext,
  escalationOptions,
  leaseNext,
} from '@kimbiseo/resources';

describe('lease transition table (core 5.5)', () => {
  const states = [null, ...LEASE_STATES];

  it('every (state, event) pair is either exactly one row or refused', () => {
    for (const from of states) {
      for (const event of LEASE_EVENTS) {
        const rows = LEASE_TRANSITIONS.filter((r) => r.from === from && r.event === event);
        expect(rows.length, `${from} ${event}`).toBeLessThanOrEqual(1);
        expect(leaseNext(from, event)).toEqual(rows[0] ?? null);
      }
    }
  });

  it.each(LEASE_TRANSITIONS.map((r) => [`${r.from ?? '(none)'} --${r.event}--> ${r.to}`, r] as const))('row: %s', (_name, row) => {
    expect(LEASE_STATES).toContain(row.to);
    expect(leaseNext(row.from, row.event)?.to).toBe(row.to);
  });

  it('has the rows of core 5.5, the withdraw row and the rows of the grant decisions', () => {
    expect(LEASE_TRANSITIONS.map((r) => `${r.from}:${r.event}:${r.to}`).sort()).toEqual(
      [
        'null:request:requested',
        'requested:grant:granted',
        'requested:withdraw:released',
        'granted:not-started:revoked',
        'granted:heartbeat:granted',
        'requested:heartbeat:requested',
        'granted:expire:expired',
        'granted:return:released',
        'requested:amend:requested',
        'granted:requeue:requested',
        'requested:supersede:released',
        'granted:extend:granted',
        'granted:reclaim:released',
        'requested:deny:released',
        'requested:holder-gone:released',
        'granted:owner-release:released',
        'requested:owner-release:released',
      ].sort(),
    );
  });

  it('final states have no way out and every other state can reach a final one', () => {
    for (const s of LEASE_FINAL) expect(LEASE_TRANSITIONS.some((r) => r.from === s)).toBe(false);
    const reach = (s: (typeof LEASE_STATES)[number], seen = new Set<string>()): boolean => {
      if (LEASE_FINAL.includes(s)) return true;
      if (seen.has(s)) return false;
      seen.add(s);
      return LEASE_TRANSITIONS.filter((r) => r.from === s && r.to !== s).some((r) => reach(r.to, seen));
    };
    for (const s of LEASE_STATES) expect(reach(s)).toBe(true);
  });

  it('every ending row names its end reason', () => {
    for (const r of LEASE_TRANSITIONS) expect(Boolean(r.endReason), `${r.event}`).toBe(LEASE_FINAL.includes(r.to));
  });
});

describe('directive transition table (core 4.6)', () => {
  const states = [null, ...DIRECTIVE_STATES];

  it('every (state, event) pair is either exactly one row or refused', () => {
    for (const from of states) {
      for (const event of DIRECTIVE_EVENTS) {
        const rows = DIRECTIVE_TRANSITIONS.filter((r) => r.from === from && r.event === event);
        expect(rows.length, `${from} ${event}`).toBeLessThanOrEqual(1);
        expect(directiveNext(from, event)).toEqual(rows[0] ?? null);
      }
    }
  });

  it.each(DIRECTIVE_TRANSITIONS.map((r) => [`${r.from ?? '(none)'} --${r.event}--> ${r.to} (m7=${r.m7})`, r] as const))('row: %s', (_n, row) => {
    expect(DIRECTIVE_STATES).toContain(row.to);
  });

  it('done and cancelled are final; the open states are exactly the others', () => {
    for (const s of ['done', 'cancelled'] as const) expect(DIRECTIVE_TRANSITIONS.some((r) => r.from === s)).toBe(false);
    expect([...DIRECTIVE_OPEN].sort()).toEqual(['acked', 'escalated', 'expired', 'failed', 'requested']);
  });

  it('the first slice reaches done, expired and escalated without a row marked for later', () => {
    const m7 = DIRECTIVE_TRANSITIONS.filter((r) => r.m7);
    const reach = new Set<string>(['(none)']);
    for (let i = 0; i < 6; i++) for (const r of m7) if (reach.has(r.from ?? '(none)')) reach.add(r.to);
    expect(reach.has('done')).toBe(true);
    expect(reach.has('escalated')).toBe(true);
    expect(reach.has('expired')).toBe(true);
    // acked and failed come with the report API (M10)
    expect(reach.has('acked')).toBe(false);
    expect(reach.has('failed')).toBe(false);
  });

  it('the question offers a forced stop only when the plugin can stop and the resource is not protected', () => {
    expect(escalationOptions({ pluginCanStop: true, userProtected: false })).toEqual(['user-brings-down', 'keep-as-is', 'plugin-forces-down']);
    expect(escalationOptions({ pluginCanStop: true, userProtected: true })).toEqual(['user-brings-down', 'keep-as-is']);
    expect(escalationOptions({ pluginCanStop: false, userProtected: false })).toEqual(['user-brings-down', 'keep-as-is']);
  });
});
