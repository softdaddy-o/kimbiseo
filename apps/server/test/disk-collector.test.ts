import { describe, expect, it } from 'vitest';
import { createExternalStore, diskKey } from '@kimbiseo/health';
import type { HealthRules } from '@kimbiseo/health';
import { createFakeLink, createMemoryStorage } from '@kimbiseo/sdk/testing';
import { STOPGAP_SOURCE, machinesToMeasure, startDiskCollector } from '../src/disk-collector.js';

// The stopgap collector (see disk-collector.ts): the server asks an ssh-linked machine for its disks through the op `disk-free` of the link. The link is the fake.

const GIB = 1024 ** 3;
const NOW = new Date('2030-01-01T12:00:00.000Z');
const RULES: HealthRules = { [diskKey('bm', 'D')]: { yellow: 100, red: 80 } };

async function rig(plugin = 'link-ssh') {
  const link = await createFakeLink();
  link.world.diskFree = { drives: [{ drive: 'C', freeBytes: 40.256 * GIB, totalBytes: 200 * GIB }, { drive: 'D', freeBytes: 95 * GIB, totalBytes: 500 * GIB }] };
  const healthExternal = await createExternalStore({ storage: await createMemoryStorage(), clock: { now: () => NOW } });
  const warns: unknown[] = [];
  const host = { machineLinks: new Map([['bm', { plugin, link }]]), healthExternal, logger: { warn: (...a: unknown[]) => void warns.push(a), info: () => {}, error: () => {}, debug: () => {} } } as never;
  return { link, healthExternal, warns, host };
}

describe('disk collector (stopgap)', () => {
  it('puts the free GiB of every drive under the disk key with the source link-ssh-stopgap', async () => {
    const { host, healthExternal } = await rig();
    const c = startDiskCollector({ host, rules: () => RULES, intervalMs: 0, now: () => NOW });
    await c.runOnce();
    expect(await healthExternal.list()).toEqual([
      { id: diskKey('bm', 'C'), value: 40.26, at: NOW.toISOString(), source: STOPGAP_SOURCE, receivedAt: NOW.toISOString() },
      { id: diskKey('bm', 'D'), value: 95, at: NOW.toISOString(), source: STOPGAP_SOURCE, receivedAt: NOW.toISOString() },
    ]);
    await c.stop();
  });

  it('measures only machines with an ssh link and a disk threshold', async () => {
    const ssh = await rig();
    expect(machinesToMeasure(ssh.host, RULES)).toEqual(['bm']);
    expect(machinesToMeasure(ssh.host, {})).toEqual([]);
    expect(machinesToMeasure(ssh.host, { [diskKey('other', 'D')]: { yellow: 1 } })).toEqual([]);
    const local = await rig('link-local');
    expect(machinesToMeasure(local.host, RULES)).toEqual([]);
    const c = startDiskCollector({ host: local.host, rules: () => RULES, intervalMs: 0 });
    await c.runOnce();
    expect(await local.healthExternal.list()).toEqual([]);
    expect(local.link.world.calls.filter((x) => x.op === 'exec')).toEqual([]);
  });

  it('asks the link with the one op disk-free and a light, read-only call', async () => {
    const { host, link } = await rig();
    const c = startDiskCollector({ host, rules: () => RULES, intervalMs: 0, now: () => NOW });
    await c.runOnce();
    expect(link.world.calls).toEqual([{ op: 'exec', target: 'disk-free' }]);
  });

  it('a machine that cannot be reached puts nothing, keeps the old sample, and is logged once per streak', async () => {
    const { host, link, healthExternal, warns } = await rig();
    const c = startDiskCollector({ host, rules: () => RULES, intervalMs: 0, now: () => NOW });
    await c.runOnce();
    const before = await healthExternal.list();
    link.world.reachable = false;
    await c.runOnce();
    await c.runOnce();
    expect(await healthExternal.list()).toEqual(before);
    expect(warns).toHaveLength(1);
    link.world.reachable = true;
    await c.runOnce();
    link.world.reachable = false;
    await c.runOnce();
    expect(warns).toHaveLength(2);
  });

  it('a drive the intake refuses leaves the others stored', async () => {
    const { host, link, healthExternal } = await rig();
    link.world.diskFree = { drives: [{ drive: 'bad drive', freeBytes: GIB, totalBytes: GIB }, { drive: 'D', freeBytes: 2 * GIB, totalBytes: 3 * GIB }] };
    const c = startDiskCollector({ host, rules: () => RULES, intervalMs: 0, now: () => NOW });
    await c.runOnce();
    expect((await healthExternal.list()).map((r) => r.id)).toEqual([diskKey('bm', 'D')]);
  });

  it('a malformed entry in the list is skipped, the others are stored', async () => {
    const { host, link, healthExternal } = await rig();
    link.world.diskFree = { drives: [null, { drive: 'C' }, { drive: 'E', freeBytes: 'lots' }, { drive: 'D', freeBytes: 2 * GIB, totalBytes: 3 * GIB }] } as never;
    const c = startDiskCollector({ host, rules: () => RULES, intervalMs: 0, now: () => NOW });
    await c.runOnce();
    expect((await healthExternal.list()).map((r) => r.id)).toEqual([diskKey('bm', 'D')]);
  });

  it('stop() ends the timers', async () => {
    const { host } = await rig();
    const c = startDiskCollector({ host, rules: () => RULES, intervalMs: 3_600_000, firstDelayMs: 3_600_000 });
    await c.stop();
  });
});
