import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError } from '@kimbiseo/contracts';
import { loadConfig, resolvePersonaLayers } from '@kimbiseo/host';
import type { LoadedConfig } from '@kimbiseo/host';

// Layers 1 and 3 of the built-in persona (core-extensions 4.17.3): name and tone built-in < packs (later wins) < persona.json;
// site prompts built-in < packs (later wins); appended instructions packs first, then persona.json. Every loser is shadowed.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function home(files: Record<string, unknown>): string {
  const h = mkdtempSync(join(tmpdir(), 'kb-persona-'));
  dirs.push(h);
  for (const [rel, body] of Object.entries(files)) {
    const file = join(h, rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  }
  return h;
}

const packFiles = (id: string, provides: Record<string, unknown>, files: Record<string, unknown> = {}) => ({
  [`src/${id}/package.json`]: { name: `@p/${id}`, version: '1.0.0', kimbiseo: { kind: 'pack', id, apiVersion: '1.0', provides } },
  ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`src/${id}/${k}`, v])),
});

describe('persona layers in the configuration', () => {
  it('applies packs in order and persona.json last, and lists every value that lost', () => {
    const h = home({
      ...packFiles('one', { persona: { name: 'PackOne', tone: 'dry', instructions: ['p.md'] }, judgmentPrompts: { inbox: 'inbox.md', thread: 'thread.md' } }, { 'p.md': 'ONE-RULE', 'inbox.md': 'ONE-INBOX', 'thread.md': 'ONE-THREAD' }),
      ...packFiles('two', { persona: { name: 'PackTwo' }, judgmentPrompts: { inbox: 'inbox.md' } }, { 'inbox.md': 'TWO-INBOX' }),
      'config/persona.json': { schemaVersion: 1, tone: 'warm', instructions: ['mine.md'] },
      'config/mine.md': 'MY-RULE',
    });
    writeFileSync(join(h, 'config', 'packs.json'), JSON.stringify({ schemaVersion: 1, packs: ['one', 'two'].map((id) => ({ id, enabled: true, source: { path: join(h, 'src', id) } })) }));
    const c = loadConfig({ home: h });
    expect(c.persona).toMatchObject({ name: 'PackTwo', tone: 'warm', appended: ['ONE-RULE', 'MY-RULE'], sitePrompts: { inbox: 'TWO-INBOX', thread: 'ONE-THREAD' } });
    const sh = c.shadowed.filter((s) => s.kind === 'persona' || s.kind === 'judgmentPrompt');
    expect(sh).toEqual(
      expect.arrayContaining([
        { kind: 'persona', name: 'name', by: 'pack', over: 'pack', pack: 'one' },
        { kind: 'persona', name: 'tone', by: 'user', over: 'pack', pack: 'one' },
        { kind: 'judgmentPrompt', name: 'inbox', by: 'pack', over: 'pack', pack: 'one' },
        { kind: 'judgmentPrompt', name: 'thread', by: 'pack', over: 'core', pack: 'one' },
      ]),
    );
  });

  it('without packs or persona.json nothing is set and the built-in persona applies', () => {
    const c = loadConfig({ home: home({ 'config/.keep': '' }) });
    expect(c.persona).toEqual({ appended: [], sitePrompts: {}, roles: [] });
  });

  it('refuses a persona.json with an unknown key or an instruction file that cannot be read', () => {
    const bad = (doc: unknown) => {
      try {
        loadConfig({ home: home({ 'config/persona.json': doc }) });
      } catch (e) {
        if (e instanceof ConfigError) return e.problems.map((p) => p.field).join(',');
      }
      return 'no error';
    };
    expect(bad({ schemaVersion: 1, rules: 'replace them' })).not.toBe('no error');
    expect(bad({ schemaVersion: 1, instructions: ['nowhere.md'] })).toContain('instructions');
  });

  it('persona.json recentCount wins over kimbiseo.json and is shadowed; additions over the 4K budget are a warning, not an error', () => {
    const c = loadConfig({ home: home({ 'config/persona.json': { schemaVersion: 1, recentCount: 5, instructions: ['big.md'] }, 'config/kimbiseo.json': { schemaVersion: 1, judgment: { recentCount: 9 } }, 'config/big.md': 'x'.repeat(20_000) }) });
    expect(c.persona.recentCount).toBe(5);
    expect(c.shadowed).toContainEqual({ kind: 'persona', name: 'recentCount', by: 'user', over: 'core', pack: '' });
    expect(c.warnings.map((w) => w.reason).join(' ')).toMatch(/over the 4K budget/);
  });

  it('resolvePersonaLayers alone: a user name over the core default is shadowed against core', () => {
    const shadowed: LoadedConfig['shadowed'] = [];
    const out = resolvePersonaLayers({ persona: [], judgmentPrompts: [], roles: [] }, { name: 'Mine' }, [], shadowed);
    expect(out.name).toBe('Mine');
    expect(shadowed).toEqual([{ kind: 'persona', name: 'name', by: 'user', over: 'core', pack: '' }]);
  });
});
