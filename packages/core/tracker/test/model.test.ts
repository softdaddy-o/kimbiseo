import { describe, expect, it } from 'vitest';
import { ACTIVE_LINK_STATES, DEFAULT_TIMINGS, FIELD_RULES, LINK_TRANSITIONS, TRACKER_SCHEMA_VERSION, backoffMs, hashValue, nextLinkState, overwriteGate, parseAnswerCommand, pulls, pushes, ruleOf, trackerSchema } from '@kimbiseo/tracker';
import type { LinkEvent } from '@kimbiseo/tracker';
import { SCHEMA_VERSIONS } from '@kimbiseo/contracts';
import type { LinkState } from '@kimbiseo/contracts';

describe('per-field source of truth (core 4.10 table, one row each)', () => {
  const expected: Array<[string, string, string, string]> = [
    ['title', 'external', 'pull', 'read-only-copy'],
    ['body', 'external', 'pull', 'read-only-copy'],
    ['priority', 'external', 'pull', 'read-only-copy'],
    ['closure', 'external', 'pull', 'projection'],
    ['state', 'local', 'push', 'projection'],
    ['answer', 'local', 'pull', 'copy'],
    ['comments', 'writer', 'both', 'copy'],
    ['deliverables', 'local', 'push', 'projection'],
  ];
  for (const [field, authority, direction, opposite] of expected) {
    it(`${field} is ${authority}, ${direction}`, () => {
      expect(ruleOf(field)).toMatchObject({ authority, direction, opposite });
    });
  }
  for (const r of FIELD_RULES) {
    it(`${r.field}: the engine pulls it only for pull/both and pushes it only for push/both`, () => {
      expect(pulls(r.field)).toBe(r.direction === 'pull' || r.direction === 'both');
      expect(pushes(r.field)).toBe(r.direction === 'push' || r.direction === 'both');
    });
  }
  it('no field has two rows', () => {
    expect(new Set(FIELD_RULES.map((r) => r.field)).size).toBe(FIELD_RULES.length);
    expect(FIELD_RULES.length).toBe(expected.length);
  });
});

describe('link state table', () => {
  const states: LinkState[] = ['ok', 'lagging', 'conflict', 'unlinked'];
  const events: LinkEvent[] = ['sync-lagging', 'sync-recovered', 'overwrite-cap', 'mark-removed', 'release', 'relink'];
  for (const t of LINK_TRANSITIONS) {
    it(`${t.from} --${t.event}--> ${t.to}`, () => {
      expect(nextLinkState(t.from, t.event)).toBe(t.to);
    });
  }
  it('every pair that is not a row changes nothing', () => {
    const rows = new Set(LINK_TRANSITIONS.map((t) => `${t.from}/${t.event}`));
    for (const s of states) for (const e of events) if (!rows.has(`${s}/${e}`)) expect(nextLinkState(s, e)).toBeNull();
  });
  it('no state has two rows for one event', () => {
    const keys = LINK_TRANSITIONS.map((t) => `${t.from}/${t.event}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
  it('only ok and lagging are synchronized; conflict and unlinked wait for a person', () => {
    expect(ACTIVE_LINK_STATES).toEqual(['ok', 'lagging']);
    for (const s of ['conflict', 'unlinked'] as const) {
      expect(nextLinkState(s, 'sync-recovered')).toBeNull();
      expect(nextLinkState(s, 'sync-lagging')).toBeNull();
    }
  });
});

describe('overwrite cap', () => {
  const HOUR = DEFAULT_TIMINGS.overwriteWindowMs;
  const T0 = Date.parse('2030-01-01T00:00:00.000Z');
  it('allows two overwrites in an hour and refuses the third', () => {
    let h: string[] = [];
    const a = overwriteGate(h, T0);
    expect(a.allowed).toBe(true);
    h = a.history;
    const b = overwriteGate(h, T0 + 60_000);
    expect(b.allowed).toBe(true);
    h = b.history;
    const c = overwriteGate(h, T0 + 120_000);
    expect(c.allowed).toBe(false);
    expect(c.history).toHaveLength(2);
  });
  it('an overwrite older than the window no longer counts', () => {
    const h = [new Date(T0).toISOString(), new Date(T0 + 1000).toISOString()];
    expect(overwriteGate(h, T0 + HOUR - 1).allowed).toBe(false);
    const later = overwriteGate(h, T0 + HOUR + 1000);
    expect(later.allowed).toBe(true);
    expect(later.history).toHaveLength(1);
  });
  it('the cap is data', () => {
    expect(overwriteGate([new Date(T0).toISOString()], T0 + 1, { overwriteMax: 1, overwriteWindowMs: HOUR }).allowed).toBe(false);
  });
});

describe('retry backoff', () => {
  const rows: Array<[number, number]> = [
    [1, 5_000],
    [2, 10_000],
    [3, 20_000],
    [4, 40_000],
    [8, 640_000],
    [9, 900_000],
    [50, 900_000],
  ];
  for (const [attempts, ms] of rows) {
    it(`attempt ${attempts} waits ${ms} ms`, () => {
      expect(backoffMs(attempts)).toBe(ms);
    });
  }
  it('never goes above the cap', () => {
    expect(backoffMs(1000, { backoffBaseMs: 5000, backoffCapMs: 60_000 })).toBe(60_000);
  });
});

describe('defaults from the design', () => {
  it('poll 2 minutes, lagging after 10, backoff cap 15 minutes, two overwrites per hour', () => {
    expect(DEFAULT_TIMINGS).toMatchObject({ pullIntervalMs: 120_000, lagAfterMs: 600_000, backoffCapMs: 900_000, overwriteMax: 2, overwriteWindowMs: 3_600_000 });
  });
});

describe('hash and commands', () => {
  it('equal values hash equal whatever the key order', () => {
    expect(hashValue({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(hashValue({ b: [1, { d: 3, c: 2 }], a: 1 }));
    expect(hashValue('x')).not.toBe(hashValue('y'));
  });
  const rows: Array<[string, string | null]> = [
    ['/answer yes', 'yes'],
    ['  /ANSWER  keep waiting  ', 'keep waiting'],
    ['/answer proceed\nthanks', 'proceed'],
    ['please /answer yes', null],
    ['/answer', null],
    ['answer yes', null],
    ['thanks\n/answer yes', null],
  ];
  for (const [text, want] of rows) {
    it(`parses ${JSON.stringify(text)}`, () => {
      expect(parseAnswerCommand(text)).toBe(want);
    });
  }
});

describe('stored data', () => {
  it('the tracker namespace has a version and the collections of the design', () => {
    expect(TRACKER_SCHEMA_VERSION).toBe(1);
    expect(SCHEMA_VERSIONS.tracker).toBe(1);
    expect(trackerSchema.map((c) => c.name).sort()).toEqual(['assignments', 'cursors', 'links', 'policyHolds', 'trace_outbox']);
  });
  it('links are unique by (tracker, externalId) and by (taskId, tracker)', () => {
    expect(trackerSchema.find((c) => c.name === 'links')?.unique).toEqual([['tracker', 'externalId'], ['taskId', 'tracker']]);
  });
  it('an intent row is unique by commandId', () => {
    expect(trackerSchema.find((c) => c.name === 'assignments')?.unique).toEqual([['commandId']]);
  });
});
