import { describe, expect, it } from 'vitest';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';
import { cliPath } from '../src/index.js';
import { existsSync } from 'node:fs';

const loaded = () => createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/provider-fake' }] });

describe('provider-fake through the registry', () => {
  it('loads as a provider', async () => {
    const registry = await loaded();
    expect(registry.failures).toEqual([]);
    expect(registry.list()).toEqual([expect.objectContaining({ id: 'fake', slot: 'provider', status: 'loaded' })]);
  });

  it('passes the whole provider contract suite, with nothing skipped', async () => {
    const results = await runConformance(await loaded(), 'fake');
    expect(results.length).toBeGreaterThanOrEqual(5);
    expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
  });

  it('ships the scripted CLI it runs', () => {
    expect(existsSync(cliPath)).toBe(true);
  });

  it('builds a command that runs the CLI with the prompt on stdin', async () => {
    const provider = (await loaded()).providers.get('fake');
    const cmd = provider?.command({ prompt: 'hi', cwd: '/w', model: 'm', profile: 'p', guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec: 5, runId: 'r' });
    expect(cmd?.args).toEqual([cliPath, '--model', 'm']);
    expect(cmd?.stdin).toBe('hi');
  });

  it('refuses a guard it does not enforce, unless it is lenient', async () => {
    const spec = { prompt: 'hi', cwd: '/w', model: 'm', profile: 'p', guards: { hooks: ['h'], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec: 5, runId: 'r' };
    const strict = (await loaded()).providers.get('fake');
    expect(() => strict?.command(spec)).toThrow(/cannot enforce hooks/);
    const registry = await createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/provider-fake', options: { lenient: true } }] });
    expect(() => registry.providers.get('fake')?.command(spec)).not.toThrow();
  });
});
