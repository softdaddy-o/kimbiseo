import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { createTestStorage } from '@kimbiseo/sdk/testing';
import { createDispatcher, planSchedule, slotOf } from '@kimbiseo/dispatcher';
import type { ScheduleSpec } from '@kimbiseo/dispatcher';

const MIN = 60_000;
const T0 = Date.parse('2030-01-01T00:00:00.000Z');

describe('planSchedule (pure)', () => {
  const every = 10 * MIN;
  it('fires on the first run, once per slot, and never twice for the same slot', () => {
    const slot = slotOf(T0 + 3 * MIN, every);
    expect(planSchedule({ everyMs: every, missedPolicy: 'skip' }, null, T0 + 3 * MIN)).toEqual({ action: 'fire', slot, late: false, missed: 0 });
    expect(planSchedule({ everyMs: every, missedPolicy: 'skip' }, slot, T0 + 9 * MIN)).toEqual({ action: 'none' });
    expect(planSchedule({ everyMs: every, missedPolicy: 'skip' }, slot - 1, T0 + (slot * every - T0) + 1000)).toMatchObject({ action: 'fire', slot, late: false });
  });

  it('skip: a slot found more than the tolerance late is not run; catchup-one: it runs once', () => {
    const slot = slotOf(T0, every);
    const lateNow = slot * every + 8 * MIN; // 8 minutes into the slot, last handled 5 slots ago
    expect(planSchedule({ everyMs: every, missedPolicy: 'skip' }, slot - 5, lateNow)).toMatchObject({ action: 'skip', slot, missed: 4 });
    expect(planSchedule({ everyMs: every, missedPolicy: 'catchup-one' }, slot - 5, lateNow)).toMatchObject({ action: 'fire', slot, late: true, missed: 4 });
  });
});

let storage: Storage;
beforeEach(async () => {
  storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(async () => {
  await storage.close();
});

const spec = (over: Partial<ScheduleSpec> = {}): ScheduleSpec => ({
  key: 'reports/daily',
  everyMs: 10 * MIN,
  missedPolicy: 'skip',
  template: { title: 'Daily report', body: { prompt: 'write it' }, lane: 'normal', project: null },
  ...over,
});

async function build(nowMs: () => number, specs: ScheduleSpec[], created: Array<Record<string, unknown>>) {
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
  const sessions = { active: async () => [], get: async () => null };
  return createDispatcher({
    storage,
    ledger: ledger as never,
    sessions: sessions as never,
    tokens: {} as never,
    providers: () => [],
    profiles: {},
    workDir: '/w',
    clock: { now: () => new Date(nowMs()) },
    schedules: () => specs,
    acceptNew: () => false,
  });
}

describe('dispatcher schedules', () => {
  it('creates the task of a due schedule with a slot-named commandId and runs it once per slot, also across a restart', async () => {
    let now = T0 + 2 * MIN;
    const created: Array<Record<string, unknown>> = [];
    const d = await build(() => now, [spec()], created);
    await d.tick();
    await d.tick();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ title: 'Daily report', lane: 'normal', actor: 'dispatcher', ack: 'auto', origin: 'local', commandId: `schedule:reports/daily:${slotOf(now, 10 * MIN)}` });
    expect(created[0]?.body).toMatchObject({ prompt: 'write it', schedule: 'reports/daily' });

    // a restart (new dispatcher on the same storage) in the same slot does nothing
    now += MIN;
    const again = await build(() => now, [spec()], created);
    await again.tick();
    expect(created).toHaveLength(1);

    // the next slot fires again
    now = T0 + 11 * MIN;
    await again.tick();
    expect(created).toHaveLength(2);
    expect(created[1]?.commandId).toBe(`schedule:reports/daily:${slotOf(now, 10 * MIN)}`);
  });

  it('a removed schedule (not in the list) no longer runs, and a missed slot is skipped or caught up by its policy', async () => {
    let now = T0 + MIN;
    const created: Array<Record<string, unknown>> = [];
    const skip = await build(() => now, [spec()], created);
    await skip.tick();
    expect(created).toHaveLength(1);
    // the server was down for an hour and starts 8 minutes into a slot
    now = T0 + 70 * MIN + 8 * MIN;
    await skip.tick();
    expect(created).toHaveLength(1);
    const out = await skip.handlers.traceOutbox({ afterSeq: 0, limit: 50 });
    expect(out.map((e) => e.name)).toContain('dispatcher.schedule.skipped');

    const created2: Array<Record<string, unknown>> = [];
    now = T0 + MIN;
    const catchup = await build(() => now, [spec({ key: 'reports/catch', missedPolicy: 'catchup-one' })], created2);
    await catchup.tick();
    now = T0 + 78 * MIN;
    await catchup.tick();
    expect(created2).toHaveLength(2);

    // removing the schedule from the list stops it
    const none = await build(() => now + 20 * MIN, [], created2);
    await none.tick();
    expect(created2).toHaveLength(2);
  });
});
