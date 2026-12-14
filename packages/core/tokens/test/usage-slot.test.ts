import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Storage, UsageReading } from '@kimbiseo/contracts';
import { AccountConfig, nullLogger, systemClock, tokensContract } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestRegistry, createTestStorage as createStorage, sequentialIds } from '@kimbiseo/sdk/testing';
import { createTokens } from '@kimbiseo/tokens';

const dirs: string[] = [];
let storage: Storage;
beforeEach(async () => {
  storage = await createStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(async () => {
  await storage.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const START = Date.parse('2030-01-01T00:00:00.000Z');
const at = (sec: number) => new Date(START + sec * 1000).toISOString();

/** What a fake reader does, set by the test through the options object the registry hands to the plugin. */
interface Script {
  calls: string[];
  readings: UsageReading[];
  fail?: boolean;
  hang?: boolean;
}
const script = (): Script => ({ calls: [], readings: [] });

/** A usage plugin folder. It is loaded through the registry like any plugin, never imported. */
function fakeReader(id: string, providers: string[]): string {
  const parent = mkdtempSync(join(tmpdir(), 'kb-usage-'));
  dirs.push(parent);
  const dir = join(parent, id);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: id, version: '1.0.0', type: 'module', kimbiseo: { slot: 'usage', apiVersion: '1.0.0', entry: './index.mjs', id } }));
  writeFileSync(
    join(dir, 'index.mjs'),
    `export const manifest = { slot: 'usage', apiVersion: '1.0.0', capabilities: { providers: ${JSON.stringify(providers)}, windows: ['5h'] } };
export function create(ctx) {
  const s = ctx.options.script;
  return { id: ctx.id, async readUsage(account) {
    s.calls.push(account.id);
    if (s.hang) return new Promise(() => {});
    if (s.fail) throw new Error('boom');
    return s.readings;
  } };
}
`,
  );
  return dir;
}

const reading = (source: string, usedPct: number, sec: number, resetSec: number | null = 3600): UsageReading => ({ kind: '5h', usedPct, resetAt: resetSec === null ? null : at(resetSec), source, at: at(sec) });

async function boot(accountDefs: unknown[], scripts: Record<string, { script: Script; providers?: string[] }>, withReaders = true) {
  const registry = await createTestRegistry({ plugins: Object.entries(scripts).map(([id, s]) => ({ id, path: fakeReader(id, s.providers ?? ['p']), options: { script: s.script } })) });
  let t = START;
  const tokens = await createTokens({
    storage: storage.namespace('tokens'),
    clock: { now: () => new Date(t) },
    ids: sequentialIds('tok'),
    accounts: accountDefs.map((a) => AccountConfig.parse(a)),
    ...(withReaders ? { usage: registry.usage } : {}),
  });
  const transport = createInprocTransport({ validateResponses: true });
  transport.mount(tokensContract, tokens.handlers);
  return { c: client(tokensContract, transport), advance: (sec: number) => void (t += sec * 1000), registry };
}

const acct = (id: string, extra: Record<string, unknown> = {}) => ({ id, provider: 'p', windows: { '5h': { capacityTokens: 1000 } }, ...extra });

describe('the usage slot: which reader serves an account', () => {
  it('uses the provider default reader, the reader the account names, and none when there is none to use', async () => {
    const def = script();
    const team = script();
    const { c } = await boot(
      [acct('a1'), acct('a2', { usage: { reader: 'usage-team' } }), acct('a3', { usage: { reader: 'gone' } }), { id: 'b1', provider: 'q', windows: { '5h': { capacityTokens: 1000 } } }],
      { 'usage-default': { script: def }, 'usage-team': { script: team } },
    );
    def.readings = [reading('default-source', 10, 0)];
    team.readings = [reading('team-source', 20, 0)];
    expect(await c.refresh({ account: 'a1' })).toMatchObject({ ok: true, reader: 'usage-default', read: 1, applied: 1, reason: 'ok' });
    expect(await c.refresh({ account: 'a2' })).toMatchObject({ ok: true, reader: 'usage-team', reason: 'ok' });
    expect(await c.refresh({ account: 'a3' })).toMatchObject({ ok: false, reader: null, reason: 'no-reader' });
    expect(await c.refresh({ account: 'b1' })).toMatchObject({ ok: false, reason: 'no-reader' });
    expect(await c.refresh({ account: 'zz' })).toMatchObject({ ok: true, reason: 'unknown-account' });
    // The named reader was not asked for the default account, and the default was not asked for the named one.
    expect(def.calls).toEqual(['a1']);
    expect(team.calls).toEqual(['a2']);
    const status = Object.fromEntries((await c.status({})).map((s) => [s.account, s.windows[0]]));
    expect(status.a1).toMatchObject({ usedPct: 10, source: 'default-source' });
    expect(status.a2).toMatchObject({ usedPct: 20, source: 'team-source' });
  });
});

describe('the usage slot: readings and observe follow one merge rule', () => {
  it('gives the same stored value after the same sequence, whether it comes from a reader or from observe', async () => {
    const s = script();
    const viaReader = await boot([acct('a1')], { 'usage-default': { script: s } });
    const seq: Array<{ usedPct: number; sec: number }> = [
      { usedPct: 40, sec: 100 },
      { usedPct: 99, sec: 50 }, // older
      { usedPct: 98, sec: 100 }, // same time as stored
      { usedPct: 70, sec: 200 }, // newer
      { usedPct: 11, sec: 5000 }, // from the future (more than a minute ahead)
    ];
    const readerTrail: Array<number | null> = [];
    viaReader.advance(1000);
    for (const x of seq) {
      s.readings = [reading('src', x.usedPct, x.sec)];
      await viaReader.c.refresh({ account: 'a1' });
      readerTrail.push((await viaReader.c.status({}))[0]?.windows[0]?.usedPct ?? null);
    }
    await storage.close();
    storage = await createStorage({ id: 's2', options: {}, clock: systemClock, logger: nullLogger });
    const viaObserve = await boot([acct('a1')], { 'usage-default': { script: script() } });
    viaObserve.advance(1000);
    const observeTrail: Array<number | null> = [];
    for (const x of seq) {
      await viaObserve.c.observe({ account: 'a1', kind: '5h', usedPct: x.usedPct, resetAt: at(3600), source: 'src', at: at(x.sec) });
      observeTrail.push((await viaObserve.c.status({}))[0]?.windows[0]?.usedPct ?? null);
    }
    expect(readerTrail).toEqual([40, 40, 40, 70, 70]);
    expect(observeTrail).toEqual(readerTrail);
  });

  it('takes the newest value of any source: a manual observation and a reader reading compete by time', async () => {
    const s = script();
    const { c, advance } = await boot([acct('a1')], { 'usage-default': { script: s } });
    advance(1000);
    s.readings = [reading('reader', 40, 900)];
    await c.refresh({ account: 'a1' });
    await c.observe({ account: 'a1', kind: '5h', usedPct: 60, resetAt: at(3600), source: 'manual', at: at(950) });
    expect((await c.status({}))[0]?.windows[0]).toMatchObject({ usedPct: 60, source: 'manual' });
    s.readings = [reading('reader', 45, 990)];
    await c.refresh({ account: 'a1' });
    expect((await c.status({}))[0]?.windows[0]).toMatchObject({ usedPct: 45, source: 'reader' });
  });

  it('still takes a manual observation when no reader is loaded at all', async () => {
    const { c } = await boot([acct('a1')], {}, false);
    expect(await c.observe({ account: 'a1', kind: '5h', usedPct: 30, source: 'manual' })).toMatchObject({ applied: true });
    expect(await c.refresh({ account: 'a1' })).toMatchObject({ reason: 'no-reader' });
  });
});

describe('the usage slot: reserve reads, and an unreadable window stays unmeasured', () => {
  it('reads a window that has no value before it decides, so a full account is refused without any observe', async () => {
    const s = script();
    const { c, advance } = await boot([acct('a1')], { 'usage-default': { script: s } });
    advance(10);
    s.readings = [reading('reader', 95, 5)];
    const r = await c.reserve({ commandId: 'r1', runKey: 'k1', provider: 'p', tier: 'small', estimate: 100 });
    expect(r).toMatchObject({ allow: false, reasonCode: 'budget-exhausted', retryAt: at(3600) });
    expect(s.calls).toEqual(['a1']);
  });

  it('permits as unmeasured and records the failure when the reader fails or returns nothing', async () => {
    const s = script();
    s.fail = true;
    const { c, advance } = await boot([acct('a1')], { 'usage-default': { script: s } });
    expect(await c.reserve({ commandId: 'r1', runKey: 'k1', provider: 'p', tier: 'small', estimate: 100 })).toMatchObject({ allow: true, reasonCode: 'unmeasured', account: 'a1' });
    const events = await c.traceOutbox({ afterSeq: 0, limit: 50 });
    expect(events.map((e) => e.name)).toContain('tokens.usage.read_failed');
    const failure = events.find((e) => e.name === 'tokens.usage.read_failed');
    expect(failure?.error).toMatchObject({ message: 'boom' });
    s.fail = false;
    s.readings = [];
    advance(31);
    expect(await c.reserve({ commandId: 'r2', runKey: 'k2', provider: 'p', tier: 'small', estimate: 100 })).toMatchObject({ allow: true, reasonCode: 'unmeasured' });
    expect(await c.refresh({ account: 'a1' })).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('does not read an account again within the back-off, and reads again after it', async () => {
    const s = script();
    s.fail = true;
    const { c, advance } = await boot([acct('a1')], { 'usage-default': { script: s } });
    await c.reserve({ commandId: 'r1', runKey: 'k1', provider: 'p', tier: 'small', estimate: 1 });
    await c.reserve({ commandId: 'r2', runKey: 'k2', provider: 'p', tier: 'small', estimate: 1 });
    expect(s.calls).toHaveLength(1);
    advance(31);
    await c.reserve({ commandId: 'r3', runKey: 'k3', provider: 'p', tier: 'small', estimate: 1 });
    expect(s.calls).toHaveLength(2);
  });

  it('gives up on a reader that does not answer within the account time limit', async () => {
    const s = script();
    s.hang = true;
    const { c } = await boot([acct('a1', { usage: { timeoutSec: 1 } })], { 'usage-default': { script: s } });
    vi.useFakeTimers();
    try {
      const pending = c.refresh({ account: 'a1' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toMatchObject({ ok: false, reason: 'failed' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the usage slot: a value the reader returns is checked', () => {
  const bads: Array<[string, Record<string, unknown>]> = [
    ['a time that is not a time', { at: 'not-a-time' }],
    ['a percent below 0', { usedPct: -50 }],
    ['a percent that is a string', { usedPct: 'x' }],
    ['a percent above 100', { usedPct: 150 }],
    ['a reset time that is not a time', { resetAt: 'soon' }],
    ['a kind the plugin does not declare', { kind: 'monthly' }],
  ];
  for (const [name, patch] of bads) {
    it(`treats ${name} as that plugin's error: it is traced and skipped, nothing is stored`, async () => {
      const s = script();
      const { c } = await boot([acct('a1')], { 'usage-default': { script: s } });
      s.readings = [{ ...reading('src', 10, 0), ...patch } as UsageReading];
      const r = await c.refresh({ account: 'a1' });
      expect(r).toMatchObject({ ok: false, reason: 'failed', applied: 0 });
      expect((await c.status({}))[0]?.windows[0]).toMatchObject({ state: 'none' });
      // The reservation does not throw and does not take the bad value as a measurement.
      expect(await c.reserve({ commandId: 'r1', runKey: 'k', taskId: '1', provider: 'p', tier: 'small', estimate: 10 })).toMatchObject({ allow: true, reasonCode: 'unmeasured' });
      const trace = await c.traceOutbox({ afterSeq: 0, limit: 50 });
      expect(trace.some((e) => e.name === 'tokens.usage.read_failed' && e.reason === 'invalid-reading')).toBe(true);
    });
  }

  it('asks the next reader when the first one answers with a bad value', async () => {
    const bad = script();
    const good = script();
    const { c } = await boot([acct('a1')], { 'usage-a': { script: bad }, 'usage-b': { script: good } });
    bad.readings = [{ ...reading('src', 10, 0), usedPct: -1 }];
    good.readings = [reading('src2', 30, 0)];
    expect(await c.refresh({ account: 'a1' })).toMatchObject({ ok: true, reader: 'usage-b', applied: 1 });
  });
});
