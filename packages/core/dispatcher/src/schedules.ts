// Periodic jobs (`schedules`, 09 5.6 step 2 and packs.md 1.1). A schedule is data: a fixed interval and a task template.
// Time is cut into slots of `everyMs`; slot n runs from n * everyMs. Whether a slot fires is a pure decision.

export interface ScheduleSpec {
  /** Unique key, `<packId>/<id>` for pack schedules. */
  key: string;
  everyMs: number;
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
export function planSchedule(spec: Pick<ScheduleSpec, 'everyMs' | 'missedPolicy'>, lastSlot: number | null, nowMs: number): SchedulePlan {
  const slot = slotOf(nowMs, spec.everyMs);
  if (lastSlot !== null && slot <= lastSlot) return { action: 'none' };
  const lateMs = nowMs - slot * spec.everyMs;
  const missed = lastSlot === null ? 0 : slot - lastSlot - 1;
  // The very first run of a schedule is on time by definition: there is nothing it could have missed.
  if (lastSlot === null) return { action: 'fire', slot, late: false, missed: 0 };
  if (spec.missedPolicy === 'skip' && lateMs > lateToleranceMs(spec.everyMs)) return { action: 'skip', slot, lateMs, missed };
  return { action: 'fire', slot, late: lateMs > lateToleranceMs(spec.everyMs), missed };
}
