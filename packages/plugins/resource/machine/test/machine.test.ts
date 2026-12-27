import { describe, expect, it } from 'vitest';
import { ResourceDefSchema, nullLogger } from '@kimbiseo/contracts';
import type { ResourceDef } from '@kimbiseo/contracts';
import { IDLE_SCRIPT, createDiskReader, createMachinePlugin, manifest } from '@kimbiseo/resource-machine';
import type { MachineReaders } from '@kimbiseo/resource-machine';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';

const def = (match: Record<string, unknown> | undefined): ResourceDef => {
  const { schemaVersion: _v, ...rest } = ResourceDefSchema.parse({ schemaVersion: 1, id: 'pc-1', plugin: 'machine', capacity: 1, readCapacity: 1, startWithinMin: null, ...(match ? { match } : {}) });
  return rest;
};

const readers = (over: Partial<MachineReaders> = {}): MachineReaders => ({
  reachable: async () => true,
  freeMemGiB: async () => 12.5,
  freeDiskGiB: async () => 300,
  idleMin: async () => 60,
  ...over,
});

describe('resource-machine (grant-decisions.md 9.1)', () => {
  it('MA-h: declares availability and never starts or stops anything', () => {
    expect(manifest).toEqual({ slot: 'resource', apiVersion: '1.0.0', capabilities: { bind: false, stop: false, availability: true } });
    const p = createMachinePlugin(readers());
    expect(p.kind).toBe('machine');
    expect(p.bind).toBeUndefined();
    expect(p.stop).toBeUndefined();
  });

  it('MA-i: a disk that does not answer in time counts as not read, is asked by one call at a time, and is read again once it answers', async () => {
    const answers: Array<(s: { bavail: number; bsize: number }) => void> = [];
    const free = createDiskReader(() => new Promise((r) => answers.push(r)), 20);
    expect(await free('N:/')).toBeNull();
    expect(await Promise.all([free('N:/'), free('N:/')])).toEqual([null, null]);
    expect(answers).toHaveLength(1);
    answers[0]!({ bavail: 3, bsize: 1024 ** 3 });
    await new Promise((r) => setImmediate(r));
    const again = free('N:/');
    await new Promise((r) => setImmediate(r));
    answers[1]!({ bavail: 2, bsize: 1024 ** 3 });
    expect(await again).toBe(2);
    expect(await createDiskReader(async () => { throw new Error('no such drive'); })('X:/')).toBeNull();
  });

  it('MA-a: a local machine with no presence is present and available, and reports free memory and disk', async () => {
    const o = await createMachinePlugin(readers()).observe(def({ disk: 'C:/' }));
    expect(o).toEqual({ present: true, available: true, free: { memGiB: 12.5, diskGiB: 300 } });
  });

  it('MA-a: with no match at all the machine is local and has no disk reading', async () => {
    expect(await createMachinePlugin(readers()).observe(def(undefined))).toEqual({ present: true, available: true, free: { memGiB: 12.5, diskGiB: null } });
  });

  it('MA-b: an unreachable machine is not present and not available, with no free values', async () => {
    const o = await createMachinePlugin(readers({ reachable: async () => false })).observe(def({ reach: { kind: 'tcp', host: 'pc-2', port: 22 } }));
    expect(o).toEqual({ present: false, available: false, busyReason: 'unreachable', free: { memGiB: null, diskGiB: null } });
  });

  it('a reachable remote machine reports no free values and makes no presence claim', async () => {
    const seen: unknown[] = [];
    const o = await createMachinePlugin(
      readers({
        reachable: async (r) => {
          seen.push(r);
          return true;
        },
      }),
    ).observe(def({ reach: { kind: 'tcp', host: 'pc-2', port: 22 } }));
    expect(o).toEqual({ present: true, available: true, free: { memGiB: null, diskGiB: null } });
    expect(seen).toEqual([{ kind: 'tcp', host: 'pc-2', port: 22, timeoutMs: 2000 }]);
  });

  it('MA-c and MA-d: presence.idleMin decides, and the boundary is available', async () => {
    const at = (idle: number) => createMachinePlugin(readers({ idleMin: async () => idle })).observe(def({ presence: { idleMin: 5 } }));
    expect(await at(2)).toMatchObject({ present: true, available: false, busyReason: 'user-active' });
    expect(await at(5)).toMatchObject({ present: true, available: true });
    expect(await at(500)).toMatchObject({ available: true });
  });

  it('presence is not read when the file does not ask for it', async () => {
    const o = await createMachinePlugin(
      readers({
        idleMin: async () => {
          throw new Error('must not be read');
        },
      }),
    ).observe(def({}));
    expect(o.available).toBe(true);
  });

  it('MA-e: an idle time that cannot be read makes observe throw, never available', async () => {
    const p = createMachinePlugin(
      readers({
        idleMin: async () => {
          throw new Error('no session');
        },
      }),
    );
    await expect(p.observe(def({ presence: { idleMin: 5 } }))).rejects.toThrow('no session');
  });

  it('MA-f: a failed disk or memory read is null and the rest is answered; no threshold is applied', async () => {
    const o = await createMachinePlugin(
      readers({
        freeDiskGiB: async () => null,
        freeMemGiB: async () => {
          throw new Error('x');
        },
      }),
    ).observe(def({ disk: 'D:/' }));
    expect(o).toEqual({ present: true, available: true, free: { memGiB: null, diskGiB: null } });
    const low = await createMachinePlugin(readers({ freeDiskGiB: async () => 0.1, freeMemGiB: async () => 0.1 })).observe(def({ disk: 'D:/' }));
    expect(low.available).toBe(true);
  });

  it.each([
    ['presence with a tcp reach', { reach: { kind: 'tcp', host: 'h', port: 1 }, presence: { idleMin: 1 } }, /presence needs reach local/],
    ['disk with a tcp reach', { reach: { kind: 'tcp', host: 'h', port: 1 }, disk: 'C:/' }, /disk needs reach local/],
    ['an unknown field', { extra: 1 }, /./],
    ['a port out of range', { reach: { kind: 'tcp', host: 'h', port: 70000 } }, /./],
    ['a negative idleMin', { presence: { idleMin: -1 } }, /./],
  ])('MA-g: refuses %s', async (_n, match, re) => {
    await expect(createMachinePlugin(readers()).observe(def(match))).rejects.toThrow(re);
  });

  it('loads through the registry and passes the resource conformance suite on the local machine', async () => {
    const registry = await createTestRegistry({ plugins: [{ id: 'resource-machine', package: '@kimbiseo/resource-machine' }], logger: nullLogger });
    expect(registry.failures).toEqual([]);
    expect(registry.resources.get('machine')?.kind).toBe('machine');
    const results = await runConformance(registry, 'resource-machine', { resourceDef: def({}) });
    expect(results.filter((r) => r.status === 'fail')).toEqual([]);
    expect(results.filter((r) => r.status === 'pass').length).toBeGreaterThanOrEqual(5);
  });

  it('the idle query keeps its cache in a user folder, named by the source hash, verified by hash, with a unique temp name that ends in .dll', () => {
    expect(IDLE_SCRIPT).toContain('LOCALAPPDATA');
    expect(IDLE_SCRIPT).not.toMatch(/env:TEMP/);
    expect(IDLE_SCRIPT).toMatch(/idle-[0-9a-f]{16}\.dll/);
    expect(IDLE_SCRIPT).toContain('Get-FileHash');
    expect(IDLE_SCRIPT).toMatch(/idle-[0-9a-f]{16}\.\$PID\.dll/);
    expect(IDLE_SCRIPT).not.toMatch(/\.tmp/);
  });
});
