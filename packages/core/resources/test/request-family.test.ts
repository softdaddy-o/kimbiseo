import { describe, expect, it } from 'vitest';
import { requestFamily, supersedes } from '@kimbiseo/resources';

describe('R9 supersede family', () => {
  it('drops the last digits-only segment; a list id or an id without one is its own family', () => {
    expect(requestFamily('k7-stone-1-bin')).toBe('k7-stone-bin');
    expect(requestFamily('k7-stone-12')).toBe('k7-stone');
    expect(requestFamily('T-4032')).toBe('T');
    expect(requestFamily('holder')).toBe('holder');
    expect(requestFamily('["T-4032","k9-ajk-1"]')).toBe('["T-4032","k9-ajk-1"]');
  });

  it('only a retry of the same request supersedes', () => {
    expect(supersedes('k7-stone-2-bin', 'k7-stone-1-bin')).toBe(true);
    expect(supersedes('k7-pp-2-bin', 'k7-stone-1-bin')).toBe(false);
    expect(supersedes('k7-stone-1-bin', 'k7-stone-1-bin')).toBe(false);
    expect(supersedes('k1-new', '["T-1","k1-old"]')).toBe(false);
  });
});
