import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { createTestStorage } from '@kimbiseo/sdk/testing';
import { CronError, createDispatcher, cronMatches, parseCron, planCron } from '@kimbiseo/dispatcher';
import type { ScheduleSpec } from '@kimbiseo/dispatcher';

// Local-time dates, because cron is read in the local time of the server.
const at = (y: number, mo: number, d: number, h: number, mi: number, s = 0) => new Date(y, mo - 1, d, h, mi, s);
const minute = (d: Date) => Math.floor(d.getTime() / 60_000);

describe('cron expressions (a row per form)', () => {
  it.each([
    ['* * * * *', at(2030, 1, 1, 3, 4), true],
    ['30 9 * * *', at(2030, 1, 1, 9, 30), true],
    ['30 9 * * *', at(2030, 1, 1, 9, 31), false],
    ['*/15 * * * *', at(2030, 1, 1, 5, 45), true],
    ['*/15 * * * *', at(2030, 1, 1, 5, 40), false],
    ['0 9-17 * * *', at(2030, 1, 1, 17, 0), true],
    ['0 9-17 * * *', at(2030, 1, 1, 18, 0), false],
    ['0 0 1,15 * *', at(2030, 3, 15, 0, 0), true],
    ['0 0 1,15 * *', at(2030, 3, 14, 0, 0), false],
    ['0 8 * * 1-5', at(2030, 1, 7, 8, 0), true], // 2030-01-07 is a Monday
    ['0 8 * * 1-5', at(2030, 1, 6, 8, 0), false], // Sunday
    ['0 8 * * 7', at(2030, 1, 6, 8, 0), true], // 7 is Sunday too
    ['0 0 13 * 5', at(2030, 1, 4, 0, 0), true], // both day fields restricted: either matches (a Friday)
    ['0 0 13 * 5', at(2030, 1, 13, 0, 0), true], // the 13th (a Sunday)
    ['0 0 13 * 5', at(2030, 1, 5, 0, 0), false],
    ['5-30/10 * * * *', at(2030, 1, 1, 0, 25), true],
  ])('%s at %s is %s', (expr, when, want) => {
    expect(cronMatches(parseCron(expr), when)).toBe(want);
  });

  it.each([['* * * *'], ['60 * * * *'], ['* 24 * * *'], ['*/0 * * * *'], ['a * * * *'], ['5-1 * * * *'], ['* * 0 * *'], ['MON * * * *']])('%s is refused with a reason', (expr) => {
    expect(() => parseCron(expr)).toThrow(CronError);
  });
});

describe('planCron', () => {
  const c = parseCron('0 9 * * *');
  const nine = at(2030, 1, 1, 9, 0);
  it('the first run fires only when the fire time is just now', () => {
    expect(planCron(c, 'skip', null, nine.getTime() + 20_000, null)).toEqual({ action: 'fire', slot: minute(nine), late: false, missed: 0 });
    expect(planCron(c, 'skip', null, at(2030, 1, 1, 12, 0).getTime(), null)).toEqual({ action: 'none' });
  });
  it('fires once per fire time, and the scanned cache stops a repeat search', () => {
    const slot = minute(nine);
    expect(planCron(c, 'skip', slot, nine.getTime() + 50_000, null)).toEqual({ action: 'none' });
    expect(planCron(c, 'skip', slot, at(2030, 1, 2, 8, 59).getTime(), null)).toEqual({ action: 'none' });
    expect(planCron(c, 'skip', slot, at(2030, 1, 2, 9, 0, 30).getTime(), null)).toMatchObject({ action: 'fire', slot: minute(at(2030, 1, 2, 9, 0)), late: false, missed: 0 });
  });
  it('after an outage: skip drops a late fire time, catchup-one runs it once and counts what was missed', () => {
    const slot = minute(nine);
    const later = at(2030, 1, 5, 10, 0).getTime();
    expect(planCron(c, 'skip', slot, later, null)).toMatchObject({ action: 'skip', slot: minute(at(2030, 1, 5, 9, 0)), missed: 3 });
    expect(planCron(c, 'catchup-one', slot, later, null)).toMatchObject({ action: 'fire', late: true, missed: 3 });
  });
});

describe('dispatcher with a cron schedule', () => {
  let storage: Storage;
  beforeEach(async () => {
    storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  });
  afterEach(async () => {
    await storage.close();
  });

  async function build(nowMs: () => number, specs: ScheduleSpec[], created: Array<Record<string, unknown>>, audit?: Parameters<typeof createDispatcher>[0]['audit']) {
    const ledger = {
      create: async (req: Record<string, unknown>) => {
        created.push(req);
        return { ok: true, id: `task-${created.length}`, state: 'ready', rev: 1 };
      },
      find: async () => [],
      get: async () => null,
      transitions: async () => [],
      asks: async () => [],
    };
    return createDispatcher({
      storage,
      ledger: ledger as never,
      sessions: { active: async () => [], get: async () => null } as never,
      tokens: {} as never,
      providers: () => [],
      profiles: {},
      workDir: '/w',
      clock: { now: () => new Date(nowMs()) },
      schedules: () => specs,
      ...(audit ? { audit } : {}),
      acceptNew: () => false,
    });
  }
  const spec = (cron: string): ScheduleSpec => ({ key: 'p/daily', cron, missedPolicy: 'skip', template: { title: 'Daily', body: {}, lane: 'normal', project: null } });

  it('creates the task at the fire time, once, with a slot-named commandId; an invalid expression runs nothing and does not stop the others', async () => {
    let now = at(2030, 1, 1, 8, 59, 30).getTime();
    const created: Array<Record<string, unknown>> = [];
    const d = await build(() => now, [spec('0 9 * * *'), { ...spec('bad'), key: 'p/bad' }], created);
    await d.tick();
    expect(created).toHaveLength(0);
    now = at(2030, 1, 1, 9, 0, 10).getTime();
    await d.tick();
    await d.tick();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ title: 'Daily', commandId: `schedule:p/daily:${minute(at(2030, 1, 1, 9, 0))}` });
    now = at(2030, 1, 2, 9, 0, 5).getTime();
    await d.tick();
    expect(created).toHaveLength(2);
  });

  it('an audit round that cannot be read stores and tells nothing, does not stop the round, and is tried again in the next slot', async () => {
    let now = at(2030, 1, 1, 9, 0, 0).getTime();
    let broken = true;
    let loads = 0;
    const wrote: string[] = [];
    // One finding is stored whose check is gone from the instruction: a round that can be read closes it.
    const old = { id: 'audit:Gone:task:7', check: 'Gone', subject: { kind: 'task' as const, id: '7' }, taskId: '7', severity: 'info' as const, who: 'worker' as const, reason: 'r', next: 'n', state: 'open' as const, missed: 0, firstSeenAt: 'a', at: 'a', note: null };
    const d = await build(() => now, [], [], {
      load: async () => {
        loads++;
        if (broken) throw new Error('no read');
        return { tasks: [], projects: [], milestones: [], waits: [], asks: [], withCoordinator: [], thread: [], artifacts: [], runs: [], leases: [] };
      },
      instruction: async () => null,
      findings: async () => (wrote.length === 0 ? [old] : []),
      lastRound: async () => null,
      saveFinding: async (f) => void wrote.push(`${f.id} ${f.state}`),
      saveRound: async () => void wrote.push('round'),
      addThread: async () => void wrote.push('told'),
    });
    await d.tick();
    now += 1_800_000;
    await d.tick();
    await d.tick();
    expect(loads).toBeGreaterThan(0);
    const failed = loads;
    expect(wrote).toEqual([]);
    broken = false;
    now += 1_800_000;
    await d.tick();
    expect(loads).toBe(failed + 1);
    expect(wrote).toEqual(['audit:Gone:task:7 resolved']);
  });
});
