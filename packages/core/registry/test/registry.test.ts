import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { loadRegistry } from '@kimbiseo/registry';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A throwaway provider plugin whose manifest and implementation capabilities are given as source text. */
function plugin(manifestCaps: string, providerCaps: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-plugin-'));
  dirs.push(dir);
  const file = join(dir, 'plugin.mjs');
  writeFileSync(
    file,
    `export const manifest = { slot: 'provider', apiVersion: '1.0.0', capabilities: ${manifestCaps} };
export function create(ctx) {
  return { id: ctx.id, capabilities: ${providerCaps}, command: () => ({ file: 'x', args: [], env: {} }), parse: () => ({ text: '', modelsUsed: [] }), classifyError: () => ({ class: 'none' }) };
}
`,
  );
  return file;
}

const CAPS = `{ structuredOutput: 'none', sessionId: true, resume: false, reportsCostUsd: true, hooks: 'none', enforces: { hooks: false, denyCommands: false, allowTools: false, allowModels: false }, windows: [] }`;
// The same values, with every object's properties listed in the opposite order.
const CAPS_REORDERED = `{ windows: [], enforces: { allowModels: false, allowTools: false, denyCommands: false, hooks: false }, hooks: 'none', reportsCostUsd: true, resume: false, sessionId: true, structuredOutput: 'none' }`;
const CAPS_DIFFERENT = CAPS.replace('sessionId: true', 'sessionId: false');

const load = (path: string) =>
  loadRegistry({ entries: [{ id: 'p', slot: 'provider', path, options: {} }], clock: systemClock, logger: nullLogger });

describe('registry provider capabilities', () => {
  it('accepts a provider whose capabilities equal its manifest, whatever the property order', async () => {
    const r = await load(plugin(CAPS, CAPS_REORDERED));
    expect(r.failures).toEqual([]);
    expect(r.providers.list().map((p) => p.id)).toEqual(['p']);
  });

  it('refuses a provider whose capabilities differ from its manifest', async () => {
    const r = await load(plugin(CAPS, CAPS_DIFFERENT));
    expect(r.providers.list()).toEqual([]);
    expect(r.failures[0]?.message).toMatch(/differ from its manifest/);
  });
});
