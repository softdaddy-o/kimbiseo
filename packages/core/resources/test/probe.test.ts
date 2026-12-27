import { describe, expect, it } from 'vitest';
import { createProbe, PROBE_AGE, PROBE_FORGET_MS, PROBE_PAUSE } from '../src/probe.js';
import type { Check } from '../src/probe.js';

const settle = () => new Promise((r) => setImmediate(r));
const check = <T>(key: string, run: () => Promise<T>, isSilent?: (v: T) => boolean): Check<T> => ({ key, name: key, run, ...(isSilent ? { isSilent } : {}) });
const world = (timeoutMs?: number) => {
  const t = { ms: 1_000_000 };
  return { t, p: createProbe({ nowMs: () => t.ms, ...(timeoutMs ? { timeoutMs } : {}) }) };
};

describe('probe: a check beside the rounds', () => {
  it('a check that never ends holds nobody up and is not started twice', async () => {
    const { t, p } = world();
    let starts = 0;
    for (let i = 0; i < 5; i++) {
      p.ask(check('m', () => (starts++, new Promise<never>(() => undefined))));
      expect(p.read('m', { maxAgeMs: PROBE_AGE.grantMs })).toEqual({ state: 'old', last: null, startedAtMs: null });
      t.ms += PROBE_PAUSE.silentMaxMs;
      await settle();
    }
    expect(starts).toBe(1);
  });

  it('the age counts from the start of the check, not from its end', async () => {
    const { t, p } = world();
    let end: (v: string) => void = () => undefined;
    p.ask(check('m', () => new Promise<string>((r) => (end = r))));
    await settle();
    const started = t.ms;
    t.ms += PROBE_AGE.grantMs + 1;
    end('up');
    await settle();
    expect(p.read('m', { maxAgeMs: PROBE_AGE.grantMs })).toEqual({ state: 'old', last: 'up', startedAtMs: started });
    expect(p.read('m', { maxAgeMs: PROBE_AGE.endMs })).toEqual({ state: 'ok', value: 'up', startedAtMs: started });
  });

  it('a check from before the grant does not count for it', async () => {
    const { t, p } = world();
    p.ask(check('m', async () => 'up'));
    await settle();
    expect(p.read('m', { maxAgeMs: PROBE_AGE.endMs, sinceMs: t.ms + 1 }).state).toBe('old');
    expect(p.read('m', { maxAgeMs: PROBE_AGE.endMs, sinceMs: t.ms }).state).toBe('old'); // the same millisecond: the order is not known
    expect(p.read('m', { maxAgeMs: PROBE_AGE.endMs, sinceMs: t.ms - 1 }).state).toBe('ok');
    const mark = p.mark();
    expect(p.read('m', { maxAgeMs: PROBE_AGE.endMs, sinceMark: mark - 1 }).state).toBe('ok');
    expect(p.read('m', { maxAgeMs: PROBE_AGE.endMs, sinceMark: mark }).state).toBe('old');
  });

  it('what does not answer is asked again with growing pauses up to the limit, and normally once it answers', async () => {
    const { t, p } = world();
    const starts: number[] = [];
    let up = false;
    const run = async () => (starts.push(t.ms), up);
    const pass = async (sec: number) => {
      for (let i = 0; i < sec; i++) {
        p.ask(check('m', run, (v) => !v));
        await settle();
        t.ms += 1000;
      }
    };
    await pass(260);
    const gaps = starts.slice(1).map((s, i) => (s - starts[i]!) / 1000);
    expect(gaps).toEqual([10, 20, 40, 60, 60, 60]);
    up = true;
    starts.length = 0;
    await pass(100);
    const after = starts.slice(1).map((s, i) => (s - starts[i]!) / 1000);
    expect(after.length).toBeGreaterThan(2);
    expect(after.every((g) => g === 10)).toBe(true);
  });

  it('a check over its time has failed; the question is asked again after the pause, and a late answer of the first call changes nothing', async () => {
    const { t, p } = world(20);
    const answers: Array<(v: string) => void> = [];
    const ask = () => p.ask(check('m', () => new Promise<string>((r) => answers.push(r))));
    ask();
    t.ms += PROBE_PAUSE.silentMaxMs; // the check takes as long as its limit: the pause begins at its end
    await new Promise((r) => setTimeout(r, 40));
    expect(p.read('m', { maxAgeMs: Number.POSITIVE_INFINITY }).state).toBe('failed');
    ask();
    await settle();
    expect(answers).toHaveLength(1); // the pause
    t.ms += PROBE_PAUSE.normalMs;
    ask();
    await settle();
    expect(answers).toHaveLength(2);
    answers[1]!('new');
    await settle();
    answers[0]!('late');
    await settle();
    expect(p.read('m', { maxAgeMs: PROBE_AGE.grantMs })).toEqual({ state: 'ok', value: 'new', startedAtMs: t.ms });
  });

  it('commands do not wait for the pause, but while an earlier call still hangs they do not start another one before it', async () => {
    const { t, p } = world(20);
    const answers: Array<(v: string) => void> = [];
    const c = check('m', () => new Promise<string>((r) => answers.push(r)));
    for (let i = 0; i < 4; i++) await p.fresh(c, 1000);
    expect(answers).toHaveLength(1);
    t.ms += PROBE_PAUSE.normalMs;
    await p.fresh(c, 1000);
    expect(answers).toHaveLength(2);
    for (const a of answers) a('late');
    await settle();
    const now = p.fresh(c, 1000); // nothing hangs any more: at once
    await settle();
    answers[2]!('up');
    await now;
    expect(p.read('m', { maxAgeMs: PROBE_AGE.grantMs })).toMatchObject({ state: 'ok', value: 'up' });
  });

  it('a failure and a check over its time are failed results with their reason', async () => {
    const { p } = world(20);
    p.ask(check('a', async () => { throw new Error('no list'); }));
    p.ask(check('b', () => new Promise<never>(() => undefined)));
    await new Promise((r) => setTimeout(r, 80));
    expect(p.read('a', { maxAgeMs: 1000 })).toMatchObject({ state: 'failed', failure: 'no list' });
    expect(p.read('b', { maxAgeMs: 1000 })).toMatchObject({ state: 'failed', failure: 'no answer after 20 ms' });
  });

  it('a command waits for a check that starts after it, not for one already on its way', async () => {
    const { t, p } = world();
    let end: (v: string) => void = () => undefined;
    p.ask(check('m', () => new Promise<string>((r) => (end = r))));
    await settle();
    t.ms += 5;
    const f = p.fresh(check('m', async () => 'new'), 2000);
    end('old');
    await f;
    expect(p.read('m', { maxAgeMs: 0 })).toMatchObject({ state: 'ok', value: 'new', startedAtMs: t.ms });
    await p.fresh(check('n', () => new Promise<never>(() => undefined)), 20);
    expect(p.read('n', { maxAgeMs: 0 })).toEqual({ state: 'old', last: null, startedAtMs: null });
  });

  it('commands that ask together share one new check', async () => {
    const { p } = world();
    let n = 0;
    const c = check('m', async () => {
      await settle();
      return ++n;
    });
    p.ask(c);
    const mark = p.mark();
    await Promise.all([p.fresh(c, 2000), p.fresh(c, 2000), p.fresh(c, 2000)]);
    expect(n).toBe(2);
    expect(p.read('m', { maxAgeMs: 1000, sinceMark: mark })).toMatchObject({ state: 'ok', value: 2 });
  });

  it('names what had no good result for a time, also when it never had one, and forgets what nobody asks for', async () => {
    const { t, p } = world();
    const bad = check('bad', async () => { throw new Error('x'); });
    const good = check('good', async () => 1);
    const down = check('down', async () => 'unreachable', () => true); // does not answer, and that was read
    const blind: Check<string> = { ...check('blind', async () => 'unreadable', () => true), isUnread: () => true };
    for (let i = 0; i < 60; i++) {
      p.ask(bad);
      p.ask(down);
      p.ask(blind);
      p.ask(good);
      await settle();
      t.ms += PROBE_PAUSE.normalMs;
    }
    expect(p.without(600_000)).toEqual(['bad', 'blind']);
    t.ms += PROBE_FORGET_MS;
    expect(p.without(600_000)).toEqual([]);
    p.ask(good);
    expect(p.read('bad', { maxAgeMs: Number.POSITIVE_INFINITY })).toEqual({ state: 'old', last: null, startedAtMs: null });
  });

  it('inline, two checks at once: the one that started later stays, also when it ends first', async () => {
    const p = createProbe({ nowMs: () => 5, inline: true });
    let end: (v: string) => void = () => undefined;
    const first = p.ask(check('m', () => new Promise<string>((r) => (end = r))));
    await settle();
    await p.ask(check('m', async () => 'later'));
    end('earlier');
    await first;
    expect(p.read('m', { maxAgeMs: 0 })).toMatchObject({ state: 'ok', value: 'later' });
  });

  it('inline, the check is made for the question that is asked', async () => {
    let n = 0;
    const p = createProbe({ nowMs: () => 5, inline: true });
    await p.ask(check('m', async () => ++n));
    await p.ask(check('m', async () => ++n));
    expect(p.read('m', { maxAgeMs: 0, sinceMs: 5 })).toEqual({ state: 'ok', value: 2, startedAtMs: 5 });
  });
});
