// `kim wake`: reading the time words of the command line, and showing a wake. Pure functions, so the rules are tested without a server (roadmap WK).

const UNIT_SEC: Record<string, number> = { m: 60, h: 3600, d: 86_400, w: 604_800 };
export const WAKE_MIN_SEC = 300;
export const WAKE_MAX_SEC = 31_536_000;

/** `30m`, `2h`, `1d`, `1w` as seconds, or null when the text is not one of them. */
export function parseDuration(text: string): number | null {
  const m = /^(\d{1,6})\s*([mhdw])$/i.exec(text.trim());
  if (!m) return null;
  return Number(m[1]) * UNIT_SEC[m[2]!.toLowerCase()]!;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** `YYYY-MM-DD HH:MM` in the local time of this machine. */
export function formatLocal(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** `1d`, `2h`, `30m` for a whole number of those units, else seconds. */
export function formatEvery(sec: number): string {
  for (const [u, s] of [['w', 604_800], ['d', 86_400], ['h', 3600], ['m', 60]] as const) if (sec % s === 0) return `${sec / s}${u}`;
  return `${sec}s`;
}

/** The one line that describes a wake, for `kim wake`, `kim show` and `kim ls`. */
export function describeWake(t: { wakeAt: string | null; wakeEverySec: number | null; wakeNote: string | null }): string | null {
  if (t.wakeAt === null) return null;
  return `${formatLocal(t.wakeAt)}${t.wakeEverySec !== null ? ` every ${formatEvery(t.wakeEverySec)}` : ''}${t.wakeNote ? ` - ${t.wakeNote}` : ''}`;
}

/**
 * A point in time as an ISO UTC string, from what a person types: a full ISO time (with Z or an offset), a local `YYYY-MM-DD[T ]HH:MM[:SS]`,
 * a local `YYYY-MM-DD` (09:00), `tomorrow [HH:MM]` (default 09:00) or `HH:MM` (its next occurrence). Local means the time zone of this machine.
 */
export function parseWhen(text: string, now: Date): string | null {
  const t = text.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(t)) {
    const ms = Date.parse(t);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  const local = (y: number, mo: number, d: number, h: number, mi: number, s = 0): string | null => {
    if (h > 23 || mi > 59 || s > 59 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const x = new Date(y, mo - 1, d, h, mi, s);
    // a date that does not exist (31 February) rolls over: refuse it
    return x.getFullYear() === y && x.getMonth() === mo - 1 && x.getDate() === d ? x.toISOString() : null;
  };
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(t);
  if (m) return local(+m[1]!, +m[2]!, +m[3]!, m[4] === undefined ? 9 : +m[4], m[5] === undefined ? 0 : +m[5], m[6] === undefined ? 0 : +m[6]);
  m = /^tomorrow(?:\s+(\d{1,2}):(\d{2}))?$/i.exec(t);
  if (m) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    return local(d.getFullYear(), d.getMonth() + 1, d.getDate(), m[1] === undefined ? 9 : +m[1], m[2] === undefined ? 0 : +m[2]);
  }
  m = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (m) {
    let at = local(now.getFullYear(), now.getMonth() + 1, now.getDate(), +m[1]!, +m[2]!);
    if (at !== null && Date.parse(at) <= now.getTime()) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      at = local(d.getFullYear(), d.getMonth() + 1, d.getDate(), +m[1]!, +m[2]!);
    }
    return at;
  }
  return null;
}
