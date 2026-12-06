import { describe, expect, it } from 'vitest';
import { ScheduleDefSchema } from '@kimbiseo/packs';

const t = { title: 'x' };
describe('schedule definition in a pack', () => {
  it('takes every or cron, exactly one', () => {
    expect(ScheduleDefSchema.safeParse({ id: 'a', every: '15m', template: t }).success).toBe(true);
    expect(ScheduleDefSchema.safeParse({ id: 'a', cron: '0 9 * * 1-5', template: t }).success).toBe(true);
    expect(ScheduleDefSchema.safeParse({ id: 'a', template: t }).success).toBe(false);
    const both = ScheduleDefSchema.safeParse({ id: 'a', every: '15m', cron: '* * * * *', template: t });
    expect(both.success).toBe(false);
    expect(both.error?.issues[0]?.message).toMatch(/exactly one/);
  });
});
