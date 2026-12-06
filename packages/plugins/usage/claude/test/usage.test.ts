import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UsageReading, nullLogger } from '@kimbiseo/contracts';
import { SOURCE, create, manifest, parseUsage } from '@kimbiseo/usage-claude';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const NOW = new Date('2030-01-01T00:00:00.000Z');
const clock = { now: () => NOW };

function creds(oauth: unknown): string {
  const d = mkdtempSync(join(tmpdir(), 'kb-uc-'));
  dirs.push(d);
  const file = join(d, '.credentials.json');
  writeFileSync(file, JSON.stringify({ claudeAiOauth: oauth }));
  return file;
}
const account = (file: string, extra: Record<string, unknown> = {}) => ({ id: 'a', provider: 'claude', options: { credentialsFile: file, ...extra } });
const reply = (status: number, body: unknown): typeof fetch => (async () => ({ ok: status < 300, status, json: async () => body })) as unknown as typeof fetch;

describe('usage-claude', () => {
  it('declares the slot, the provider it serves and its window kinds', () => {
    expect(manifest).toMatchObject({ slot: 'usage', capabilities: { providers: ['claude'], windows: ['5h', 'weekly'] } });
  });

  it('turns the endpoint body into valid readings and leaves out what has no number', () => {
    const readings = parseUsage({ five_hour: { utilization: 42.5, resets_at: '2030-01-01T05:00:00Z' }, seven_day: { utilization: null, resets_at: null }, other: {} }, NOW.toISOString());
    expect(readings).toEqual([{ kind: '5h', usedPct: 42.5, resetAt: '2030-01-01T05:00:00.000Z', source: SOURCE, at: NOW.toISOString() }]);
    expect(readings.every((r) => UsageReading.safeParse(r).success)).toBe(true);
    expect(parseUsage(null, 'x')).toEqual([]);
    expect(parseUsage({ five_hour: { utilization: 130 } }, 'x')[0]?.usedPct).toBe(100);
  });

  it('reads both windows with the stored login', async () => {
    const seen: unknown[] = [];
    const f = (async (url: unknown) => {
      seen.push(url);
      return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 10, resets_at: '2030-01-01T04:00:00Z' }, seven_day: { utilization: 55, resets_at: '2030-01-05T00:00:00Z' } }) };
    }) as unknown as typeof fetch;
    const reader = create({ id: 'usage-claude', options: { fetch: f }, clock, logger: nullLogger });
    const readings = await reader.readUsage(account(creds({ accessToken: 'secret-token', subscriptionType: 'max', expiresAt: NOW.getTime() + 60_000 })));
    expect(readings.map((r) => [r.kind, r.usedPct])).toEqual([['5h', 10], ['weekly', 55]]);
    expect(seen).toHaveLength(1);
    expect(String(seen[0])).toMatch(/^https:\/\/api\.anthropic\.com\//);
  });

  it('rejects without repeating the token when the login is missing, expired or refused', async () => {
    const make = (f: typeof fetch) => create({ id: 'usage-claude', options: { fetch: f }, clock, logger: nullLogger });
    await expect(make(reply(200, {})).readUsage(account(join(tmpdir(), 'kb-no-such-file.json')))).rejects.toThrow(/no Claude login/);
    await expect(make(reply(200, {})).readUsage(account(creds({ accessToken: 'secret-token', subscriptionType: 'max', expiresAt: NOW.getTime() - 1 })))).rejects.toThrow(/expired/);
    const err = await make(reply(401, {})).readUsage(account(creds({ accessToken: 'secret-token', subscriptionType: 'max' }))).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/answered 401/);
    expect((err as Error).message).not.toContain('secret-token');
  });

  it('does not read an account type whose numbers are not verified, and says a separate plugin is needed', async () => {
    let called = 0;
    const f = (async () => {
      called++;
      return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 0 } }) };
    }) as unknown as typeof fetch;
    const reader = create({ id: 'usage-claude', options: { fetch: f }, clock, logger: nullLogger });
    for (const type of ['team', 'enterprise', 'Team', undefined, '']) {
      const err = await reader.readUsage(account(creds({ accessToken: 'secret-token', expiresAt: NOW.getTime() + 60_000, ...(type === undefined ? {} : { subscriptionType: type }) }))).catch((e: Error) => e);
      expect((err as Error).message, String(type)).toMatch(/unsupported-account.*separate usage plugin/);
      expect((err as Error).message).not.toContain('secret-token');
    }
    // It never asked the endpoint, so no 0% can be stored for such an account.
    expect(called).toBe(0);
    // The verified types are read.
    expect(await reader.readUsage(account(creds({ accessToken: 'secret-token', subscriptionType: 'pro', expiresAt: NOW.getTime() + 60_000 })))).toHaveLength(1);
  });

  it('never touches a real account in the conformance run', async () => {
    let called = 0;
    const reader = create({ id: 'usage-claude', options: { fetch: (async () => void called++) as unknown as typeof fetch }, clock, logger: nullLogger });
    expect(await reader.readUsage(account('nowhere', { conformance: true }))).toEqual([]);
    expect(called).toBe(0);
  });
});
