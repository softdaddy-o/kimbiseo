import type { Backend } from './backend.js';
import { waitForGrant } from './grant-wait.js';
import { runKeepalive } from './keepalive.js';

// `kim grant run` (lease-reclaim.md 6.4): wait for the grant, start the command and beat for it in one process, so that no agent turn sits between the grant and the start.
// The transition table of the document is this function; the process handling (spawn, signals, the lock file) is passed in, so that every row can be tested with fakes.

type Resources = Pick<Backend['resources'], 'requestStatus' | 'heartbeat' | 'release'>;

export interface RunningJob {
  /** Settles once, when the command has ended (also when it could not be started: `error` is then set). */
  exited: Promise<{ code: number | null; signal: string | null; error?: string }>;
  /** Ends the command and its children while it still runs; used when the keepalive fails, so no command runs without a grant. */
  stop?: () => void;
}

export interface GrantRunOptions {
  key: string;
  session: string;
  untilMs: number;
  intervalMs: number;
  keep: boolean;
  now: () => number;
  /** Sleeps `ms`, or less when `wake` settles first (the command ended). */
  sleep: (ms: number, wake?: Promise<unknown>) => Promise<void>;
  /** Takes the request's keepalive file; false when another live keepalive holds it. */
  acquire: () => Promise<boolean>;
  releaseLock: () => void;
  start: () => RunningJob;
  /** The exit code to give when this process was told to stop (SIGINT 130, SIGTERM 143), else null: the wait is then cancelled, and a release says `aborted`. */
  abortCode: () => number | null;
  newCommandId: () => string;
  /** Pauses between the tries of a release that failed by transport (a down server); the tries stop at the end of the list. */
  releaseBackoffMs?: number[];
}

export type GrantRunResult =
  | { started: false; exitCode: number; reason: 'keepalive-exists' | 'unknown-request' | 'wait-timeout' | 'wait-unreadable' | 'ended-before-grant' | 'aborted'; detail?: string; released?: string[]; releaseRefusals?: Array<{ leaseId: string; refusal: string }> }
  | { started: true; exitCode: number; signal: string | null; spawnError?: string; beats: number; grantEnded: string | null; released: string[]; releaseRefusals: Array<{ leaseId: string; refusal: string }> };

const EXIT_SPAWN_FAILED = 127;
/** The grant ended (released, revoked, reclaimed) while the command ran: the command was stopped, this is the exit code (task 2063). */
export const EXIT_GRANT_ENDED = 6;
/** The pauses of a release that cannot reach the server: about a minute in all, then the lease is left to the inactive rule (R11) and the result says so. */
export const DEFAULT_RELEASE_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000];

type Given = { released: string[]; refusals: Array<{ leaseId: string; refusal: string }> };

/**
 * Gives back the leases whose ids were seen when the grant arrived (or, for a cancelled wait, the open leases of the request). The ids do not come from a read at the end, so a
 * server that is down at that moment cannot turn "give back at exit" into "give back nothing". A refusal by a rule is final; a failure by transport is tried again after each pause.
 */
async function giveBack(res: Resources, ids: string[], o: GrantRunOptions, outcome: 'ok' | 'fail' | 'aborted'): Promise<Given> {
  const out: Given = { released: [], refusals: [] };
  const pauses = o.releaseBackoffMs ?? DEFAULT_RELEASE_BACKOFF_MS;
  for (const id of ids) {
    let lastError = '';
    for (let attempt = 0; attempt <= pauses.length; attempt++) {
      try {
        const r = await res.release({ commandId: o.newCommandId(), leaseId: id, reason: 'returned', caller: { sessionId: o.session }, contractProtection: 'free', outcome });
        if (r.refusal) out.refusals.push({ leaseId: id, refusal: r.refusal });
        else out.released.push(id);
        lastError = '';
        break;
      } catch (e) {
        lastError = (e as Error).message;
        if (attempt < pauses.length) await o.sleep(pauses[attempt] as number);
      }
    }
    if (lastError) out.refusals.push({ leaseId: id, refusal: `not released (${lastError}); the inactive rule will take it back` });
  }
  return out;
}

/** The open leases of the request, for a wait that was cancelled (the ids are not known from a grant): one read, tried again like a release. */
async function openLeaseIds(res: Resources, o: GrantRunOptions): Promise<string[]> {
  const pauses = o.releaseBackoffMs ?? DEFAULT_RELEASE_BACKOFF_MS;
  for (let attempt = 0; attempt <= pauses.length; attempt++) {
    try {
      return (await res.requestStatus({ requestKey: o.key })).leases.filter((l) => l.state === 'granted' || l.state === 'requested').map((l) => l.id);
    } catch {
      if (attempt < pauses.length) await o.sleep(pauses[attempt] as number);
    }
  }
  return [];
}

export function exitCodeOf(r: { code: number | null; signal: string | null; error?: string }, signals: Record<string, number>): number {
  if (r.error) return EXIT_SPAWN_FAILED;
  if (r.code !== null) return r.code;
  return r.signal && signals[r.signal] ? 128 + (signals[r.signal] as number) : 1;
}

export async function runGrant(res: Resources, o: GrantRunOptions, signals: Record<string, number>): Promise<GrantRunResult> {
  if (!(await o.acquire())) return { started: false, exitCode: 2, reason: 'keepalive-exists' };
  try {
    const w = await waitForGrant(res, o.key, { session: o.session, until: o.untilMs, now: o.now, sleep: (ms) => o.sleep(ms), aborted: () => o.abortCode() !== null });
    if (w.kind === 'aborted') return cancelled(res, o);
    if (w.kind === 'refused') return { started: false, exitCode: 2, reason: 'unknown-request', detail: w.status.refusal ?? '' };
    if (w.kind === 'unreadable') return { started: false, exitCode: 4, reason: 'wait-unreadable', detail: w.readError };
    if (w.kind === 'timeout') return { started: false, exitCode: 4, reason: 'wait-timeout' };
    if (w.status.event !== 'granted') return { started: false, exitCode: 5, reason: 'ended-before-grant', detail: String(w.status.event ?? '') };
    // The leases of the grant, as seen when it arrived: what is given back at the end, whatever the server does by then.
    const ids = w.status.leases.filter((l) => l.state === 'granted').map((l) => l.id);
    // A stop that came while the grant was arriving: the command is not started under a grant nobody wants.
    if (o.abortCode() !== null) return cancelled(res, o, ids);

    let job: RunningJob | null = null;
    let stopped = false;
    try {
      job = o.start();
      const started = job;
      let done = false;
      void started.exited.then(() => {
        done = true;
      });
      let kaError: { e: unknown } | null = null;
      const ka = runKeepalive(res, {
        key: o.key,
        session: o.session,
        intervalMs: o.intervalMs,
        maxUnknownMs: Number.POSITIVE_INFINITY,
        now: o.now,
        sleep: (ms) => o.sleep(ms, started.exited),
        jobState: async () => (done ? 'dead' : 'alive'),
        beat: { phase: 'working', jobOpen: true },
      }).catch((e: unknown) => {
        // The keepalive broke while the command runs: the command is stopped at once, not left running without a grant.
        kaError = { e };
        stopped = true;
        started.stop?.();
        return null;
      });
      // A grant that ends while the command runs (released, revoked, reclaimed): the command and its children are stopped at once, so nothing runs under no grant.
      let grantLost = false;
      void ka.then((r) => {
        if (r && !done && (r.end === 'lease-ended' || r.end === 'refused')) {
          grantLost = true;
          started.stop?.();
        }
      });
      const exit = await started.exited;
      const kr = await ka; // the next tick sees the command gone
      if (kaError || !kr) throw (kaError as { e: unknown } | null)?.e ?? new Error('keepalive failed');
      const grantEnded = kr.end === 'lease-ended' || kr.end === 'refused' ? (kr.refusal ?? kr.end) : null;

      // The final sign: the command is over. A failed beat never changes the command's exit code.
      for (const id of ids) {
        try {
          await res.heartbeat({ leaseId: id, caller: { sessionId: o.session }, phase: 'idle', jobOpen: false });
        } catch {
          // transport: the lease is then judged by its last beat
        }
      }
      const code = exitCodeOf(exit, signals);
      // A grant that ended meanwhile (reclaimed, released by the owner) has nothing left to give back.
      const given: Given = o.keep || kr.end === 'lease-ended' ? { released: [], refusals: [] } : await giveBack(res, ids, o, o.abortCode() !== null ? 'aborted' : code === 0 ? 'ok' : 'fail');
      const released = given.released;
      const releaseRefusals = given.refusals;
      // A stop that came from us wins: on some systems the child ends with a plain code, not a signal.
      const abort = o.abortCode();
      return { started: true, exitCode: abort ?? (grantLost ? EXIT_GRANT_ENDED : exitCodeOf(exit, signals)), signal: exit.signal, ...(exit.error ? { spawnError: exit.error } : {}), beats: kr.beats, grantEnded, released, releaseRefusals };
    } catch (e) {
      // The start or the keepalive failed: the command is stopped (bounded wait for its end), then the grant is given back, by the ids seen at its arrival.
      if (job?.stop) {
        if (!stopped) job.stop();
        await Promise.race([job.exited, o.sleep(10_000)]).catch(() => undefined);
      }
      if (!o.keep) await giveBack(res, ids, o, 'fail').catch(() => undefined);
      throw e;
    }
  } finally {
    o.releaseLock();
  }
}

/** A wait that was cancelled by a stop signal: the request is withdrawn (its open leases are given back), the command was never started. */
async function cancelled(res: Resources, o: GrantRunOptions, known: string[] = []): Promise<GrantRunResult> {
  const ids = known.length > 0 ? known : await openLeaseIds(res, o);
  const given = await giveBack(res, ids, o, 'aborted');
  return { started: false, exitCode: o.abortCode() ?? 130, reason: 'aborted', released: given.released, releaseRefusals: given.refusals };
}
