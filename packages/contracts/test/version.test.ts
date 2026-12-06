import { describe, expect, it } from 'vitest';
import { VersionError, assertSteps, checkVersion, ensureSchema, majorOf, migrateDoc, readSchemaVersion } from '@kimbiseo/contracts';
import type { DbMigration, MigrationStep } from '@kimbiseo/contracts';
import { createMemoryStorage } from '@kimbiseo/sdk/testing';

describe('checkVersion', () => {
  it('tells current, older, newer, missing and invalid apart', () => {
    expect(checkVersion(2, 2).status).toBe('current');
    expect(checkVersion(1, 2).status).toBe('older');
    expect(checkVersion(3, 2).status).toBe('newer');
    expect(checkVersion(undefined, 2)).toEqual({ status: 'missing', found: 0 });
    expect(checkVersion('2', 2).status).toBe('invalid');
    expect(checkVersion(1.5, 2).status).toBe('invalid');
    expect(checkVersion(-1, 2).status).toBe('invalid');
  });
});

describe('migration lists', () => {
  const steps: MigrationStep<{ n: number[] }>[] = [
    { from: 0, to: 1, name: 'a', run: (d) => ({ n: [...d.n, 1] }) },
    { from: 1, to: 2, name: 'b', run: (d) => ({ n: [...d.n, 2] }) },
  ];
  it('runs only the steps at or above the found version, in order', () => {
    expect(migrateDoc({ n: [] }, 0, steps, 2)).toEqual({ n: [1, 2] });
    expect(migrateDoc({ n: [] }, 1, steps, 2)).toEqual({ n: [2] });
    expect(migrateDoc({ n: [] }, 2, steps, 2)).toEqual({ n: [] });
  });
  it('refuses a newer version and a broken list', () => {
    expect(() => migrateDoc({ n: [] }, 3, steps, 2)).toThrow(VersionError);
    expect(() => assertSteps([steps[1]!], 2)).toThrow(/expected 0 -> 1/);
    expect(() => assertSteps(steps, 3)).toThrow(/ends at version 2/);
  });
  it('majorOf reads the major part', () => expect(majorOf('2.1.0')).toBe(2));
});

describe('ensureSchema', () => {
  const now = () => new Date('2030-01-01T00:00:00.000Z');
  const mig = (log: string[], failAt?: number): DbMigration[] => [
    { from: 0, to: 1, name: 'adopt', run: async () => void log.push('0->1') },
    { from: 1, to: 2, name: 'second', run: async () => { if (failAt === 2) throw new Error('boom'); log.push('1->2'); } },
  ];

  it('stamps a fresh namespace, then does nothing the second time', async () => {
    const s = (await createMemoryStorage()).namespace('m');
    const log: string[] = [];
    expect(await ensureSchema({ storage: s, namespace: 'm', migrations: mig(log).slice(0, 1), current: 1, appVersion: '0.1', now })).toEqual({ from: 0, to: 1 });
    expect(await ensureSchema({ storage: s, namespace: 'm', migrations: mig(log).slice(0, 1), current: 1, appVersion: '0.1', now })).toEqual({ from: 1, to: 1 });
    expect(log).toEqual(['0->1']);
    expect(await readSchemaVersion(s, 'm')).toBe(1);
  });

  it('migrates an older namespace in order, and a failed step leaves the last good version', async () => {
    const s = (await createMemoryStorage()).namespace('m');
    const log: string[] = [];
    await ensureSchema({ storage: s, namespace: 'm', migrations: mig(log).slice(0, 1), current: 1, appVersion: '0.1', now });
    await expect(ensureSchema({ storage: s, namespace: 'm', migrations: mig(log, 2), current: 2, appVersion: '0.2', now })).rejects.toThrow('boom');
    expect(await readSchemaVersion(s, 'm')).toBe(1);
    expect(await ensureSchema({ storage: s, namespace: 'm', migrations: mig(log), current: 2, appVersion: '0.2', now })).toEqual({ from: 1, to: 2 });
    expect(log).toEqual(['0->1', '1->2']);
  });

  it('refuses a namespace newer than the code and changes nothing', async () => {
    const s = (await createMemoryStorage()).namespace('m');
    const log: string[] = [];
    await ensureSchema({ storage: s, namespace: 'm', migrations: mig(log), current: 2, appVersion: '0.2', now });
    await expect(ensureSchema({ storage: s, namespace: 'm', migrations: mig(log).slice(0, 1), current: 1, appVersion: '0.1', now })).rejects.toMatchObject({ code: 'newer' });
    expect(await readSchemaVersion(s, 'm')).toBe(2);
  });
});
