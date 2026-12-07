import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NAME = /^kimbiseo-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/;

/** The time in the name of a backup folder written by `backupHome`, or null for any other name. */
export function backupTime(name: string): Date | null {
  const m = NAME.exec(name);
  if (!m) return null;
  return new Date(Date.UTC(+(m[1] as string), +(m[2] as string) - 1, +(m[3] as string), +(m[4] as string), +(m[5] as string), +(m[6] as string), +(m[7] as string)));
}

export interface Retention {
  /** Newest backup of each of the last `hourlyHours` hours is kept. Default 24. */
  hourlyHours: number;
  /** Newest backup of each of the last `dailyDays` days is kept. Default 14. */
  dailyDays: number;
}
export const DEFAULT_RETENTION: Retention = { hourlyHours: 24, dailyDays: 14 };

/**
 * Which backups to keep: the newest of every hour for the last day, the newest of every day for the last two weeks,
 * and always the newest of all. Names that are not backup folders are not listed in either result.
 */
export function planRetention(names: string[], now: Date, r: Retention = DEFAULT_RETENTION): { keep: string[]; remove: string[] } {
  const dated = names
    .map((name) => ({ name, at: backupTime(name) }))
    .filter((e): e is { name: string; at: Date } => e.at !== null)
    .sort((a, b) => b.at.getTime() - a.at.getTime());
  const keep = new Set<string>();
  const hours = new Set<number>();
  const days = new Set<number>();
  dated.forEach((e, i) => {
    const t = e.at.getTime();
    const age = now.getTime() - t;
    if (i === 0) keep.add(e.name);
    if (age < r.hourlyHours * HOUR && !hours.has(Math.floor(t / HOUR))) {
      hours.add(Math.floor(t / HOUR));
      keep.add(e.name);
    }
    if (age < r.dailyDays * DAY && !days.has(Math.floor(t / DAY))) {
      days.add(Math.floor(t / DAY));
      keep.add(e.name);
    }
  });
  return { keep: dated.filter((e) => keep.has(e.name)).map((e) => e.name), remove: dated.filter((e) => !keep.has(e.name)).map((e) => e.name) };
}

/** Deletes the backups that the plan does not keep. Returns the folders removed. */
export function pruneBackups(target: string, now: Date, r: Retention = DEFAULT_RETENTION): string[] {
  if (!existsSync(target)) return [];
  const names = readdirSync(target).filter((n) => statSync(join(target, n)).isDirectory());
  const { remove } = planRetention(names, now, r);
  for (const n of remove) rmSync(join(target, n), { recursive: true, force: true });
  return remove;
}

/** Time of the newest backup folder in `target`, or null. */
export function lastBackupTime(target: string): Date | null {
  if (!existsSync(target)) return null;
  const times = readdirSync(target).map(backupTime).filter((d): d is Date => d !== null);
  return times.length === 0 ? null : new Date(Math.max(...times.map((d) => d.getTime())));
}
