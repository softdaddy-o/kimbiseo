import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { processState, processStartTime } from '@kimbiseo/contracts';
import type { Backend } from './backend.js';

// The loop of `kim grant keepalive` (lease-reclaim.md 6.3), apart from the process handling, so that its transition table can be tested with fakes.
// A machine resource shows no process of its own: this loop speaks for the job process by beating the granted leases of the request while the job lives.

type Resources = Pick<Backend['resources'], 'requestStatus' | 'heartbeat'>;
export type JobState = 'alive' | 'dead' | 'unknown';
export type KeepaliveEnd = 'lease-ended' | 'job-exited' | 'unreadable-job-limit' | 'refused';

export interface KeepaliveOptions {
  key: string;
  session: string;
  intervalMs: number;
  maxUnknownMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  jobState: () => Promise<JobState>;
  /** What each beat says about the lease besides "alive" (`grant run`: the command is working and a job is open). */
  beat?: { phase?: 'idle' | 'working' | 'critical'; jobOpen?: boolean };
  /** Called once per tick with what happened, for the log line of a foreground run. */
  onTick?: (t: { state: JobState; beaten: number }) => void;
}

export interface KeepaliveResult {
  end: KeepaliveEnd;
  beats: number;
  refusal?: string;
}

export async function runKeepalive(res: Resources, o: KeepaliveOptions): Promise<KeepaliveResult> {
  const startedAt = o.now();
  let beats = 0;
  for (;;) {
    let leases: Array<{ id: string; state: string }> | null = null;
    try {
      leases = (await res.requestStatus({ requestKey: o.key })).leases;
    } catch {
      leases = null; // transport: the server's silence says nothing about the job (step 6)
    }
    if (leases !== null && !leases.some((l) => l.state === 'granted')) return { end: 'lease-ended', beats };
    let state: JobState;
    try {
      state = await o.jobState();
    } catch {
      state = 'unknown';
    }
    if (state === 'dead') return { end: 'job-exited', beats };
    if (state === 'unknown' && o.now() - startedAt >= o.maxUnknownMs) return { end: 'unreadable-job-limit', beats };
    let beaten = 0;
    for (const l of (leases ?? []).filter((x) => x.state === 'granted')) {
      try {
        const r = await res.heartbeat({ leaseId: l.id, caller: { sessionId: o.session }, ...(o.beat?.phase ? { phase: o.beat.phase } : {}), ...(o.beat?.jobOpen !== undefined ? { jobOpen: o.beat.jobOpen } : {}) });
        if (r.ok) {
          beaten++;
          beats++;
        } else if (r.refusal) return { end: 'refused', beats, refusal: r.refusal };
        else return { end: 'lease-ended', beats }; // not refused by a rule, simply no longer granted
      } catch {
        // transport: keep the schedule
      }
    }
    o.onTick?.({ state, beaten });
    // a job that cannot be read is followed only up to its limit: the sleep never runs past it, so the stop is at the limit, not one interval after it
    await o.sleep(state === 'unknown' ? Math.max(0, Math.min(o.intervalMs, startedAt + o.maxUnknownMs - o.now())) : o.intervalMs);
  }
}

/** The job state of one pid, with its birth read once at the start (pid reuse reads `dead`; an unreadable birth reads `unknown`, never `dead`). */
export async function jobStateReader(pid: number, probe: { startTime: typeof processStartTime; state: typeof processState } = { startTime: processStartTime, state: processState }): Promise<() => Promise<JobState>> {
  const born = await probe.startTime(pid);
  return async () => {
    const s = await probe.state(pid, born);
    return s === 'dead' ? 'dead' : s === 'alive' ? 'alive' : 'unknown';
  };
}

/** Starts this same command again, detached and hidden (no console window, no agent turn), and returns the pid of the background process. */
/** The program of this package (the file next to this one), not the entry of whatever process runs the command: a test host or a wrapper has another `argv[1]`. */
export const CLI_ENTRY = ((): string => {
  const beside = fileURLToPath(new URL('./bin.js', import.meta.url));
  if (existsSync(beside)) return beside;
  // run from source (a test host): the built program of the same package
  return fileURLToPath(new URL('../dist/bin.js', import.meta.url));
})();

export function spawnKeepalive(entry: string, args: string[], start: typeof spawn = spawn): number | null {
  const child = start(process.execPath, [entry, ...args], { detached: true, stdio: 'ignore', windowsHide: true, env: process.env });
  child.unref();
  return child.pid ?? null;
}
