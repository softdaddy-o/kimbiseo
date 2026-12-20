import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scheduleFlaw, scheduleOf, type ScheduleRow, type ScheduleView } from '@kimbiseo/contracts';

// schedule.md 1.2 (state table), 1.1 (SC1 to SC4, SC2 exception) and the repeated-transition rules, run as data.
const table = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/schedule-table.json', import.meta.url)), 'utf8')) as { now: string; states: Array<{ row: number; name: string; kind: 'project' | 'milestone'; status: string; schedule: Partial<ScheduleRow> | null; state: string; lateBy?: number }> };
const NOW = Date.parse(table.now);
const row = (p: Partial<ScheduleRow> | null): ScheduleRow | null => (p === null ? null : { plannedStartAt: null, plannedEndAt: null, reportAt: null, revision: 1, ...p });
const NOREP = { reports: [] as string[], reportBaselineAt: '2026-01-01T00:00:00Z' };
const ev = (to: string, at: string) => ({ to, at });

describe('scheduleOf: state table', () => {
  for (const c of table.states) {
    it(`row ${c.row}: ${c.name}`, () => {
      const v = scheduleOf({ ...NOREP, kind: c.kind, status: c.status, schedule: row(c.schedule) }, NOW);
      expect(v.state).toBe(c.state);
      expect(v.lateBy).toBe(c.lateBy ?? null);
    });
  }
  it('is the first matching row: a done milestone is never late', () => {
    expect(scheduleOf({ ...NOREP, kind: 'milestone', status: 'done', schedule: row({ plannedEndAt: '2020-01-01T00:00:00Z' }) }, NOW).state).toBe('complete');
  });
});

describe('scheduleOf: actual start and end from events', () => {
  it('active -> pending -> active keeps the first start', () => {
    const v = scheduleOf({ ...NOREP, kind: 'milestone', status: 'active', schedule: null, events: [ev('active', '2026-12-01T00:00:00Z'), ev('pending', '2026-12-02T00:00:00Z'), ev('active', '2026-12-03T00:00:00Z')] }, NOW);
    expect(v.actualStartAt).toBe('2026-12-01T00:00:00Z');
    expect(v.actualEndAt).toBeNull();
  });
  it('done -> active -> done gives the second completion', () => {
    const v = scheduleOf({ ...NOREP, kind: 'milestone', status: 'done', schedule: row({ plannedEndAt: '2026-12-10T00:00:00Z' }), events: [ev('active', '2026-12-01T00:00:00Z'), ev('done', '2026-12-05T00:00:00Z'), ev('active', '2026-12-06T00:00:00Z'), ev('done', '2026-12-12T00:00:00Z')] }, NOW);
    expect(v.actualEndAt).toBe('2026-12-12T00:00:00Z');
    expect(v.onTime).toBe(false);
  });
  it('after a reopen the status is not done: no actual end', () => {
    const v = scheduleOf({ ...NOREP, kind: 'milestone', status: 'active', schedule: null, events: [ev('active', '2026-12-01T00:00:00Z'), ev('done', '2026-12-05T00:00:00Z'), ev('active', '2026-12-06T00:00:00Z')] }, NOW);
    expect(v.actualEndAt).toBeNull();
  });
  it('a milestone created active has no event: start unknown, state still follows the status', () => {
    const v = scheduleOf({ ...NOREP, kind: 'milestone', status: 'active', schedule: row({ plannedEndAt: '2027-01-01T00:00:00Z' }), events: [] }, NOW);
    expect(v.actualStartAt).toBeNull();
    expect(v.state).toBe('in_progress');
  });
  it('done on time and done without a plan', () => {
    const e = [ev('active', '2026-12-01T00:00:00Z'), ev('done', '2026-12-05T00:00:00Z')];
    expect(scheduleOf({ ...NOREP, kind: 'milestone', status: 'done', schedule: row({ plannedEndAt: '2026-12-05T00:00:00Z' }), events: e }, NOW).onTime).toBe(true);
    expect(scheduleOf({ ...NOREP, kind: 'milestone', status: 'done', schedule: null, events: e }, NOW).onTime).toBeNull();
  });
});

describe('scheduleOf: a project derives from its milestones (P3)', () => {
  const kid = (s: string | null, e: string | null) => ({ actualStartAt: s, actualEndAt: e }) as ScheduleView;
  it('done project: earliest start, latest end', () => {
    const v = scheduleOf({ ...NOREP, kind: 'project', status: 'done', schedule: null, children: [kid('2026-12-03T00:00:00Z', '2026-12-08T00:00:00Z'), kid('2026-12-01T00:00:00Z', '2026-12-09T00:00:00Z')] }, NOW);
    expect(v.actualStartAt).toBe('2026-12-01T00:00:00Z');
    expect(v.actualEndAt).toBe('2026-12-09T00:00:00Z');
  });
  it('done project with no known milestone end: end unknown', () => {
    expect(scheduleOf({ ...NOREP, kind: 'project', status: 'done', schedule: null, children: [kid(null, null)] }, NOW).actualEndAt).toBeNull();
  });
  it('an active project has no actual end', () => {
    expect(scheduleOf({ ...NOREP, kind: 'project', status: 'active', schedule: null, children: [kid('2026-12-01T00:00:00Z', '2026-12-09T00:00:00Z')] }, NOW).actualEndAt).toBeNull();
  });
});

describe('scheduleOf: report state and flags', () => {
  it('none, due-later, due-now, reported', () => {
    const o = (reportAt: string | null, reports: string[] = []) => scheduleOf({ ...NOREP, kind: 'project', status: 'active', schedule: row({ plannedStartAt: '2026-12-01T00:00:00Z', reportAt }), reports, reportBaselineAt: '2026-12-10T00:00:00Z' }, NOW).reportState;
    expect(o(null)).toBe('none');
    expect(o('2026-12-25T00:00:00Z')).toBe('due-later');
    expect(o('2026-12-15T00:00:00Z')).toBe('due-now');
    expect(o('2026-12-15T00:00:00Z', ['2026-12-09T00:00:00Z'])).toBe('due-now');
    expect(o('2026-12-15T00:00:00Z', ['2026-12-16T00:00:00Z'])).toBe('reported');
  });
  it('the baseline is required: an unreadable one counts no report, an old report before it does not count', () => {
    const o = (baseline: string, reports: string[]) => scheduleOf({ kind: 'project', status: 'active', schedule: row({ plannedStartAt: '2026-12-01T00:00:00Z', reportAt: '2026-12-15T00:00:00Z' }), reports, reportBaselineAt: baseline }, NOW).reportState;
    expect(o('not a time', ['2026-12-16T00:00:00Z'])).toBe('due-now');
    expect(o('', ['2026-12-16T00:00:00Z'])).toBe('due-now');
    expect(o('2026-12-14T00:00:00Z', ['2026-12-01T00:00:00Z'])).toBe('due-now');
    expect(o('2026-12-14T00:00:00Z', ['2026-12-14T00:00:00Z'])).toBe('reported');
  });
  it('no-end, outside-project drift and order-conflict are flags, never states', () => {
    const v = scheduleOf({ ...NOREP, kind: 'milestone', status: 'pending', schedule: row({ plannedStartAt: '2027-01-01T00:00:00Z' }), projectSchedule: row({ plannedStartAt: '2027-02-01T00:00:00Z' }), dependsOnSchedules: [row({ plannedEndAt: '2027-01-15T00:00:00Z' }), null] }, NOW);
    expect(v.flags).toEqual(['no-end', 'outside-project', 'order-conflict']);
    expect(v.state).toBe('upcoming');
  });
  it('a project that has only an end limits only milestone ends', () => {
    const v = scheduleOf({ ...NOREP, kind: 'milestone', status: 'pending', schedule: row({ plannedStartAt: '2020-01-01T00:00:00Z', plannedEndAt: '2027-01-01T00:00:00Z' }), projectSchedule: row({ plannedEndAt: '2027-06-01T00:00:00Z' }) }, NOW);
    expect(v.flags).toEqual([]);
  });
});

describe('scheduleFlaw: SC1 to SC4 and the SC2 exception', () => {
  const ok = { kind: 'milestone' as const, ownerKind: 'milestone' as const };
  const set = (p: Partial<ScheduleRow>) => ({ plannedStartAt: null, plannedEndAt: null, reportAt: null, ...p });
  it('accepts a good interval', () => expect(scheduleFlaw(set({ plannedStartAt: '2026-12-01T00:00:00Z', plannedEndAt: '2026-12-02T00:00:00Z' }), ok)).toBeNull());
  it('SC1 start after end', () => expect(scheduleFlaw(set({ plannedStartAt: '2026-12-03T00:00:00Z', plannedEndAt: '2026-12-02T00:00:00Z' }), ok)).toBe('start-after-end'));
  it('SC3 invalid and out-of-range instants', () => {
    expect(scheduleFlaw(set({ reportAt: 'tomorrow' }), ok)).toBe('invalid-instant');
    expect(scheduleFlaw(set({ reportAt: '1999-12-31T23:59:59Z' }), ok)).toBe('invalid-instant');
    expect(scheduleFlaw(set({ reportAt: '2100-01-02T00:00:00Z' }), ok)).toBe('invalid-instant');
    expect(scheduleFlaw(set({ reportAt: '2026-12-20' }), ok)).toBe('invalid-instant');
  });
  it('SC3 refuses impossible calendar fields that Date.parse would move or accept', () => {
    for (const bad of ['2026-02-30T00:00:00Z', '2026-02-29T00:00:00Z', '2026-13-01T00:00:00Z', '2026-00-10T00:00:00Z', '2026-12-32T00:00:00Z', '2026-12-20T24:00:00Z', '2026-12-20T23:60:00Z', '2026-12-20T23:59:60Z', '2026-12-20T10:00:00', '2026-12-20T10:00:00+09:00', '2026-12-20 10:00:00Z']) {
      expect(scheduleFlaw(set({ reportAt: bad }), ok), bad).toBe('invalid-instant');
    }
  });
  it('SC3 accepts a leap day, a fraction and the minute form', () => {
    for (const good of ['2028-02-29T00:00:00Z', '2026-12-20T23:59:59.999Z', '2026-12-20T10:30Z']) expect(scheduleFlaw(set({ reportAt: good }), ok), good).toBeNull();
  });
  it('SC2 a missing owner is refused unless the write only clears', () => {
    expect(scheduleFlaw(set({ reportAt: '2026-12-25T00:00:00Z' }), { kind: 'project', ownerKind: null })).toBe('owner-missing');
    expect(scheduleFlaw(set({}), { kind: 'project', ownerKind: null })).toBeNull();
  });
  it('SC2 an existing owner of another kind is refused unless the write only clears', () => {
    expect(scheduleFlaw(set({ reportAt: '2026-12-25T00:00:00Z' }), { kind: 'project', ownerKind: 'milestone' })).toBe('owner-kind-mismatch');
    expect(scheduleFlaw(set({ reportAt: '2026-12-25T00:00:00Z' }), { kind: 'milestone', ownerKind: 'project' })).toBe('owner-kind-mismatch');
    expect(scheduleFlaw(set({}), { kind: 'project', ownerKind: 'milestone' })).toBeNull();
    expect(scheduleFlaw(set({ reportAt: '2026-12-25T00:00:00Z' }), { kind: 'project', ownerKind: 'project' })).toBeNull();
  });
  it('SC4 compares each bound the project has, and names it', () => {
    const project = { plannedStartAt: '2026-12-01T00:00:00Z', plannedEndAt: '2026-12-31T00:00:00Z', reportAt: null, revision: 1 };
    expect(scheduleFlaw(set({ plannedStartAt: '2026-11-30T00:00:00Z' }), { ...ok, projectSchedule: project })).toBe('outside-project:start');
    expect(scheduleFlaw(set({ plannedEndAt: '2027-01-01T00:00:00Z' }), { ...ok, projectSchedule: project })).toBe('outside-project:end');
    expect(scheduleFlaw(set({ plannedStartAt: '2026-12-02T00:00:00Z', plannedEndAt: '2026-12-30T00:00:00Z' }), { ...ok, projectSchedule: project })).toBeNull();
  });
  it('SC4 with only a project end imposes nothing on a milestone start', () => {
    const project = { plannedStartAt: null, plannedEndAt: '2026-12-31T00:00:00Z', reportAt: null, revision: 1 };
    expect(scheduleFlaw(set({ plannedStartAt: '2000-06-01T00:00:00Z' }), { ...ok, projectSchedule: project })).toBeNull();
  });
});
