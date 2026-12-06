import type { Clock, IdFactory } from '@kimbiseo/contracts';

export function fixedClock(startIso = '2030-01-01T00:00:00.000Z', stepMs = 1000): Clock & { advance(ms: number): void } {
  let t = new Date(startIso).getTime();
  return {
    now() {
      const d = new Date(t);
      t += stepMs;
      return d;
    },
    advance(ms: number) {
      t += ms;
    },
  };
}

/** Deterministic ids for tests: `prefix-0001`, `prefix-0002`, ... */
export function sequentialIds(prefix = 'id'): IdFactory {
  let n = 0;
  return () => `${prefix}-${String(++n).padStart(4, '0')}`;
}
