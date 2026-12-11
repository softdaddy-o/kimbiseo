import { describe, expect, it } from 'vitest';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';

describe('channel-fake', () => {
  it('passes the channel conformance suite', async () => {
    const reg = await createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/channel-fake' }] });
    const results = await runConformance(reg, 'fake');
    expect(results.length).toBeGreaterThan(0);
    expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
  });
});
