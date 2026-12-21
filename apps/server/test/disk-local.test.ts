import { describe, expect, it } from 'vitest';
import { createExternalStore, diskKey } from '@kimbiseo/health';
import type { HealthRules } from '@kimbiseo/health';
import { createMemoryStorage } from '@kimbiseo/sdk/testing';
import { LOCAL_SOURCE, drivesToMeasure, startLocalDiskMeter } from '../src/disk-local.js';

// The disk of the machine the server runs on (see disk-local.ts): free GiB of each drive that has a threshold, with the file-system call faked.

const GIB = 1024 ** 3;
const NOW = new Date('2030-01-01T12:00:00.000Z');
const RULES: HealthRules = { [diskKey('pc', 'C')]: { yellow: 30, red: 15 }, [diskKey('pc', 'D')]: { yellow: 30, red: 15 }, [diskKey('bm', 'D')]: { yellow: 100, red: 80 } };

async function rig() {
  const healthExternal = await createExternalStore({ storage: await createMemoryStorage(), clock: { now: () => NOW } });
  const warns: unknown[] = [];
  const host = { healthExternal, logger: { warn: (...a: unknown[]) => void warns.push(a), info: () => {}, error: () => {}, debug: () => {} } } as never;
  return { healthExternal, warns, host };
}

describe('local disk meter', () => {
  it('measures only the drives of the local machine that have a threshold', () => {
    expect(drivesToMeasure(RULES, 'pc').sort()).toEqual(['C', 'D']);
    expect(drivesToMeasure(RULES, 'bm')).toEqual(['D']);
    expect(drivesToMeasure({}, 'pc')).toEqual([]);
  });

  it('puts the free GiB of each drive under its disk key with the source server-local', async () => {
    const { host, healthExternal } = await rig();
    const free: Record<string, number> = { 'C:': 40.256, 'D:': 12 };
    const m = startLocalDiskMeter({ host, rules: () => RULES, intervalMs: 0, now: () => NOW, pathOf: (d) => `${d}:`, statfs: async (p) => ({ bavail: Math.round(free[p]! * GIB), bsize: 1 }) });
    await m.runOnce();
    expect(await healthExternal.list()).toEqual([
      { id: diskKey('pc', 'C'), value: 40.26, at: NOW.toISOString(), source: LOCAL_SOURCE, receivedAt: NOW.toISOString() },
      { id: diskKey('pc', 'D'), value: 12, at: NOW.toISOString(), source: LOCAL_SOURCE, receivedAt: NOW.toISOString() },
    ]);
  });

  it('a drive that cannot be read puts nothing and is logged once per streak; the other drive is still measured', async () => {
    const { host, healthExternal, warns } = await rig();
    const m = startLocalDiskMeter({ host, rules: () => RULES, intervalMs: 0, now: () => NOW, pathOf: (d) => `${d}:`, statfs: async (p) => { if (p === 'C:') throw new Error('no such drive'); return { bavail: 50, bsize: GIB }; } });
    await m.runOnce();
    await m.runOnce();
    expect((await healthExternal.list()).map((r) => r.id)).toEqual([diskKey('pc', 'D')]);
    expect(warns).toHaveLength(1);
  });

  it('a platform with no drive path measures nothing', async () => {
    const { host, healthExternal } = await rig();
    const m = startLocalDiskMeter({ host, rules: () => RULES, intervalMs: 0, pathOf: () => null, statfs: async () => ({ bavail: 1, bsize: 1 }) });
    await m.runOnce();
    expect(await healthExternal.list()).toEqual([]);
  });
});
