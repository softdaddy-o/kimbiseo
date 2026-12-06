import { describe, expect, it } from 'vitest';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';

async function loaded() {
  return createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/tracker-fake' }] });
}

describe('tracker-fake through the registry', () => {
  it('loads as a tracker plugin with the capabilities of its manifest', async () => {
    const registry = await loaded();
    expect(registry.failures).toEqual([]);
    expect(registry.list()).toEqual([expect.objectContaining({ id: 'fake', slot: 'tracker', status: 'loaded' })]);
    expect(registry.trackers.list()).toEqual([{ id: 'fake', capabilities: { mark: true, conditionalMark: true, versioned: true } }]);
  });

  it('passes the whole tracker contract suite, with nothing skipped', async () => {
    const results = await runConformance(await loaded(), 'fake');
    expect(results.length).toBeGreaterThanOrEqual(8);
    expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
  });

  it('every suite case is named once', async () => {
    const results = await runConformance(await loaded(), 'fake');
    expect(new Set(results.map((r) => r.name)).size).toBe(results.length);
  });
});

describe('the fake world', () => {
  it('fails calls while it is down and for a queued number of calls', async () => {
    const registry = await loaded();
    const p = registry.trackers.get('fake') as unknown as { world: { down: boolean; failNext: number }; fetch(ids: string[]): Promise<unknown[]> };
    p.world.down = true;
    await expect(p.fetch(['x'])).rejects.toThrow(/unreachable/);
    p.world.down = false;
    p.world.failNext = 1;
    await expect(p.fetch(['x'])).rejects.toThrow(/failed this call/);
    await expect(p.fetch(['x'])).resolves.toEqual([]);
  });

  it('refuses a stale expected version', async () => {
    const registry = await loaded();
    const p = registry.trackers.get('fake')!;
    const id = await p.testSeed!({ title: 't', body: 'b', priority: 1 });
    const ref = { tracker: 'fake', externalId: id };
    const a = await p.pushStatus(ref, { mapped: 'ready', summary: 's' });
    await p.pushStatus(ref, { mapped: 'in-progress', summary: 's2' });
    await expect(p.pushStatus(ref, { mapped: 'ready', summary: 's3', expectVersion: a.version })).rejects.toThrow(/stale/);
  });

  it('maps a waiting task with its label', async () => {
    const p = (await loaded()).trackers.get('fake')!;
    expect(p.mapState('waiting', { waitLabel: 'ci' })).toBe('waiting:ci');
    expect(p.mapState('running', {})).toBe('in-progress');
  });
});
