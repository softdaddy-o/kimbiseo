import { afterEach, describe, expect, it } from 'vitest';
import { cronMatches, parseCron } from '@kimbiseo/dispatcher';

const saved = process.env.TZ;
afterEach(() => {
  if (saved === undefined) delete process.env.TZ;
  else process.env.TZ = saved;
});

/** Minutes in [from, to) (UTC instants) at which the expression fires, in the given time zone. */
function fires(tz: string, expr: string, fromUtc: string, toUtc: string): string[] {
  process.env.TZ = tz;
  const c = parseCron(expr);
  const out: string[] = [];
  for (let t = Date.parse(fromUtc); t < Date.parse(toUtc); t += 60_000) if (cronMatches(c, new Date(t))) out.push(new Date(t).toISOString().slice(0, 16) + 'Z');
  return out;
}

describe('cron on daylight-saving changes (Vixie rule)', () => {
  it('a wall-clock time that happens twice fires once, at its first occurrence', () => {
    process.env.TZ = 'America/New_York';
    if (new Date(Date.parse('2030-06-01T12:00:00Z')).getTimezoneOffset() !== 240) return; // this runtime ignores TZ changes
    expect(fires('America/New_York', '30 1 * * *', '2030-11-03T04:00:00Z', '2030-11-03T09:00:00Z')).toEqual(['2030-11-03T05:30Z']);
  });

  it('a wall-clock time that is skipped fires in the first minute after the change, and once', () => {
    process.env.TZ = 'America/New_York';
    if (new Date(Date.parse('2030-06-01T12:00:00Z')).getTimezoneOffset() !== 240) return;
    expect(fires('America/New_York', '30 2 * * *', '2030-03-10T04:00:00Z', '2030-03-10T09:00:00Z')).toEqual(['2030-03-10T07:00Z']);
  });

  it('a job with a wildcard minute or hour runs by the wall clock: all four runs of the repeated hour happen', () => {
    process.env.TZ = 'America/New_York';
    if (new Date(Date.parse('2030-06-01T12:00:00Z')).getTimezoneOffset() !== 240) return;
    const got = fires('America/New_York', '*/15 * * * *', '2030-11-03T06:00:00Z', '2030-11-03T07:00:00Z');
    expect(got).toEqual(['2030-11-03T06:00Z', '2030-11-03T06:15Z', '2030-11-03T06:30Z', '2030-11-03T06:45Z']);
  });

  it('ordinary days are unchanged', () => {
    process.env.TZ = 'America/New_York';
    if (new Date(Date.parse('2030-06-01T12:00:00Z')).getTimezoneOffset() !== 240) return;
    expect(fires('America/New_York', '30 9 * * *', '2030-06-01T00:00:00Z', '2030-06-02T00:00:00Z')).toEqual(['2030-06-01T13:30Z']);
  });
});
