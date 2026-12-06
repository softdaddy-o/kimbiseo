import { describe, expect, it } from 'vitest';
import type { ProviderCapabilities, ProviderCatalogEntry } from '@kimbiseo/contracts';
import { selectProviders } from '@kimbiseo/dispatcher';

// Candidate selection is data in, data out: the plugin ids are opaque and only capabilities and the preference list decide.

const caps = (over: Partial<ProviderCapabilities> = {}): ProviderCapabilities => ({
  structuredOutput: 'none',
  sessionId: true,
  resume: true,
  reportsCostUsd: false,
  hooks: 'none',
  enforces: { hooks: false, denyCommands: false, allowTools: false, allowModels: false },
  windows: [],
  context: ['tools', 'skills'],
  ...over,
});

const profile = (over: Record<string, unknown> = {}) => ({ model: 'm', timeoutSec: 60, prefer: ['a', 'b'], ...over }) as never;
const ids = (r: { fit: ProviderCatalogEntry[] }) => r.fit.map((p) => p.id);

describe('selectProviders', () => {
  it('follows the preference list, then the id, when every provider can serve the profile', () => {
    const catalog = [{ id: 'b', capabilities: caps() }, { id: 'a', capabilities: caps() }, { id: 'c', capabilities: caps() }];
    expect(ids(selectProviders(catalog, profile()))).toEqual(['a', 'b', 'c']);
    expect(ids(selectProviders(catalog, profile({ prefer: ['c', 'b'] })))).toEqual(['c', 'b', 'a']);
  });

  it('removes a provider that cannot enforce a guard the profile needs, and says why', () => {
    const enforcing = caps({ enforces: { hooks: true, denyCommands: false, allowTools: false, allowModels: false } });
    const catalog = [{ id: 'a', capabilities: caps() }, { id: 'b', capabilities: enforcing }];
    const r = selectProviders(catalog, profile({ guards: { hooks: ['deny-rm'] } }));
    expect(ids(r)).toEqual(['b']);
    expect(r.dropped).toEqual([{ id: 'a', reasons: ['guard:hooks'] }]);
  });

  it('removes a provider that cannot change a start-context item the profile asks for', () => {
    const lean = caps({ context: ['tools', 'skills', 'mcp', 'instructions'] });
    const catalog = [{ id: 'a', capabilities: caps() }, { id: 'b', capabilities: lean }];
    const r = selectProviders(catalog, profile({ context: { mcp: 'none' }, instructions: 'none' }));
    expect(ids(r)).toEqual(['b']);
    expect(r.dropped[0]).toEqual({ id: 'a', reasons: ['context:instructions', 'context:mcp'] });
    // `inherit` asks for nothing, so nobody drops out for it.
    expect(ids(selectProviders(catalog, profile({ instructions: 'inherit' })))).toEqual(['a', 'b']);
  });

  it('removes a provider whose structured output the profile does not accept', () => {
    const catalog = [{ id: 'a', capabilities: caps({ structuredOutput: 'none' }) }, { id: 'b', capabilities: caps({ structuredOutput: 'validated' }) }];
    expect(ids(selectProviders(catalog, profile({ requires: { structuredOutput: ['native', 'validated'] } })))).toEqual(['b']);
  });

  it('gives the same answer when the ids are swapped: no branching on a name', () => {
    const enforcing = caps({ enforces: { hooks: true, denyCommands: true, allowTools: true, allowModels: true } });
    const run = (x: string, y: string) => ids(selectProviders([{ id: x, capabilities: caps() }, { id: y, capabilities: enforcing }], profile({ prefer: [x, y], guards: { allowTools: ['Read'] } })));
    expect(run('claude', 'codex')).toEqual(['codex']);
    expect(run('codex', 'claude')).toEqual(['claude']);
  });
});
