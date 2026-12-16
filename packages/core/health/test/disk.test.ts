import { describe, expect, it } from 'vitest';
import { ContractError, healthContract } from '@kimbiseo/contracts';
import { createMemoryStorage } from '@kimbiseo/sdk/testing';
import { DISK_STALE_MS, createExternalStore, createMonitor, diskKey, evaluate, parseDiskKey, signalsOf, unknownRuleKeys } from '@kimbiseo/health';

// External disk values (core-extensions 4.15.15) and the signals derived from them (core 4.9, module `machines`).

const NOW = new Date('2030-01-01T12:00:00.000Z');
const ago = (min: number): string => new Date(NOW.getTime() - min * 60_000).toISOString();
const D = diskKey('bm', 'D');
const ext = (value: number, at = ago(1), id = D) => ({ id, value, at, source: 'test' });
const rules = { [D]: { yellow: 100, red: 80 } };
const sig = (e: ReturnType<typeof ext>[], r: Record<string, { yellow?: number; red?: number }> = rules, id = D) => signalsOf(evaluate({ inputs: { now: NOW, external: e }, rules: r })).find((s) => s.id === id)!;

describe('the disk key', () => {
  it('is machine.disk_free_gib:<machine>:<drive>', () => {
    expect(D).toBe('machine.disk_free_gib:bm:D');
    expect(parseDiskKey(D)).toEqual({ machine: 'bm', drive: 'D' });
    expect(parseDiskKey('machine.disk_free_gib:bm')).toBeNull();
    expect(parseDiskKey('machine.disk_free_pct:bm:D')).toBeNull();
  });
});

describe('intake', () => {
  const store = async (at = NOW) => createExternalStore({ storage: await createMemoryStorage(), clock: { now: () => at } });
  const ok = { id: D, value: 120.5, at: ago(2), source: 'collector-1' };

  it('keeps the latest value per id and rewrites it only with a later measurement', async () => {
    const s = await store();
    expect(await s.put(ok)).toEqual({ stored: true });
    expect(await s.put({ ...ok, value: 90, at: ago(1) })).toEqual({ stored: true });
    expect(await s.put({ ...ok, value: 500, at: ago(10) })).toEqual({ stored: false });
    expect(await s.list()).toEqual([{ id: D, value: 90, at: ago(1), source: 'collector-1', receivedAt: NOW.toISOString() }]);
    expect((await s.list('machine.disk_free_gib:other')).length).toBe(0);
  });

  it.each([
    ['a negative value', { value: -1 }],
    ['a value that is not a number', { value: 'many' }],
    ['a value that is not finite', { value: Number.POSITIVE_INFINITY }],
    ['a time that is not a time', { at: 'yesterday' }],
    ['a time with no zone', { at: '2030-01-01T11:00:00' }],
    ['an id with a space', { id: 'machine disk' }],
    ['an empty source', { source: '' }],
  ])('refuses %s and keeps the stored value', async (_name, bad) => {
    const s = await store();
    await s.put(ok);
    await expect(s.put({ ...ok, ...bad })).rejects.toThrow();
    expect((await s.list())[0]?.value).toBe(120.5);
  });

  it('refuses a measurement time that is far in the future', async () => {
    const s = await store();
    await expect(s.put({ ...ok, at: new Date(NOW.getTime() + 3600_000).toISOString() })).rejects.toBeInstanceOf(ContractError);
    expect(await s.list()).toEqual([]);
  });

  it('the contract checks the same schema and needs no command id', () => {
    expect(healthContract.commands.observe.naturallyIdempotent).toBe(true);
    expect(healthContract.commands.observe.req.safeParse({ id: D, value: 1, source: 's' }).success).toBe(true);
    expect(healthContract.commands.observe.req.safeParse({ id: D, value: NaN, source: 's' }).success).toBe(false);
  });
});

describe('levels of a disk (below is worse)', () => {
  it.each([[150, 'green'], [100, 'green'], [99.9, 'yellow'], [80, 'yellow'], [79.9, 'red'], [0, 'red']])('%s GiB free is %s', (gib, want) => {
    expect(sig([ext(gib)]).level).toBe(want);
  });

  it('is a derived signal of module machines with the thresholds, the unit and the sample time', () => {
    const r = evaluate({ inputs: { now: NOW, external: [ext(90)] }, rules });
    expect(Object.keys(r.modules)).toEqual(expect.arrayContaining(['machines']));
    expect(r.modules.machines?.signals[0]).toMatchObject({ id: D, module: 'machines', value: 90, unit: 'GiB', level: 'yellow', thresholds: { yellow: 100, red: 80, direction: 'below' }, sampledAt: ago(1), unavailable: false });
    expect(r.modules.machines?.signals[0]?.reasons[0]?.note).toContain('bm D:');
  });

  it('a report without external values has no machines module', () => {
    expect(evaluate({ inputs: { now: NOW }, rules }).modules.machines).toBeUndefined();
    expect(evaluate({ inputs: { now: NOW, external: null }, rules }).modules.machines).toBeUndefined();
  });

  it('a sample older than 30 minutes is unknown and unavailable, never yellow, however long it lasts', () => {
    const fresh = sig([ext(10, ago(30))]);
    expect(fresh.level).toBe('red');
    const stale = sig([ext(10, new Date(NOW.getTime() - DISK_STALE_MS - 1000).toISOString())]);
    expect(stale).toMatchObject({ level: 'unknown', unavailable: true, value: null });
    expect(stale.note).toContain('older than 30 minutes');
    const monitor = createMonitor();
    const inputs = (at: string) => ({ now: NOW, external: [ext(10, at)], unknownSince: monitor.unknownSince() });
    const old = ago(600);
    for (let i = 0; i < 3; i++) monitor.step(evaluate({ inputs: inputs(old), rules }));
    expect(sig([ext(10, old)], rules).level).toBe('unknown');
    expect(monitor.unknownSince()[D]).toBeUndefined();
  });

  it('a drive with no thresholds is measured and shown but never alerts', () => {
    const s = sig([ext(0.1)], {});
    expect(s).toMatchObject({ level: 'unknown', unavailable: true, value: 0.1 });
    expect(s.note).toContain('no thresholds');
    const o = signalsOf(evaluate({ inputs: { now: NOW, external: [ext(0.1)] }, rules: {} }));
    expect(o.find((x) => x.id === D)?.level).not.toMatch(/yellow|red/);
  });

  it('an unavailable or green disk does not lower the machines module level', () => {
    const r = evaluate({ inputs: { now: NOW, external: [ext(150), ext(1, ago(100), diskKey('bm', 'E'))] }, rules });
    expect(r.modules.machines?.level).toBe('green');
    expect(r.modules.machines?.score).toBe(100);
  });

  it('health.json may name a disk id without it being reported as an unknown signal', () => {
    expect(unknownRuleKeys({ [D]: { yellow: 1 }, 'not.a.signal': { yellow: 1 }, 'machine.disk_free_gib:x': { yellow: 1 } })).toEqual(['not.a.signal', 'machine.disk_free_gib:x']);
  });
});
