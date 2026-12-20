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
  /** The token of the start that wrote it (`--start-token`, made by the caller for each spawn): how a caller knows a lock is its own child's, whatever the clock or the pid. Absent in a lock of an older release. */
  token?: string;
}

/** The longest a keepalive of a lock without a readable start time counts as live: the largest `--max-minutes` (a day). Past it the lock is stale. */
export const UNREADABLE_BIRTH_MAX_AGE_MS = 24 * 3_600_000;

const fileOf = (dir: string, key: string): string => join(dir, `${createHash('sha1').update(key).digest('hex').slice(0, 16)}.json`);

const read = (file: string): KeepaliveOwner | null => {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')) as Partial<KeepaliveOwner>;
    return typeof v.pid === 'number' && typeof v.jobPid === 'number' ? { pid: v.pid, born: typeof v.born === 'number' ? v.born : null, jobPid: v.jobPid, at: typeof v.at === 'number' ? v.at : 0, ...(typeof v.token === 'string' && v.token !== '' ? { token: v.token } : {}) } : null;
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
export async function acquireKeepalive(dir: string, key: string, jobPid: number, self: number = process.pid, token?: string): Promise<{ ok: true; born: number | null } | { ok: false; owner: KeepaliveOwner }> {
  mkdirSync(dir, { recursive: true });
  const file = fileOf(dir, key);
  const mine: KeepaliveOwner = { pid: self, born: await processStartTime(self), jobPid, at: Date.now(), ...(token !== undefined ? { token } : {}) };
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

/** What `awaitKeepaliveOwner` could not decide: the started process still exists but cannot be identified (no start time, or it cannot be read), so it was neither ended nor given up. */
export type KeepaliveWait = KeepaliveOwner | null | 'unverified';

/** The checks of the process that was started, injectable so a test needs no real time: the clock, the sleep, "does the pid exist" and the full pid-and-start-time state. */
export interface KeepaliveWaitDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pidAlive?: (pid: number) => boolean;
  state?: typeof processState;
}

/** The full (pid and start time) check is made once per this many polls: it reads the start time of a process, which costs more than `pidExists`; it catches a recycled pid. */
const FULL_CHECK_EVERY = 50;

/** After a kill, how many 100 ms polls wait for the process to disappear before the end counts as unconfirmed. */
const END_CHECKS = 30;

/**
 * After a detached keepalive was started: waits until it has taken the request's file and returns the owner (which may be another keepalive that won), or until the process that was started is
 * gone (nothing will take the file then: no waiting out the rest of `waitMs`). `waitMs` is the cap for a child that is alive and does not take it. At the cap the outcome matches what is true:
 * a child known to be the one that was started (pid and start time match) is ended and its file removed, `null`; a child that is gone, `null`; a child that exists but cannot be identified is left alone and
 * the answer is `'unverified'`, so the caller says so and does not claim it was ended. Only the process that was started is ever touched.
 */
export async function awaitKeepaliveOwner(dir: string, key: string, child: { pid: number; born: number | null }, o: { waitMs: number; token?: string; kill?: (pid: number) => void } & KeepaliveWaitDeps): Promise<KeepaliveWait> {
  const now = o.now ?? Date.now;
  const nap = o.sleep ?? sleep;
  const alive = o.pidAlive ?? pidExists;
  const stateOf = o.state ?? processState;
  const until = now() + o.waitMs;
  let polls = 0;
  let gone = false;
  for (;;) {
    const owner = await liveKeepalive(dir, key);
    // A lock with a start time on record is a verified live keepalive (this child, or another start that won). A lock without one cannot be told from a recycled pid by pid or by clock: it counts as the
    // ready signal only when it carries the token of THIS start; no token, or another one, is an earlier run's and is not waited on.
    if (owner && (owner.born !== null || (o.token !== undefined && owner.token === o.token))) return owner;
    if (now() >= until) break;
    // When the started process no longer exists, no owner will ever appear. The cheap check runs every poll; the full one now and then, so a recycled pid does not keep the wait going to the cap.
    if (!alive(child.pid)) {
      gone = true;
      break;
    }
    polls += 1;
    if (child.born !== null && polls % FULL_CHECK_EVERY === 0 && (await stateOf(child.pid, child.born)) === 'dead') {
      gone = true;
      break;
    }
    await nap(100);
  }
  if (gone) return null;
  const state = child.born === null ? 'unknown' : await stateOf(child.pid, child.born);
  if (state === 'alive') {
    try {
      (o.kill ?? ((p) => process.kill(p)))(child.pid);
    } catch {
      // a failed kill is judged by whether the process is still there
    }
    // The file is given back only when the process is really gone: a kill that failed, or a process that is still there after it, leaves the lock (it may still be beating) and the answer is `unverified`.
    for (let i = 0; i < END_CHECKS && alive(child.pid); i += 1) await nap(100);
    if (alive(child.pid)) return 'unverified';
    releaseKeepalive(dir, key, child);
    return null;
  }
  if (state === 'dead') return null;
  return 'unverified';
}
