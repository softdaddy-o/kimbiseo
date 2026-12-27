// Readings of the outside world that no round waits for (#2308). A check runs beside the rounds, at most one per key at a time; a caller gets the last result with the
// time the check STARTED, because anything that happened after that moment is not in it. What a result that is too old means is the caller's rule, never decided here.

/** How old a result may be, per rule. Adjusted only from measured ages. */
export const PROBE_AGE = {
  /** Machine grant and user presence. */
  grantMs: 30_000,
  /** Reclaim, leftovers, release and directives. */
  endMs: 60_000,
} as const;

/** Pauses between two checks of one key. */
export const PROBE_PAUSE = {
  /** From the start of a check to the next start, while it is answered. */
  normalMs: 10_000,
  /** The longest pause for something that does not answer, from the end of a check to the next start; the pause doubles up to it. */
  silentMaxMs: 60_000,
} as const;

export const PROBE_TIMEOUT_MS = 60_000;

/** A key nobody asked for during this time is forgotten: nobody needs it, so it is no longer checked and never reported as unread. */
export const PROBE_FORGET_MS = 120_000;

export interface Check<T> {
  /** Holds everything the answer depends on (the definition, the processes asked about), so that a result is never used for another question. */
  key: string;
  /** What a person calls the thing that is checked (the resource id), for the health signal and the trace of a failure. */
  name: string;
  run: () => Promise<T>;
  /** Says that a result, though read, means "does not answer": the next checks come with growing pauses. */
  isSilent?: (v: T) => boolean;
  /** Says that a result holds no reading after all: it is no good check for the health signal. */
  isUnread?: (v: T) => boolean;
}

export interface ProbeNeed {
  /** The oldest start that still counts. */
  maxAgeMs: number;
  /** Only a check that started after this recorded time counts (the grant, the end of the lease). In the same millisecond the order is not known, so it does not count. */
  sinceMs?: number;
  /** Only a check that started after this `mark()` counts (a command in this process). */
  sinceMark?: number;
}

export type ProbeAnswer<T> =
  | { state: 'ok'; value: T; startedAtMs: number }
  | { state: 'failed'; failure: string; startedAtMs: number }
  /** No result that this rule may use. `last` is the last answer there was, for display. */
  | { state: 'old'; last: T | null; startedAtMs: number | null };

interface Entry {
  name: string;
  last: { startedAtMs: number; mark: number; value: unknown; failure: string | null } | null;
  endedAtMs: number;
  /** Calls that ran over the time limit and have still not returned. */
  hanging: number;
  running: Promise<void> | null;
  runningMark: number;
  /** Checks in a row that failed or found nothing that answers. */
  silent: number;
  lastGoodAtMs: number | null;
  firstAskedAtMs: number;
  lastAskedAtMs: number;
}

export interface Probe {
  /**
   * Beside the rounds: starts a check when one is due and returns nothing to wait for. Inline (`inline: true`): runs the check now and returns its end, so that a caller that
   * awaits it reads a result made for this very question.
   */
  ask<T>(check: Check<T>): Promise<void> | undefined;
  /** The last result, judged by the need of one rule. */
  read<T>(key: string, need: ProbeNeed): ProbeAnswer<T>;
  /** For a command of a person: waits for a check that starts now or later, at most `waitMs`. A round never calls it. */
  fresh<T>(check: Check<T>, waitMs: number): Promise<void>;
  /** A place in the order of all checks: every check that starts from now on comes after it. */
  mark(): number;
  /** The names without a good result for `ms`, for the health signal. */
  without(ms: number): string[];
}

export interface ProbeOptions {
  nowMs: () => number;
  timeoutMs?: number;
  inline?: boolean;
  /** Told once per failed check. */
  onFailed?: (name: string, failure: string) => Promise<void> | void;
  /** Told at the end of every check. */
  onResult?: () => void;
}

export function createProbe(o: ProbeOptions): Probe {
  const entries = new Map<string, Entry>();
  const timeoutMs = o.timeoutMs ?? PROBE_TIMEOUT_MS;
  let marks = 0;

  /** When the next check may start. What does not answer may take its whole time limit, so its pause begins at the end of the check. */
  const dueAtMs = (e: Entry): number => {
    if (!e.last) return 0;
    if (e.silent === 0) return e.last.startedAtMs + PROBE_PAUSE.normalMs;
    return e.endedAtMs + Math.min(PROBE_PAUSE.normalMs * 2 ** (e.silent - 1), PROBE_PAUSE.silentMaxMs);
  };

  /** Inline, two commands may check the same thing at once: a result never replaces that of a check that started after it. */
  const later = (e: Entry, mark: number): boolean => e.last !== null && e.last.mark > mark;

  function start<T>(e: Entry, check: Check<T>): Promise<void> {
    const startedAtMs = o.nowMs();
    const mark = ++marks;
    let timer: NodeJS.Timeout | undefined;
    let over = false;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        over = true;
        e.hanging++;
        reject(new Error(`no answer after ${timeoutMs} ms`));
      }, timeoutMs);
      // A server ends when it is told to. A single command must live until its check has an answer or a failure, also when the plugin's call keeps nothing open.
      if (!o.inline) timer.unref();
    });
    const call = Promise.resolve().then(check.run);
    const returned = (): void => {
      if (over) e.hanging--;
    };
    call.then(returned, returned);
    const done = Promise.race([call, limit])
      .then(
        (value) => {
          if (later(e, mark)) return;
          e.last = { startedAtMs, mark, value, failure: null };
          if (!check.isUnread?.(value)) e.lastGoodAtMs = startedAtMs;
          e.silent = check.isSilent?.(value) ? e.silent + 1 : 0;
        },
        async (err: unknown) => {
          const failure = err instanceof Error ? err.message : String(err);
          if (!later(e, mark)) {
            e.last = { startedAtMs, mark, value: null, failure };
            e.silent++;
          }
          // A record of the failure that cannot be written (the store is closing) must not become a second failure.
          await Promise.resolve().then(() => o.onFailed?.(check.name, failure)).catch(() => undefined);
        },
      )
      .finally(() => {
        clearTimeout(timer);
        e.endedAtMs = o.nowMs();
        if (e.running === done) e.running = null;
        try {
          o.onResult?.();
        } catch {
          // Telling the host is a convenience: its next round reads the result anyway.
        }
      });
    e.running = done;
    e.runningMark = mark;
    return done;
  }

  const entryOf = (check: { key: string; name: string }): Entry => {
    const now = o.nowMs();
    for (const [k, e] of entries) if (!e.running && now - e.lastAskedAtMs > PROBE_FORGET_MS) entries.delete(k);
    let e = entries.get(check.key);
    if (!e) entries.set(check.key, (e = { name: check.name, last: null, endedAtMs: 0, hanging: 0, running: null, runningMark: 0, silent: 0, lastGoodAtMs: null, firstAskedAtMs: now, lastAskedAtMs: now }));
    e.lastAskedAtMs = now;
    return e;
  };

  return {
    ask(check) {
      const e = entryOf(check);
      if (o.inline) return start(e, check);
      if (e.running || o.nowMs() < dueAtMs(e)) return undefined;
      void start(e, check);
      return undefined;
    },
    read<T>(key: string, need: ProbeNeed): ProbeAnswer<T> {
      const last = entries.get(key)?.last ?? null;
      if (!last) return { state: 'old', last: null, startedAtMs: null };
      const { startedAtMs } = last;
      // Inline, the check was made for this very question: its duration, and that of the checks beside it, is no age, and in the same millisecond it came after the event.
      const tooOld = !o.inline && o.nowMs() - startedAtMs > need.maxAgeMs;
      const before = need.sinceMs !== undefined && (o.inline ? startedAtMs < need.sinceMs : startedAtMs <= need.sinceMs);
      if (tooOld || before || (need.sinceMark !== undefined && last.mark <= need.sinceMark)) return { state: 'old', last: last.value as T | null, startedAtMs };
      return last.failure !== null ? { state: 'failed', failure: last.failure, startedAtMs } : { state: 'ok', value: last.value as T, startedAtMs };
    },
    async fresh(check, waitMs) {
      const e = entryOf(check);
      let timer: NodeJS.Timeout | undefined;
      const over = new Promise<void>((r) => (timer = setTimeout(r, waitMs)));
      let given = false;
      const asked = marks;
      const work = async (): Promise<void> => {
        // A check that is already on its way started before the command: it is let finish, and does not count. One that another command started meanwhile serves both.
        while (e.running && !given) {
          const mark = e.runningMark;
          await e.running;
          if (mark > asked) return;
        }
        // A command does not wait for the pause, except when an earlier call still hangs: repeated commands must not pile up calls.
        if (!given && !(e.hanging > 0 && o.nowMs() < dueAtMs(e))) await start(e, check);
      };
      await Promise.race([work(), over]);
      given = true;
      clearTimeout(timer);
    },
    mark: () => marks,
    without(ms) {
      const now = o.nowMs();
      const names = [...entries.values()].filter((e) => now - e.lastAskedAtMs <= PROBE_FORGET_MS && now - (e.lastGoodAtMs ?? e.firstAskedAtMs) >= ms).map((e) => e.name);
      return [...new Set(names)].sort();
    },
  };
}
