import { describe, expect, it } from 'vitest';
import { fixedClock, sequentialIds } from '@kimbiseo/sdk';

describe('test fixtures', () => {
  it('makes sequential ids', () => {
    const next = sequentialIds('x');
    expect([next(), next()]).toEqual(['x-0001', 'x-0002']);
  });

  it('steps a fixed clock', () => {
    const c = fixedClock('2030-01-01T00:00:00.000Z', 1000);
    expect(c.now().toISOString()).toBe('2030-01-01T00:00:00.000Z');
    expect(c.now().toISOString()).toBe('2030-01-01T00:00:01.000Z');
  });
});
