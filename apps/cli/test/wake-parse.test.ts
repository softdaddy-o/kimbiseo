import { describe, expect, it } from 'vitest';
import { describeWake, formatEvery, parseDuration, parseWhen } from '../src/wake.js';

// The time words of `kim wake`. Local times are built with the same local Date constructor, so the test holds in any time zone.

const NOW = new Date(2030, 0, 15, 10, 30, 0);
const local = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi, 0).toISOString();

describe('parseDuration', () => {
  it('reads minutes, hours, days and weeks, and nothing else', () => {
    expect(parseDuration('30m')).toBe(1800);
    expect(parseDuration('2h')).toBe(7200);
    expect(parseDuration('1d')).toBe(86_400);
    expect(parseDuration('1W')).toBe(604_800);
    for (const bad of ['', '10', '5s', 'h', '1.5h', '-1d', '1 day', '1000000d']) expect(parseDuration(bad), bad).toBeNull();
  });
  it('formats an interval back in its largest whole unit', () => {
    expect(formatEvery(86_400)).toBe('1d');
    expect(formatEvery(7200)).toBe('2h');
    expect(formatEvery(900)).toBe('15m');
    expect(formatEvery(90)).toBe('90s');
  });
});

describe('parseWhen', () => {
  it('a full ISO time keeps its instant', () => {
    expect(parseWhen('2030-02-01T09:00:00Z', NOW)).toBe('2030-02-01T09:00:00.000Z');
    expect(parseWhen('2030-02-01T09:00:00+09:00', NOW)).toBe('2030-02-01T00:00:00.000Z');
  });
  it('a local date and time, a bare date (09:00) and tomorrow', () => {
    expect(parseWhen('2030-02-01T18:45', NOW)).toBe(local(2030, 2, 1, 18, 45));
    expect(parseWhen('2030-02-01 18:45', NOW)).toBe(local(2030, 2, 1, 18, 45));
    expect(parseWhen('2030-02-01', NOW)).toBe(local(2030, 2, 1, 9, 0));
    expect(parseWhen('tomorrow', NOW)).toBe(local(2030, 1, 16, 9, 0));
    expect(parseWhen('Tomorrow 7:15', NOW)).toBe(local(2030, 1, 16, 7, 15));
  });
  it('HH:MM is its next occurrence: today when it is still ahead, else tomorrow', () => {
    expect(parseWhen('18:00', NOW)).toBe(local(2030, 1, 15, 18, 0));
    expect(parseWhen('10:30', NOW)).toBe(local(2030, 1, 16, 10, 30));
    expect(parseWhen('09:00', NOW)).toBe(local(2030, 1, 16, 9, 0));
  });
  it('refuses what it cannot read or a date that does not exist', () => {
    for (const bad of ['', 'next week', '2030-02-31', '2030-13-01', '25:00', 'tomorrow 24:00']) expect(parseWhen(bad, NOW), bad).toBeNull();
  });
});

describe('describeWake', () => {
  it('is null without a wake, and names the interval and note when there are some', () => {
    expect(describeWake({ wakeAt: null, wakeEverySec: null, wakeNote: null })).toBeNull();
    const at = local(2030, 2, 1, 9, 0);
    expect(describeWake({ wakeAt: at, wakeEverySec: null, wakeNote: null })).toBe('2030-02-01 09:00');
    expect(describeWake({ wakeAt: at, wakeEverySec: 86_400, wakeNote: 'check the build' })).toBe('2030-02-01 09:00 every 1d - check the build');
  });
});
