import { describe, expect, it } from 'vitest';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';

const loaded = (options: Record<string, unknown> = {}) => createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/resource-fake', options }] });

describe('resource-fake through the registry', () => {
  it('loads as a resource plugin', async () => {
    const registry = await loaded();
    expect(registry.failures).toEqual([]);
    expect(registry.list()).toEqual([expect.objectContaining({ id: 'fake', slot: 'resource', status: 'loaded' })]);
  });

  it('passes the whole resource contract suite, with nothing skipped', async () => {
    const results = await runConformance(await loaded(), 'fake');
    expect(results.length).toBeGreaterThanOrEqual(4);
    expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
  });

  it('answers from the scripted world and records bind and stop', async () => {
    const registry = await loaded({ world: { a: { present: true, available: false, busyReason: 'busy' } }, failing: ['b'] });
    const plugin = registry.resources.get('fake') as unknown as { observe(d: { id: string }): Promise<unknown>; stop(d: { id: string }): Promise<unknown>; calls: string[] };
    await expect(plugin.observe({ id: 'a' })).resolves.toEqual({ present: true, available: false, busyReason: 'busy' });
    await expect(plugin.observe({ id: 'c' })).resolves.toEqual({ present: false, available: true });
    await expect(plugin.observe({ id: 'b' })).rejects.toThrow(/cannot observe b/);
    await plugin.stop({ id: 'a' });
    expect(plugin.calls).toEqual(['stop:a']);
  });
});
