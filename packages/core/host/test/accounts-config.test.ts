import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError } from '@kimbiseo/contracts';
import { loadConfig } from '@kimbiseo/host';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function home(files: Record<string, unknown>): string {
  const h = mkdtempSync(join(tmpdir(), 'kb-acc-'));
  dirs.push(h);
  for (const [rel, body] of Object.entries(files)) {
    const file = join(h, 'config', rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  }
  return h;
}
const problems = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
  return [];
};

describe('accounts/*.json', () => {
  it('has no accounts when the folder is absent, and fills defaults for the ones given', () => {
    expect(loadConfig({ home: home({}) }).accounts).toEqual([]);
    const c = loadConfig({ home: home({ 'accounts/main.json': { schemaVersion: 1, accounts: [{ id: 'main', provider: 'claude', windows: { '5h': { capacityTokens: 1000 } } }] } }) });
    expect(c.accounts[0]).toMatchObject({ id: 'main', provider: 'claude', enabled: true, ceilingPct: 100, staleAfterSec: 900, reservationTtlSec: 3600, usage: { timeoutSec: 10, options: {} } });
  });

  it('upgrades a file written before versions, and refuses one from a newer program', () => {
    const old = loadConfig({ home: home({ 'accounts/main.json': { accounts: [{ id: 'main', provider: 'claude' }] } }) });
    expect(old.accounts).toHaveLength(1);
    const p = problems(() => loadConfig({ home: home({ 'accounts/main.json': { schemaVersion: 2, accounts: [] } }) }));
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ field: 'schemaVersion' });
    expect(p[0]?.file).toMatch(/main\.json$/);
  });

  it('reports each bad field with its file, and an id that two files define', () => {
    const p = problems(() =>
      loadConfig({
        home: home({
          'accounts/a.json': { schemaVersion: 1, accounts: [{ id: 'x', provider: 'claude', ceilingPct: 140, windows: { '5h': { capacityTokens: 0 } } }] },
          'accounts/b.json': { schemaVersion: 1, accounts: [{ id: 'y', provider: 'claude' }] },
          'accounts/c.json': { schemaVersion: 1, accounts: [{ id: 'y', provider: 'claude' }] },
        }),
      }),
    );
    expect(p.map((x) => x.field).sort()).toEqual(['accounts', 'accounts.0.ceilingPct', 'accounts.0.windows.5h.capacityTokens']);
    expect(p.find((x) => x.field === 'accounts')?.reason).toMatch(/account id "y" is already defined/);
  });

  it('refuses a secret written in plain text in an account option', () => {
    const p = problems(() => loadConfig({ home: home({ 'accounts/a.json': { schemaVersion: 1, accounts: [{ id: 'x', provider: 'p', usage: { options: { apiKey: 'sk-live' } } }] } }) }));
    expect(p.some((x) => /looks like a secret/.test(x.reason))).toBe(true);
  });

  it('overlays a price file on the shipped table, and rejects one that is not a price table', () => {
    expect(loadConfig({ home: home({}) }).prices).toBeUndefined();
    const c = loadConfig({ home: home({ 'prices.json': { schemaVersion: 1, models: [{ match: 'my-model', input: 1, cachedInput: 0, output: 2 }] } }) });
    expect(c.prices?.models).toHaveLength(1);
    expect(problems(() => loadConfig({ home: home({ 'prices.json': { schemaVersion: 1, models: [{ match: 'x' }] } }) })).length).toBeGreaterThan(0);
  });
});
