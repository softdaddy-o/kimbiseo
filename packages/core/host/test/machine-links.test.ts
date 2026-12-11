import { describe, expect, it } from 'vitest';
import type { Manifest } from '@kimbiseo/contracts';
import { MachinesFileSchema } from '@kimbiseo/contracts';
import { createFakeLink } from '@kimbiseo/sdk/testing';
import { PROBE_MAX_AGE_MS, checkMachines, createProbeCache, requireValidMachines } from '@kimbiseo/host';

const manifests: Record<string, Manifest> = {
  'link-ssh': { slot: 'machine-link', apiVersion: '1.0.0', capabilities: { remote: true } },
  'link-local': { slot: 'machine-link', apiVersion: '1.0.0', capabilities: { remote: false } },
  'workspace-none': { slot: 'workspace', apiVersion: '1.0.0', capabilities: { isolated: false, needsGit: false, remote: true } },
  'workspace-p4': { slot: 'workspace', apiVersion: '1.0.0', capabilities: { isolated: true, needsGit: false } },
  'provider-claude': { slot: 'provider' } as never,
};
const plugins = { manifestOf: (id: string) => manifests[id] };
const file = (machines: Record<string, unknown>) => MachinesFileSchema.parse({ schemaVersion: 2, machines });

describe('machines.json against the loaded plugins', () => {
  it('accepts a linked machine whose link reaches other machines and whose workspaces can work through it', () => {
    const f = file({ b2: { link: { plugin: 'link-ssh' }, workspaces: { '*': { plugin: 'workspace-none' } } }, m1: { workspaces: { p: { plugin: 'workspace-p4' } } } });
    expect(checkMachines('machines.json', f, 'm1', plugins)).toEqual([]);
  });

  it('refuses a link plugin that is not loaded, is not a link, or only reaches this machine', () => {
    const f = file({ a: { link: { plugin: 'nope' } }, b: { link: { plugin: 'provider-claude' } }, c: { link: { plugin: 'link-local' } } });
    const p = checkMachines('machines.json', f, 'm1', plugins);
    expect(p.map((x) => x.field)).toEqual(['machines.a.link.plugin', 'machines.b.link.plugin', 'machines.c.link.plugin']);
    expect(p[0]?.reason).toMatch(/not a loaded machine-link plugin/);
    expect(p[2]?.reason).toMatch(/does not reach other machines/);
  });

  it('refuses a workspace on a linked machine that cannot work through a link, and a link on the machine the server runs on', () => {
    const f = file({ b2: { link: { plugin: 'link-ssh' }, workspaces: { p: { plugin: 'workspace-p4' }, q: { plugin: 'ghost' } } }, m1: { link: { plugin: 'link-ssh' } } });
    const p = checkMachines('machines.json', f, 'm1', plugins);
    expect(p.map((x) => x.field).sort()).toEqual(['machines.b2.workspaces.p.plugin', 'machines.b2.workspaces.q.plugin', 'machines.m1.link'].sort());
    expect(() => requireValidMachines('machines.json', f, 'm1', plugins)).toThrow(/cannot work on a linked machine/);
  });

  it('a file with no link at all is always valid: an unmapped workspace plugin on this machine is not this check', () => {
    expect(checkMachines('machines.json', file({ m1: { workspaces: { p: { plugin: 'workspace-p4' } } } }), 'm1', plugins)).toEqual([]);
    expect(checkMachines('machines.json', file({}), 'm1', plugins)).toEqual([]);
  });
});

describe('the probe cache of linked machines', () => {
  const clockAt = (t: { now: number }) => ({ now: () => new Date(t.now) }) as never;

  it('probes a machine once and answers from the result until it is older than the limit, then asks again', async () => {
    const link = await createFakeLink();
    const t = { now: Date.UTC(2030, 0, 1) };
    const cache = createProbeCache(new Map([['b2', link]]), clockAt(t));
    expect(await cache.ready('b2')).toBe(true);
    expect(await cache.ready('b2')).toBe(true);
    expect(link.world.calls.filter((c) => c.op === 'probe')).toHaveLength(1);
    t.now += PROBE_MAX_AGE_MS + 1;
    await cache.ready('b2');
    expect(link.world.calls.filter((c) => c.op === 'probe')).toHaveLength(2);
  });

  it('is not ready when the machine does not answer, has no node, or cannot start a detached process; and tries again within a minute', async () => {
    const link = await createFakeLink();
    const t = { now: Date.UTC(2030, 0, 1) };
    const cache = createProbeCache(new Map([['b2', link]]), clockAt(t));
    link.world.reachable = false;
    expect(await cache.ready('b2')).toBe(false);
    link.world.reachable = true;
    expect(await cache.ready('b2')).toBe(false);
    t.now += 61_000;
    expect(await cache.ready('b2')).toBe(true);
    for (const probe of [{ node: null }, { canSpawnDetached: false }, { workRootWritable: false }]) {
      link.world.probe = probe as never;
      t.now += PROBE_MAX_AGE_MS + 1;
      expect(await cache.ready('b2'), JSON.stringify(probe)).toBe(false);
    }
  });

  it('an unknown machine is not ready', async () => {
    const cache = createProbeCache(new Map(), clockAt({ now: 0 }));
    expect(await cache.ready('nobody')).toBe(false);
  });

  it('refreshAll probes every machine now whatever the age, and each probe is reported with allowlisted fields only', async () => {
    const link = await createFakeLink();
    const t = { now: Date.UTC(2030, 0, 1) };
    const reports: Array<Record<string, unknown>> = [];
    const cache = createProbeCache(new Map([['b2', link]]), clockAt(t), undefined, undefined, (r) => reports.push(r as never));
    await cache.ready('b2');
    await cache.refreshAll();
    expect(link.world.calls.filter((c) => c.op === 'probe')).toHaveLength(2);
    expect(reports).toHaveLength(2);
    expect(Object.keys(reports[0]!).sort()).toEqual(['errorKind', 'excerpt', 'latencyMs', 'machine', 'ok', 'reachable']);
    link.world.reachable = false;
    await cache.refreshAll();
    expect(reports[2]).toMatchObject({ machine: 'b2', ok: false, reachable: false });
  });
});
