import { describe, expect, it } from 'vitest';
import { BUSY, frameDocuments } from '../dist/frame-document.js';

const DOCS: Record<string, string> = { link: '<a href="#/item/1">x</a>', slow: '<table><b>'.repeat(500_000), next: '<p>next</p>' };
const NEXT = { html: '<base target="_blank"><p>next</p>', opensLinks: true };

describe('the served copies of reports are made in a thread of their own', () => {
  it('gives the copy, keeps this thread free, stops a document that takes too long, and goes on with the next one', async () => {
    const read = frameDocuments(async (key) => DOCS[key] ?? null, 1_500);
    expect(await read('link')).toEqual({ html: '<base target="_blank"><a href="/#/item/1" target="_blank" rel="noopener noreferrer">x</a>', opensLinks: true });
    expect(await read('none')).toBeNull();
    let ticks = 0;
    const tick = setInterval(() => ticks++, 20);
    const slow = read('slow');
    const next = read('next');
    expect(await slow).toContain('cannot be shown');
    clearInterval(tick);
    expect(ticks).toBeGreaterThan(20);
    expect(await next).toEqual(NEXT);
  });

  it('shares one result between calls for one report, refuses beyond the limit, and goes on after a failed read or a thread that cannot start', async () => {
    let reads = 0;
    let open = (): void => undefined;
    const gate = new Promise<void>((r) => (open = r));
    const read = frameDocuments(async (key) => {
      reads++;
      await gate;
      if (key === 'broken') throw new Error('disk');
      // a value that no thread can take: starting it throws in the caller
      if (key === 'nostart') return (() => undefined) as unknown as string;
      return DOCS.next!;
    });
    const same = Array.from({ length: 50 }, () => read('a'));
    const broken = read('broken').catch((e: Error) => e.message);
    const nostart = read('nostart');
    const rest = Array.from({ length: 17 }, (_, i) => read(`k${i}`));
    expect(await read('one too many')).toBe(BUSY);
    expect(read('a')).toBe(same[0]);
    open();
    for (const d of await Promise.all(same)) expect(d).toEqual(NEXT);
    expect(await broken).toBe('disk');
    expect(await nostart).toContain('cannot be shown');
    for (const d of await Promise.all(rest)) expect(d).toEqual(NEXT);
    expect(reads).toBe(20);
    expect(await read('one too many')).toEqual(NEXT);
  });
});
