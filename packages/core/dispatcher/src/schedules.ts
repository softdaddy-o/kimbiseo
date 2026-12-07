// Periodic jobs (`schedules`, 09 5.6 step 2 and packs.md 1.1). A schedule is data: a fixed interval and a task template.
// Time is cut into slots of `everyMs`; slot n runs from n * everyMs. Whether a slot fires is a pure decision.

export interface ScheduleSpec {
  /** Unique key, `<packId>/<id>` for pack schedules. */
  key: string;
  /** A fixed interval; exactly one of `everyMs` and `cron` is set. */
  everyMs?: number;
  /** Five-field cron expression in the local time of the server. */
  cron?: string;
  /**
   * `skip`: a slot that is found more than half an interval (at most one minute) late is not run; the next slot is.
   * `catchup-one`: a late slot still runs, once (however many slots were missed in between).
   */
  missedPolicy: 'skip' | 'catchup-one';
  template: { title: string; body: Record<string, unknown>; lane: 'normal'; project: string | null };
}

export type SchedulePlan =
  /** Nothing new: this slot was already handled. */
  | { action: 'none' }
  | { action: 'fire'; slot: number; late: boolean; missed: number }
  | { action: 'skip'; slot: number; lateMs: number; missed: number };

export const slotOf = (nowMs: number, everyMs: number): number => Math.floor(nowMs / everyMs);

/** The skip policy tolerates a start that is at most this late. */
export const lateToleranceMs = (everyMs: number): number => Math.min(Math.floor(everyMs / 2), 60_000);

/** `lastSlot`: the last slot this schedule handled (fired or skipped), or null when it never ran. */
export function planSchedule(spec: { everyMs: number; missedPolicy: ScheduleSpec['missedPolicy'] }, lastSlot: number | null, nowMs: number): SchedulePlan {
  const slot = slotOf(nowMs, spec.everyMs);
  if (lastSlot !== null && slot <= lastSlot) return { action: 'none' };
  const lateMs = nowMs - slot * spec.everyMs;
  const missed = lastSlot === null ? 0 : slot - lastSlot - 1;
  // The very first run of a schedule is on time by definition: there is nothing it could have missed.
  if (lastSlot === null) return { action: 'fire', slot, late: false, missed: 0 };
  if (spec.missedPolicy === 'skip' && lateMs > lateToleranceMs(spec.everyMs)) return { action: 'skip', slot, lateMs, missed };
  return { action: 'fire', slot, late: lateMs > lateToleranceMs(spec.everyMs), missed };
}

// ---------------------------------------------------------------------------------------------
// Cron expressions: the standard five fields `minute hour day-of-month month day-of-week`, in the local time of the server.

export interface CronExpr {
  minute: ReadonlySet<number>;
  hour: ReadonlySet<number>;
  dom: ReadonlySet<number>;
  month: ReadonlySet<number>;
  dow: ReadonlySet<number>;
  /** When both day fields are restricted, a day matches when either does (the standard rule). */
  domRestricted: boolean;
  dowRestricted: boolean;
  /** A minute or hour field that starts with a star (also a star with a step): such a job runs by the wall clock and gets no daylight-saving special case (Vixie cron). */
  minuteWild: boolean;
  hourWild: boolean;
}

export class CronError extends Error {
  override name = 'CronError';
}

const RANGES: Array<[string, number, number]> = [
  ['minute', 0, 59],
  ['hour', 0, 23],
  ['day of month', 1, 31],
  ['month', 1, 12],
  ['day of week', 0, 7],
];

function parseField(text: string, name: string, lo: number, hi: number): { set: Set<number>; star: boolean; wild: boolean } {
  const out = new Set<number>();
  let star = false;
  for (const part of text.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new CronError(`${name}: cannot read "${part}"`);
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (step < 1) throw new CronError(`${name}: the step must be at least 1`);
    let from: number;
    let to: number;
    if (m[1] === '*') {
      from = lo;
      to = hi;
      if (m[2] === undefined) star = true;
    } else {
      const [a, b] = (m[1] as string).split('-');
      from = Number(a);
      to = b === undefined ? (m[2] === undefined ? from : hi) : Number(b);
    }
    if (from < lo || to > hi || from > to) throw new CronError(`${name}: ${m[1]} is outside ${lo}-${hi}`);
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return { set: out, star, wild: text.split(',').some((p) => p.startsWith('*')) };
}

/** Parses `m h dom mon dow`. Supports `*`, numbers, `a-b`, lists and `/step`. Names (MON, JAN) are not supported. */
export function parseCron(expr: string): CronExpr {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new CronError(`a cron expression has 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}`);
  const f = parts.map((p, i) => parseField(p, RANGES[i]![0], RANGES[i]![1], RANGES[i]![2]));
  const dow = new Set([...f[4]!.set].map((v) => v % 7));
  return { minute: f[0]!.set, hour: f[1]!.set, dom: f[2]!.set, month: f[3]!.set, dow, domRestricted: !f[2]!.star, dowRestricted: !f[4]!.star, minuteWild: f[0]!.wild, hourWild: f[1]!.wild };
}

function fieldsMatch(c: CronExpr, wall: Date): boolean {
  // `wall` carries the local clock reading in its UTC fields.
  if (!c.minute.has(wall.getUTCMinutes()) || !c.hour.has(wall.getUTCHours()) || !c.month.has(wall.getUTCMonth() + 1)) return false;
  const domOk = c.dom.has(wall.getUTCDate());
  const dowOk = c.dow.has(wall.getUTCDay());
  if (c.domRestricted && c.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}

/**
 * Whether the expression fires in the minute that contains `at` (local time of the server). Daylight-saving changes follow Vixie cron:
 * a wall-clock time that happens twice (clocks go back) fires once, at its first occurrence; a wall-clock time that is skipped
 * (clocks go forward) fires in the first minute after the change. Both apply only to jobs whose minute and hour are fixed values;
 * a wildcard in either (for example every 15 minutes) runs by the wall clock.
 */
export function cronMatches(c: CronExpr, at: Date): boolean {
  const ms = Math.floor(at.getTime() / 60_000) * 60_000;
  const o = new Date(ms).getTimezoneOffset();
  if (fieldsMatch(c, new Date(ms - o * 60_000))) {
    // The second occurrence of a repeated hour (or half hour): the offset grew by exactly the distance to the earlier reading.
    if (!c.minuteWild && !c.hourWild) for (const k of [60, 30]) if (o - new Date(ms - k * 60_000).getTimezoneOffset() === k) return false;
    return true;
  }
  const before = new Date(ms - 60_000).getTimezoneOffset();
  if (o < before && !c.minuteWild && !c.hourWild) {
    const wall = ms - o * 60_000;
    for (let j = 1; j <= before - o; j++) if (fieldsMatch(c, new Date(wall - j * 60_000))) return true;
  }
  return false;
}

const MINUTE = 60_000;
/** How many minutes back a long outage looks for a missed fire time. */
const CRON_LOOKBACK_MIN = 366 * 24 * 60;
/** A cron fire time found within this long after it is "on time". */
export const CRON_TOLERANCE_MS = 2 * MINUTE;

/** The latest minute (minutes since the epoch) in `(afterMinute, now]` that the expression matches, or null. */
export function latestCronSlot(c: CronExpr, nowMs: number, afterMinute: number): number | null {
  const nowMin = Math.floor(nowMs / MINUTE);
  const lowest = Math.max(afterMinute + 1, nowMin - CRON_LOOKBACK_MIN);
  for (let m = nowMin; m >= lowest; m--) if (cronMatches(c, new Date(m * MINUTE))) return m;
  return null;
}

/** Number of fire times strictly between two minutes (counts at most 1000). */
function countCron(c: CronExpr, fromMin: number, toMin: number): number {
  let n = 0;
  for (let m = fromMin + 1; m < toMin && n < 1000; m++) if (cronMatches(c, new Date(m * MINUTE))) n++;
  return n;
}

/**
 * The decision for a cron schedule. `scannedTo` is the last minute the caller already searched without a match (a cache, so a yearly
 * expression is not searched again on every round). The first run of a schedule only fires when a fire time is within the tolerance.
 */
export function planCron(c: CronExpr, missedPolicy: ScheduleSpec['missedPolicy'], lastSlot: number | null, nowMs: number, scannedTo: number | null): SchedulePlan {
  const after = Math.max(lastSlot ?? Math.floor((nowMs - CRON_TOLERANCE_MS) / MINUTE), scannedTo ?? -Infinity);
  const slot = latestCronSlot(c, nowMs, after);
  if (slot === null) return { action: 'none' };
  const lateMs = nowMs - slot * MINUTE;
  if (lastSlot === null) return { action: 'fire', slot, late: false, missed: 0 };
  const missed = countCron(c, lastSlot, slot);
  if (missedPolicy === 'skip' && lateMs > CRON_TOLERANCE_MS) return { action: 'skip', slot, lateMs, missed };
  return { action: 'fire', slot, late: lateMs > CRON_TOLERANCE_MS, missed };
}
