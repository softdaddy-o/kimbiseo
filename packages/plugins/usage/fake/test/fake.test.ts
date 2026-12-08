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

  it('gives the scripted readings, a default reading per window for an unknown account, and rejects for a failing one', async () => {
    const registry = await loaded({ readings: { a1: [{ kind: '5h', usedPct: 40 }] }, failing: ['bad'] });
    const reader = registry.usage.get('fake');
    const got = await reader?.readUsage({ id: 'a1', provider: 'fake', options: {} });
    expect(got).toEqual([expect.objectContaining({ kind: '5h', usedPct: 40, resetAt: null, source: 'fake' })]);
    await expect(reader?.readUsage({ id: 'zz', provider: 'fake', options: {} })).resolves.toEqual([
      expect.objectContaining({ kind: '5h', usedPct: 10 }),
      expect.objectContaining({ kind: 'weekly', usedPct: 10 }),
    ]);
    await expect(reader?.readUsage({ id: 'bad', provider: 'fake', options: {} })).rejects.toThrow(/cannot measure bad/);
  });

  it('passes the contract suite with scripted readings too, and the default really returns readings', async () => {
    const scripted = await loaded({ readings: { conformance: [{ kind: 'weekly', usedPct: 55, resetAt: '2030-01-01T00:00:00.000Z' }] } });
    expect((await runConformance(scripted, 'fake')).filter((r) => r.status !== 'pass')).toEqual([]);
    const reader = (await loaded()).usage.get('fake');
    expect((await reader?.readUsage({ id: 'conformance', provider: 'fake', options: {} }))?.length).toBeGreaterThan(0);
  });

  it('refuses a scripted window that the manifest does not declare', async () => {
    const registry = await loaded({ readings: { a1: [{ kind: 'monthly', usedPct: 1 }] } });
    expect(registry.failures).toEqual([expect.objectContaining({ id: 'fake' })]);
  });
});
