import { describe, expect, it } from 'vitest';
import { transitionNext } from '../src/refusal-hints.js';

describe('transitionNext', () => {
  it('not-decider names the acting session and the two ways forward', () => {
    expect(transitionNext('not-decider', 'abc')).toMatch(/acts as session abc.*task page.*coordinator/);
    expect(transitionNext('not-decider', undefined)).toMatch(/acts as a session/);
  });
  it('other reasons have no hint', () => {
    expect(transitionNext('not-held', 'abc')).toBeNull();
    expect(transitionNext(null, undefined)).toBeNull();
  });
});
