import type { Backend } from './backend.js';

// The polling core of `kim grant wait`, apart from the printing, so that the contract can be tested with a backend that fails: a failed read is never an answer
// about the request, so it never ends a wait as "done" and never takes back a grant that was already seen (#2089).

type Resources = Pick<Backend['resources'], 'requestStatus' | 'heartbeat'>;
export type GrantStatus = Awaited<ReturnType<Resources['requestStatus']>>;

export type WaitResult =
  /** The request is refused (an id no lease carries). */
  | { kind: 'refused'; status: GrantStatus }
  /** The request was granted or ended. `shown` is the status to print (the re-read after the arrival counts as a start; the first answer when that re-read fails). */
  | { kind: 'event'; status: GrantStatus; shown: GrantStatus; refusals: Array<{ leaseId: string; refusal: string }> }
  /** The deadline passed with the request still open. */
  | { kind: 'timeout'; status: GrantStatus }
  /** The caller asked to stop waiting (`aborted` returned true): the request is still as it was, the caller decides what to do with it. */
  | { kind: 'aborted' }
  /** The deadline passed and the status could not be read the whole time: nothing is known about the request. */
  | { kind: 'unreadable'; readError: string };

export async function waitForGrant(
  res: Resources,
  key: string,
  o: { session: string | undefined; until: number; now: () => number; sleep: (ms: number) => Promise<void>; aborted?: () => boolean },
): Promise<WaitResult> {
  // lease-reclaim.md 6: a waiter says it is alive on its queued leases about once a minute, so the server judges this request by its own sign of life.
  let lastBeat = Number.NEGATIVE_INFINITY;
  for (;;) {
    if (o.aborted?.()) return { kind: 'aborted' };
    let status: GrantStatus | null = null;
    let readError = '';
    try {
      status = await res.requestStatus({ requestKey: key });
    } catch (e) {
      readError = (e as Error).message;
    }
    if (status === null) {
      if (o.now() >= o.until) return { kind: 'unreadable', readError };
      await o.sleep(1000);
      continue;
    }
    if (status.refusal) return { kind: 'refused', status };
    if (o.session && o.now() - lastBeat >= 60_000) {
      lastBeat = o.now();
      for (const l of status.leases.filter((x) => x.state === 'requested')) {
        try {
          await res.heartbeat({ leaseId: l.id, caller: { sessionId: o.session } });
        } catch {
          // a failed sign of life never fails the wait
        }
      }
    }
    if (status.event) {
      const refusals: Array<{ leaseId: string; refusal: string }> = [];
      let shown = status;
      // The holder that waits for its grant has it the moment this returns: that counts as its start (occupancy-v2.md, R8), like a first heartbeat.
      if (status.event === 'granted' && o.session) {
        for (const l of status.leases.filter((x) => x.state === 'granted')) {
          try {
            const r = await res.heartbeat({ leaseId: l.id, caller: { sessionId: o.session } });
            if (!r.ok) refusals.push({ leaseId: l.id, refusal: r.refusal ?? `not-${r.state ?? 'found'}` });
          } catch {
            // a failed sign of life never fails the wait: the grant is still the holder's
          }
        }
        try {
          shown = await res.requestStatus({ requestKey: key });
        } catch {
          // a failed re-read never takes back a grant that was seen: print the answer already read
        }
      }
      return { kind: 'event', status, shown, refusals };
    }
    if (o.now() >= o.until) return { kind: 'timeout', status };
    await o.sleep(1000);
  }
}
