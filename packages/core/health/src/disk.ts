import { DISK_PREFIX, diskKey, parseDiskKey } from '@kimbiseo/contracts';
import type { HealthLevel, HealthScoreSignal } from '@kimbiseo/contracts';

export { DISK_PREFIX, diskKey, parseDiskKey };

// ---- disk signals derived from external values (core 4.9, core-extensions 4.15.15) -------------------------------------------------
// The measured value is the free space of one drive of one machine, in GiB (`health.external`, id `machine.disk_free_gib:<machine>:<drive>`).
// Everything else (level, view, alert) is derived from it and never stored. The direction is `below`: less free space is worse.

export const DISK_MODULE = 'machines';
/** A sample older than this is not a measurement any more: the signal is `unknown` and unavailable (a failed collector stays silent, it never turns yellow). */
export const DISK_STALE_MS = 30 * 60_000;
/** A drive counts as recovered at this much above its larger threshold, max(yellow, red) (the alerter then lets the next drop alert again). */
export const DISK_RECOVER_GIB = 5;

export interface ExternalInput {
  id: string;
  value: number;
  at: string;
  source: string;
}

export interface DiskRule {
  yellow?: number | undefined;
  red?: number | undefined;
}

const round = (n: number): number => Math.round(n * 10) / 10;

/**
 * One signal per measured drive. Thresholds come from `health.json` under the same id. A drive with no threshold is measured and shown but never alerts
 * (`unknown`, unavailable). `red` above `yellow` is read as written: red is checked first.
 */
export function diskSignals(external: readonly ExternalInput[], rules: Record<string, DiskRule>, now: Date): HealthScoreSignal[] {
  const out: HealthScoreSignal[] = [];
  const computedAt = now.toISOString();
  for (const e of [...external].sort((a, b) => a.id.localeCompare(b.id))) {
    const key = parseDiskKey(e.id);
    if (!key) continue;
    const rule = rules[e.id];
    const hasRule = rule !== undefined && (rule.yellow !== undefined || rule.red !== undefined);
    const yellow = rule?.yellow ?? 0;
    const red = rule?.red ?? 0;
    const where = `${key.machine} ${key.drive}:`;
    const stale = now.getTime() - Date.parse(e.at) > DISK_STALE_MS;
    let level: HealthLevel;
    let value: number | null = e.value;
    let note: string | null = null;
    let unavailable = false;
    const reasons: HealthScoreSignal['reasons'] = [];
    if (stale) {
      level = 'unknown';
      value = null;
      unavailable = true;
      note = `${where} the last sample (${round(e.value)} GiB at ${e.at}) is older than ${DISK_STALE_MS / 60_000} minutes`;
    } else if (!hasRule) {
      level = 'unknown';
      unavailable = true;
      note = `${where} measured, no thresholds are set in health.json`;
    } else {
      level = e.value < red ? 'red' : e.value < yellow ? 'yellow' : 'green';
      if (level !== 'green') reasons.push({ note: `${where} ${round(e.value)} GiB free, below ${level === 'red' ? red : yellow} GiB (${level})` });
    }
    out.push({
      id: e.id,
      module: DISK_MODULE,
      value,
      unit: 'GiB',
      level,
      thresholds: { yellow, red, direction: 'below' },
      window: 'now',
      reasons,
      note,
      unavailable,
      sampledAt: e.at,
      computedAt,
    });
  }
  return out;
}
