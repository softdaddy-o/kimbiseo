import { describe, expect, it } from 'vitest';
import { backupTime, planRetention } from '@kimbiseo/host';

const name = (iso: string): string => 'kimbiseo-' + iso.replace(/[-:]/g, '').replace('.', '');
const NOW = new Date('2030-03-31T12:30:00.000Z');

describe('backup retention (a row per rule)', () => {
  it('reads the time from the folder name and ignores other names', () => {
    expect(backupTime(name('2030-03-31T12:00:00.123Z'))?.toISOString()).toBe('2030-03-31T12:00:00.123Z');
    expect(backupTime('notes')).toBeNull();
    expect(planRetention(['notes', 'kimbiseo-x'], NOW)).toEqual({ keep: [], remove: [] });
  });

  it('keeps the newest of each hour for a day, the newest of each day for two weeks, and drops the rest', () => {
    const at = (iso: string) => name(iso);
    const names = [
      at('2030-03-31T12:10:00.000Z'), // newest of its hour
      at('2030-03-31T12:05:00.000Z'), // same hour: dropped
      at('2030-03-31T11:50:00.000Z'), // hourly
      at('2030-03-31T11:20:00.000Z'), // same hour: dropped
      at('2030-03-30T11:00:00.000Z'), // 25.5 hours old: daily bucket of 03-30, newest of that day
      at('2030-03-30T03:00:00.000Z'), // same day: dropped
      at('2030-03-20T05:00:00.000Z'), // 11 days: daily
      at('2030-03-10T05:00:00.000Z'), // 21 days: dropped
    ];
    const r = planRetention(names, NOW);
    expect(r.keep).toEqual([names[0], names[2], names[4], names[6]]);
    expect(r.remove).toEqual([names[1], names[3], names[5], names[7]]);
  });

  it('always keeps the newest backup, however old', () => {
    const old = name('2029-01-01T00:00:00.000Z');
    expect(planRetention([old], NOW)).toEqual({ keep: [old], remove: [] });
  });
});
