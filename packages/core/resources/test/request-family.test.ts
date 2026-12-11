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

  it('a task part with digits does not split a family: T-4032-1 and T-4032-2 are one family', () => {
    expect(requestFamily('T-4032-1')).toBe('T-4032');
    expect(requestFamily('T-4032-2')).toBe('T-4032');
    expect(supersedes('T-4032-2', 'T-4032-1')).toBe(true);
  });

  it('the default key of the CLI keeps the session, resources and mode as the family, also for a session id with dashes and digits', () => {
    expect(requestFamily('sess-a-1:m1+m2:exclusive-17653000000001234')).toBe('sess-a-1:m1+m2:exclusive');
    expect(requestFamily('sess-7:m1:write-17653000000009999')).toBe('sess-7:m1:write');
    expect(supersedes('sess-7:m1:write-17653000000009999', 'sess-7:m1:write-17653000000001234')).toBe(true);
    expect(supersedes('sess-7:m1:read-17653000000009999', 'sess-7:m1:write-17653000000001234')).toBe(false);
  });

  it('only a retry of the same request supersedes', () => {
    expect(supersedes('k7-stone-2-bin', 'k7-stone-1-bin')).toBe(true);
    expect(supersedes('k7-pp-2-bin', 'k7-stone-1-bin')).toBe(false);
    expect(supersedes('k7-stone-1-bin', 'k7-stone-1-bin')).toBe(false);
    expect(supersedes('k1-new', '["T-1","k1-old"]')).toBe(false);
  });
});
