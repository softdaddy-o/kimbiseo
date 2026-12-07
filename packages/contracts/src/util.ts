import { ulid } from 'ulid';

export interface Clock {
  /** Current time as a Date. */
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** A clock that never returns the same millisecond twice, so events from one process sort totally. */
export function monotonicClock(base: Clock = systemClock): Clock {
  let last = 0;
  return {
    now() {
      let t = base.now().getTime();
      if (t <= last) t = last + 1;
      last = t;
      return new Date(t);
    },
  };
}

export const iso = (d: Date): string => d.toISOString();

export type IdFactory = () => string;

export const newId: IdFactory = () => ulid();

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export const nullLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

const SECRET_KEYS = /(token|secret|password|api[-_]?key|authorization|cookie)/i;

/** True for property names that usually hold a secret (a string under such a key is treated as one). */
export const isSecretKey = (key: string): boolean => SECRET_KEYS.test(key);
const SECRET_VALUES: RegExp[] = [/sk-[A-Za-z0-9_-]{16,}/g, /gh[pousr]_[A-Za-z0-9]{20,}/g, /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/g];

/** Masks secret-looking keys and values in a JSON-like structure. */
export function redact<T>(value: T): T {
  const walk = (v: unknown, key?: string): unknown => {
    if (key && SECRET_KEYS.test(key) && typeof v === 'string') return '[redacted]';
    if (typeof v === 'string') return SECRET_VALUES.reduce((s, re) => s.replace(re, '[redacted]'), v);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x, k)]));
    }
    return v;
  };
  return walk(value) as T;
}

export function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v as Record<string, unknown>)) deepFreeze(x);
  }
  return v;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Nearest-rank percentile (`health` uses the same function). Null for no values; `p` at or below 0 gives the smallest value and at or above 100 the largest. */
export function percentileOf(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1))] as number;
}
