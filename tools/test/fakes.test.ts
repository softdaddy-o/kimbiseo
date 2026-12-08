import { describe, expect, it } from 'vitest';
import { PluginSlot } from '@kimbiseo/contracts';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';

/**
 * The scripted fake (or the in-memory plugin that plays that part) for every slot. A test that needs a slot
 * loads this plugin through the registry; it never builds a stand-in by hand. A new slot fails this test until
 * it gets a row here.
 */
export const FAKES: Record<PluginSlot, string> = {
  provider: '@kimbiseo/provider-fake',
  storage: '@kimbiseo/storage-memory',
  transport: '@kimbiseo/transport-inproc',
  tracker: '@kimbiseo/tracker-fake',
  policy: '@kimbiseo/policy-content',
  workspace: '@kimbiseo/workspace-none',
  resource: '@kimbiseo/resource-fake',
  usage: '@kimbiseo/usage-fake',
  judgment: '@kimbiseo/judgment-fake',
};

describe('the fake of every slot', () => {
  it('has a row for every slot', () => {
    expect(Object.keys(FAKES).sort()).toEqual([...PluginSlot.options].sort());
  });

  for (const [slot, pkg] of Object.entries(FAKES)) {
    it(`${slot}: ${pkg} loads and passes its conformance suite`, async () => {
      const registry = await createTestRegistry({ plugins: [{ id: 'f', package: pkg }] });
      expect(registry.failures).toEqual([]);
      expect(registry.list()).toEqual([expect.objectContaining({ id: 'f', slot, status: 'loaded' })]);
      const results = await runConformance(registry, 'f');
      expect(results.length).toBeGreaterThan(0);
      expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
    });
  }
});
