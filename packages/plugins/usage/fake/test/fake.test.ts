import { describe, expect, it } from 'vitest';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';

const loaded = (options: Record<string, unknown> = {}) => createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/usage-fake', options }] });

describe('usage-fake through the registry', () => {
  it('loads as a usage reader with the capabilities of its manifest', async () => {
    const registry = await loaded();
    expect(registry.failures).toEqual([]);
    expect(registry.usage.list()).toEqual([{ id: 'fake', providers: ['fake'], windows: ['5h', 'weekly'] }]);
  });

  it('passes the whole usage contract suite, with nothing skipped', async () => {
    const results = await runConformance(await loaded(), 'fake');
    expect(results.length).toBeGreaterThanOrEqual(2);
    expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
  });

  it('gives the scripted readings, nothing for an unknown account, and rejects for a failing one', async () => {
    const registry = await loaded({ readings: { a1: [{ kind: '5h', usedPct: 40 }] }, failing: ['bad'] });
    const reader = registry.usage.get('fake');
    const got = await reader?.readUsage({ id: 'a1', provider: 'fake', options: {} });
    expect(got).toEqual([expect.objectContaining({ kind: '5h', usedPct: 40, resetAt: null, source: 'fake' })]);
    await expect(reader?.readUsage({ id: 'zz', provider: 'fake', options: {} })).resolves.toEqual([]);
    await expect(reader?.readUsage({ id: 'bad', provider: 'fake', options: {} })).rejects.toThrow(/cannot measure bad/);
  });
});
