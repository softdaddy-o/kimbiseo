import { describe, expect, it } from 'vitest';
import { readWithin, shareNext } from '@kimbiseo/contracts';

describe('shareNext: one reading at a time for many callers', () => {
  it('a caller during a reading gets the next one, shared by all who wait, and two readings never overlap, not even for a caller that asks again the moment one ends', async () => {
    let at = 0;
    let open = 0;
    let most = 0;
    const read = shareNext(async () => {
      const n = ++at;
      most = Math.max(most, ++open);
      await new Promise((r) => setImmediate(r));
      open--;
      return n;
    });
    const first = read();
    const again = first.then(() => read());
    await Promise.resolve();
    const waiting = [read(), read()];
    expect(await first).toBe(1);
    expect(await Promise.all(waiting)).toEqual([2, 2]);
    await again;
    expect(most).toBe(1);
    expect(await read()).toBe(at);
  });

  it('a failed reading fails for those who shared it and not for the next', async () => {
    let n = 0;
    const read = shareNext(async () => {
      if (++n === 1) throw new Error('no');
      return n;
    });
    const a = read();
    const b = read();
    await expect(a).rejects.toThrow('no');
    expect(await b).toBe(2);
  });
});

describe('readWithin: a reading with a time limit', () => {
  it('a reading that hangs fails at its limit, is not joined by a second call however often it is asked for, and works again once it ended', async () => {
    const ends: Array<(v: number) => void> = [];
    const read = readWithin(() => new Promise<number>((r) => ends.push(r)), 20);
    await expect(read()).rejects.toThrow('no answer after 20 ms');
    for (let i = 0; i < 5; i++) await expect(read()).rejects.toThrow('has still not ended');
    expect(ends).toHaveLength(1);
    ends[0]!(1);
    await new Promise((r) => setImmediate(r));
    const again = read();
    await new Promise((r) => setImmediate(r));
    ends[1]!(2);
    expect(await again).toBe(2);
  });

  it('a failure is passed on, also one that is thrown at once', async () => {
    await expect(readWithin(async () => { throw new Error('no'); }, 20)()).rejects.toThrow('no');
    await expect(readWithin((): Promise<number> => { throw new Error('at once'); }, 20)()).rejects.toThrow('at once');
  });
});
