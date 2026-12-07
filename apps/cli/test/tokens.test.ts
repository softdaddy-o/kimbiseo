import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, runToEnd } from './helpers.js';
import type { TestHome } from './helpers.js';

const homes: TestHome[] = [];
const fresh = () => {
  const h = makeHome();
  homes.push(h);
  return h;
};
afterEach(() => {
  for (const h of homes.splice(0)) h.cleanup();
});

/** The fake provider of makeHome has the plugin id `fake-llm`; one account with one window serves it. The real providers (claude, codex, gemini) are switched off so that a refused run cannot fall back to it. */
function withAccount(home: TestHome, extra: Record<string, unknown> = {}): void {
  const pluginsFile = join(home.home, 'config', 'plugins.json');
  const plugins = JSON.parse(readFileSync(pluginsFile, 'utf8')) as { plugins: unknown[] };
  for (const id of ['claude', 'codex', 'gemini']) plugins.plugins.push({ id, enabled: false });
  writeFileSync(pluginsFile, JSON.stringify(plugins));
  const dir = join(home.home, 'config', 'accounts');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'main.json'), JSON.stringify({ schemaVersion: 1, accounts: [{ id: 'main', provider: 'fake-llm', windows: { '5h': { capacityTokens: 100000 } }, ...extra }] }));
}

describe('kim tokens', () => {
  it('says so when there are no accounts', async () => {
    const r = await kim(fresh(), ['tokens', 'status']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('no accounts in the settings');
  });

  it('turns a run away while the window is full and lets it through after a new observation', async () => {
    const home = fresh();
    withAccount(home);
    const reset = new Date(Date.now() + 3600_000).toISOString();
    const full = await kim(home, ['tokens', 'observe', '--account', 'main', '--kind', '5h', '--used', '100', '--reset', reset]);
    expect(full.code, full.stderr).toBe(0);
    expect(full.stdout).toContain('applied: main 5h 100%');

    const status = await kim(home, ['tokens', 'status']);
    expect(status.stdout).toMatch(/main \(fake-llm, available, ceiling 100%\)/);
    expect(status.stdout).toMatch(/5h\s+measured\s+used 100%\s+held 0%\s+headroom 0%/);

    const refused = await runToEnd(home, 'say hello in one word');
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('no provider could reserve budget');
    expect(refused.stdout).not.toContain('state:  done');

    // A second observation in the same millisecond or earlier is not newer, so wait a moment.
    await new Promise((r) => setTimeout(r, 20));
    const free = await kim(home, ['tokens', 'observe', '--account', 'main', '--kind', '5h', '--used', '5', '--reset', reset]);
    expect(free.stdout).toContain('applied: main 5h 5%');
    const ok = await runToEnd(home, 'say hello in one word');
    expect(ok.code, ok.stderr + ok.stdout).toBe(0);
    expect(ok.stdout).toContain('state:  done');
    expect(ok.stdout).toMatch(/tokens\.reserve\.allowed/);
  });

  it('refuses a value that is not a percentage, an unknown account, and a reader that is not there', async () => {
    const home = fresh();
    withAccount(home);
    expect((await kim(home, ['tokens', 'observe', '--account', 'main', '--kind', '5h', '--used', '140'])).code).toBe(2);
    const unknown = await kim(home, ['tokens', 'observe', '--account', 'nobody', '--kind', '5h', '--used', '10']);
    expect(unknown.code).toBe(1);
    expect(unknown.stdout).toContain('not applied: unknown-account');
    const refresh = await kim(home, ['tokens', 'refresh', 'main']);
    expect(refresh.code).toBe(1);
    expect(refresh.stdout).toContain('not read: no-reader');
  });
});
