// lease-reclaim.md 7: reclaimMode replaces the boolean reclaimable; a leftover reclaimable is refused with the replacement named.
import { describe, expect, it } from 'vitest';
import { FORMAT_VERSIONS, ResourceDefSchema } from '../src/index.js';

const file = (extra: Record<string, unknown>) => ({ schemaVersion: FORMAT_VERSIONS.config, id: 'r', plugin: 'machine', capacity: 1, readCapacity: 1, startWithinMin: null, ...extra });

describe('ResourceDef reclaimMode', () => {
  it('accepts off, warn and on, and none', () => {
    for (const m of ['off', 'warn', 'on']) expect(ResourceDefSchema.safeParse(file({ reclaimMode: m })).success, m).toBe(true);
    expect(ResourceDefSchema.safeParse(file({})).success).toBe(true);
    expect(ResourceDefSchema.safeParse(file({ reclaimMode: 'maybe' })).success).toBe(false);
  });

  it('refuses a leftover reclaimable and names the replacement', () => {
    for (const v of [true, false]) {
      const r = ResourceDefSchema.safeParse(file({ reclaimable: v }));
      expect(r.success).toBe(false);
      expect(JSON.stringify(r.error?.issues)).toContain('reclaimMode');
    }
  });
});
