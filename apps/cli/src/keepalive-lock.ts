import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { START_TOLERANCE_MS, pidExists, processState, processStartTime, sleep } from '@kimbiseo/contracts';

// One keepalive per request (lease-reclaim.md 6.3): a file keyed by the request names the process that beats it. The file is created exclusively, so two starts at once
// cannot both win; a file whose process is gone (or was taken by another process: the birth differs) is stale and is replaced. Nothing here kills a process.

export interface KeepaliveOwner {
  pid: number;
  born: number | null;
  jobPid: number;
  /** When the file was written (epoch ms): the age that bounds a lock whose owner has no readable start time. */
  at: number;
}

/** The longest a keepalive of a lock without a readable start time counts as live: the largest `--max-minutes` (a day). Past it the lock is stale. */
export const UNREADABLE_BIRTH_MAX_AGE_MS = 24 * 3_600_000;

const fileOf = (dir: string, key: string): string => join(dir, `${createHash('sha1').update(key).digest('hex').slice(0, 16)}.json`);

const read = (file: string): KeepaliveOwner | null => {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')) as Partial<KeepaliveOwner>;
    return typeof v.pid === 'number' && typeof v.jobPid === 'number' ? { pid: v.pid, born: typeof v.born === 'number' ? v.born : null, jobPid: v.jobPid, at: typeof v.at === 'number' ? v.at : 0 } : null;
  } catch {
    return null;
  }
};

/**
 * The live keepalive of this request, or null (no file, an unreadable file, a dead owner, a pid now held by another process). With a start time on record the process is the same
 * one only if that start time still matches (when it cannot be read now, the age limit below applies too). Without one (it could not be read) nothing can tell a recycled pid from the owner, so such a lock counts as live only while its pid
 * exists and the file is younger than `maxAgeMs`: an unknown never locks for ever.
 */
export async function liveKeepalive(dir: string, key: string, nowMs: number = Date.now(), maxAgeMs: number = UNREADABLE_BIRTH_MAX_AGE_MS, state: typeof processState = processState): Promise<KeepaliveOwner | null> {
  const o = read(fileOf(dir, key));
  if (!o) return null;
  if (!pidExists(o.pid)) return null;
  const young = nowMs - o.at <= maxAgeMs;
  if (o.born === null) return young ? o : null;
  // A start time on record: `dead` (another start time) is stale, `alive` is the owner, and `unknown` (the start time cannot be read now) falls back to the age limit like a lock without one.
  const now = await state(o.pid, o.born);
  if (now === 'dead') return null;
  if (now === 'alive') return o;
  return young ? o : null;
}

/** Takes the keepalive of the request for `self`, or says who holds it. */
export async function acquireKeepalive(dir: string, key: string, jobPid: number, self: number = process.pid): Promise<{ ok: true; born: number | null } | { ok: false; owner: KeepaliveOwner }> {
  mkdirSync(dir, { recursive: true });
  const file = fileOf(dir, key);
  const mine: KeepaliveOwner = { pid: self, born: await processStartTime(self), jobPid, at: Date.now() };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(file, JSON.stringify(mine), { flag: 'wx' });
      return { ok: true, born: mine.born };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const held = await liveKeepalive(dir, key);
    if (held && held.pid !== self) return { ok: false, owner: held };
    try {
      unlinkSync(file); // stale (dead owner) or our own pid from an earlier run
    } catch {
      // another starter removed it first
    }
  }
  const held = await liveKeepalive(dir, key);
  if (held && held.pid !== self) return { ok: false, owner: held };
  throw new Error('the keepalive file could not be taken');
}

/** The same process: the same pid and, when both start times are known, the same start time (within the reading tolerance); a known one never matches an unknown one. */
export function sameOwner(o: { pid: number; born: number | null }, pid: number, born: number | null): boolean {
  if (o.pid !== pid) return false;
  if (o.born === null || born === null) return o.born === born;
  return Math.abs(o.born - born) <= START_TOLERANCE_MS;
}

/** Gives the keepalive back, only when the file names this very process (pid and start time): a recycled pid never removes another keepalive's file. */
export function releaseKeepalive(dir: string, key: string, self: { pid: number; born: number | null } = { pid: process.pid, born: null }): void {
  const file = fileOf(dir, key);
  const held = read(file);
  if (!held || !sameOwner(held, self.pid, self.born)) return;
  try {
    unlinkSync(file);
  } catch {
    // already gone
  }
}

/**
 * The most a caller waits for a started keepalive to take the request's file: a safety net against a child that hangs, not the measure of "ready". A child that is slow to start (a loaded
 * machine) is waited for; one that has died is noticed at once (`awaitKeepaliveOwner`), so the wait never depends on a guess of how long a start takes.
 */
export const KEEPALIVE_START_CAP_MS = 5 * 60_000;

/**
 * After a detached keepalive was started: waits until it has taken the request's file and returns the owner (which may be another keepalive that won), or until the process that was started is gone
 * (nothing will take the file then: no waiting out the rest of `waitMs`). `waitMs` is the cap of a child that is alive and does not take it; when that runs out, the process that was started is ended (only when its pid and its start time, read right after the start, both still match) and its file, if it made one meanwhile, is removed, so a failed start leaves no keepalive behind.
 */
export async function awaitKeepaliveOwner(dir: string, key: string, child: { pid: number; born: number | null }, o: { waitMs: number; kill?: (pid: number) => void }): Promise<KeepaliveOwner | null> {
  const until = Date.now() + o.waitMs;
  for (;;) {
    const owner = await liveKeepalive(dir, key);
    if (owner) return owner;
    if (Date.now() >= until) break;
    // When the started process no longer exists, no owner will ever appear (a cheap check each round; a recycled pid only makes the wait longer, up to the cap).
    if (!pidExists(child.pid)) break;
    await sleep(100);
  }
  // Only the process that was started is touched: with its start time unknown, or a pid that now belongs to another process, nothing is ended and no file is removed.
  if (child.born !== null && (await processState(child.pid, child.born)) === 'alive') {
    try {
      (o.kill ?? ((p) => process.kill(p)))(child.pid);
    } catch {
      // already gone
    }
    releaseKeepalive(dir, key, child);
  }
  return null;
}
