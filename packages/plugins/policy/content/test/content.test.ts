import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PolicyPlugin, PolicyResult } from '@kimbiseo/contracts';
import { PolicyResultSchema } from '@kimbiseo/contracts';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';

const rule = (over: Record<string, unknown>) => ({ id: 'r1', match: { kind: 'text', value: 'banned' }, action: 'deny', ...over });
const rulesOf = (...rules: Array<Record<string, unknown>>) => ({ schemaVersion: 1, rules });

async function load(options: Record<string, unknown>) {
  const registry = await createTestRegistry({ plugins: [{ id: 'content', package: '@kimbiseo/policy-content', options }] });
  return { registry, failures: registry.failures, plugin: registry.policies.get('content') as PolicyPlugin };
}
const check = async (p: PolicyPlugin, payload: unknown): Promise<PolicyResult> => PolicyResultSchema.parse(await p.check({ kind: 'tracker.write', payload }, { actor: 'tracker:test' }));

describe('policy-content through the registry', () => {
  it('loads as a policy plugin that decides tracker.write and treats it as irreversible', async () => {
    const { registry, failures } = await load({ rules: rulesOf(rule({})) });
    expect(failures).toEqual([]);
    expect(registry.policies.list()).toEqual([{ id: 'content', capabilities: { actions: ['tracker.write'], irreversible: ['tracker.write'] } }]);
  });

  it('passes the policy contract suite', async () => {
    const { registry } = await load({ rules: rulesOf(rule({})) });
    const results = await runConformance(registry, 'content');
    expect(results.length).toBeGreaterThanOrEqual(4);
    expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
  });

  it('with no rules at all, everything is allowed unchanged', async () => {
    const { plugin } = await load({});
    expect(await check(plugin, { summary: 'anything banned', text: 'x' })).toMatchObject({ verdict: 'allow' });
  });
});

// ---- one test per row of the decision table ---------------------------------------------------------------------

describe('what a rule matches', () => {
  type Row = [name: string, rule: Record<string, unknown>, payload: Record<string, unknown>, hit: boolean];
  const rows: Row[] = [
    ['text: anywhere in the word', rule({}), { text: 'a-unbannedly-b' }, true],
    ['text: case does not matter by default', rule({}), { text: 'BANNED' }, true],
    ['text: case matters when asked', rule({ caseInsensitive: false }), { text: 'BANNED' }, false],
    ['text: special characters are plain text', rule({ match: { kind: 'text', value: 'a.b(c' } }), { text: 'xa.b(cx' }, true],
    ['text: a dot is not a wildcard', rule({ match: { kind: 'text', value: 'a.b' } }), { text: 'axb' }, false],
    ['word: a whole word', rule({ match: { kind: 'word', value: 'banned' } }), { text: 'this is banned.' }, true],
    ['word: not inside another word', rule({ match: { kind: 'word', value: 'banned' } }), { text: 'unbannedly' }, false],
    ['word: next to an underscore is not whole', rule({ match: { kind: 'word', value: 'banned' } }), { text: 'is_banned' }, false],
    ['word: next to a dash is whole', rule({ match: { kind: 'word', value: 'banned' } }), { text: 'x-banned-y' }, true],
    ['regex: a pattern', rule({ match: { kind: 'regex', value: 'secret-\\d+' } }), { text: 'see secret-42 now' }, true],
    ['regex: no match', rule({ match: { kind: 'regex', value: 'secret-\\d+' } }), { text: 'secret-x' }, false],
    ['regex: its own flags', rule({ match: { kind: 'regex', value: '^start', flags: 'm' } }), { text: 'one\nstart here' }, true],
    ['fields: a listed field', rule({ fields: ['text'] }), { text: 'banned', summary: 'ok' }, true],
    ['fields: a field that is not listed is not looked at', rule({ fields: ['text'] }), { summary: 'banned', text: 'ok' }, false],
    ['default fields: summary', rule({}), { summary: 'banned' }, true],
    ['default fields: mapped', rule({}), { mapped: 'banned' }, true],
    ['routing fields are not content', rule({}), { tracker: 'banned', externalId: 'banned', field: 'banned', text: 'ok' }, false],
    ['a field that is not text is ignored', rule({}), { text: 42, summary: null }, false],
    ['a payload that is not an object is allowed', rule({}), 'banned', false],
  ];
  for (const [name, r, payload, hit] of rows) {
    it(`${name} -> ${hit ? 'matches' : 'no match'}`, async () => {
      const { plugin } = await load({ rules: rulesOf(r) });
      const out = await check(plugin, payload);
      expect(out.verdict === 'deny').toBe(hit);
    });
  }
});

describe('what a rule does', () => {
  it('deny: the verdict is deny and there is no rewrite', async () => {
    const { plugin } = await load({ rules: rulesOf(rule({ action: 'deny' })) });
    const out = await check(plugin, { text: 'banned' });
    expect(out).toMatchObject({ verdict: 'deny' });
    expect(out.rewrite).toBeUndefined();
  });

  it('ask: the verdict is ask with a key', async () => {
    const { plugin } = await load({ rules: rulesOf(rule({ action: 'ask' })) });
    expect(await check(plugin, { text: 'banned' })).toMatchObject({ verdict: 'ask', key: 'content:r1/text' });
  });

  it('mask: allowed with every match replaced, other fields and text kept', async () => {
    const { plugin } = await load({ rules: rulesOf(rule({ action: 'mask', replacement: '[x]' })) });
    const out = await check(plugin, { tracker: 't', field: 'comment:1', text: 'a banned and BANNED b', summary: 'clean' });
    expect(out).toMatchObject({ verdict: 'allow', rewrite: { tracker: 't', field: 'comment:1', text: 'a [x] and [x] b', summary: 'clean' } });
  });

  it('mask: a payload without a match gets no rewrite', async () => {
    const { plugin } = await load({ rules: rulesOf(rule({ action: 'mask' })) });
    const out = await check(plugin, { text: 'fine' });
    expect(out.rewrite).toBeUndefined();
  });

  it('mask: the replacement is used literally (a dollar sign is not a group reference)', async () => {
    const { plugin } = await load({ rules: rulesOf(rule({ action: 'mask', replacement: '$&$1' })) });
    expect((await check(plugin, { text: 'banned' })).rewrite).toMatchObject({ text: '$&$1' });
  });

  it('the strictest rule wins: deny over ask over mask', async () => {
    const mask = rule({ id: 'm', match: { kind: 'text', value: 'mm' }, action: 'mask' });
    const ask = rule({ id: 'a', match: { kind: 'text', value: 'aa' }, action: 'ask' });
    const deny = rule({ id: 'd', match: { kind: 'text', value: 'dd' }, action: 'deny' });
    const { plugin } = await load({ rules: rulesOf(mask, ask, deny) });
    expect((await check(plugin, { text: 'mm' })).verdict).toBe('allow');
    expect((await check(plugin, { text: 'mm aa' })).verdict).toBe('ask');
    expect((await check(plugin, { text: 'mm aa dd' })).verdict).toBe('deny');
    expect((await check(plugin, { text: 'dd' })).verdict).toBe('deny');
  });

  it('names the rule and the field in the reason and never the matched text', async () => {
    const { plugin } = await load({ rules: rulesOf(rule({ id: 'no-secret', match: { kind: 'text', value: 'hunter2' } })) });
    const out = await check(plugin, { text: 'my password is hunter2' });
    expect(out.reason).toBe('content rule: no-secret in text');
    expect(JSON.stringify(out)).not.toContain('hunter2');
  });

  it('an allow answer to an earlier ask settles the ask only: mask still applies and deny still denies', async () => {
    const { plugin } = await load({ rules: rulesOf(rule({ id: 'k', action: 'ask', match: { kind: 'text', value: 'check' } }), rule({ id: 'p', action: 'mask', match: { kind: 'regex', value: 'path:\\S+' }, replacement: '[path]' }), rule({ id: 'd', action: 'deny', match: { kind: 'text', value: 'banned' } })) });
    const ask = (text: string) => plugin.check({ kind: 'tracker.write', payload: { text } }, { actor: 't', answer: 'allow' });
    expect(await ask('check path:/x/y ok')).toMatchObject({ verdict: 'allow', rewrite: { text: 'check [path] ok' } });
    expect((await ask('check banned')).verdict).toBe('deny');
    expect((await check(plugin, { text: 'check path:/x' })).verdict).toBe('ask');
  });

  it('gives the same answer for the same input', async () => {
    const { plugin } = await load({ rules: rulesOf(rule({ action: 'mask' })) });
    expect(await check(plugin, { text: 'banned' })).toEqual(await check(plugin, { text: 'banned' }));
  });
});

// ---- the values file ----------------------------------------------------------------------------------------

describe('the rules file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-content-'));
  const write = (name: string, content: unknown): string => {
    const file = join(dir, name);
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  };

  it('is read from a path', async () => {
    const { plugin, failures } = await load({ rulesFile: write('ok.json', rulesOf(rule({}))) });
    expect(failures).toEqual([]);
    expect((await check(plugin, { text: 'banned' })).verdict).toBe('deny');
  });

  const bad: Array<[string, Record<string, unknown>]> = [
    ['a format version below 1', { rules: { schemaVersion: 0, rules: [] } }],
    ['a newer format version', { rules: { schemaVersion: 2, rules: [] } }],
    ['no version', { rules: { rules: [] } }],
    ['a rule without an action', { rules: rulesOf({ id: 'x', match: { kind: 'text', value: 'a' } }) }],
    ['an unknown match kind', { rules: rulesOf(rule({ match: { kind: 'magic', value: 'a' } })) }],
    ['a regular expression that does not compile', { rules: rulesOf(rule({ match: { kind: 'regex', value: '(' } })) }],
    ['a nested repeat in a regular expression', { rules: rulesOf(rule({ match: { kind: 'regex', value: '(a+)+$' } })) }],
    ['an alternation under a repeat', { rules: rulesOf(rule({ match: { kind: 'regex', value: '(a|aa)*b' } })) }],
    ['a back reference', { rules: rulesOf(rule({ match: { kind: 'regex', value: '(a)\\1' } })) }],
    ['a nested group repeat', { rules: rulesOf(rule({ match: { kind: 'regex', value: '(((\\w+)\\s?)+$' } })) }],
    ['a deep nested repeat', { rules: rulesOf(rule({ match: { kind: 'regex', value: '((a)+)+$' } })) }],
    ['a repeat inside a repeated group inside a group', { rules: rulesOf(rule({ match: { kind: 'regex', value: '((a|b)+c)*' } })) }],
    ['three unbounded repeats in a row', { rules: rulesOf(rule({ match: { kind: 'regex', value: '\\d*\\d*\\d*z' } })) }],
    ['a counted repeat of a repeating group', { rules: rulesOf(rule({ match: { kind: 'regex', value: '(a+){2,}' } })) }],
    ['an unmatched parenthesis', { rules: rulesOf(rule({ match: { kind: 'regex', value: '(abc' } })) }],
    ['a regular expression flag that is not allowed', { rules: rulesOf(rule({ match: { kind: 'regex', value: 'a', flags: 'g' } })) }],
    ['two rules with one id', { rules: rulesOf(rule({}), rule({})) }],
    ['both rules and a file', { rules: rulesOf(), rulesFile: 'x.json' }],
    ['a file that does not exist', { rulesFile: join(dir, 'missing.json') }],
  ];
  for (const [name, options] of bad) {
    it(`refuses ${name}, so the plugin does not load (and writes are not silently unprotected by half a file)`, async () => {
      expect((await load(options)).failures.length).toBe(1);
    });
  }

  it('a failure does not print the rules', async () => {
    const { failures } = await load({ rules: rulesOf(rule({ match: { kind: 'regex', value: '(hunter2' } })) });
    expect(failures[0]?.message ?? '').not.toContain('hunter2');
  });
});

describe('the content-policy pack draft', () => {
  const pack = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../../../../packs/content-policy/${name}`, import.meta.url), 'utf8'));

  it('its example rules load through the plugin', async () => {
    const { plugin, failures } = await load({ rules: pack('rules.example.json') });
    expect(failures).toEqual([]);
    expect((await check(plugin, { text: 'use example-private-tool here' })).verdict).toBe('deny');
    expect((await check(plugin, { text: 'see drive-path:abc/def please' })).rewrite).toMatchObject({ text: 'see [path] please' });
    expect((await check(plugin, { text: 'Example Confidential note' })).verdict).toBe('ask');
  });

  it('declares itself as a pack with the plugin it needs, and every file it names exists in the folder', () => {
    const pkg = pack('package.json') as { kimbiseo: { kind: string; id: string; apiVersion: string; requires: { slots: string[] }; provides: { plugins: string[]; settings: string[] }; configSchema: string; secrets: string[] } };
    expect(pkg.kimbiseo).toMatchObject({ kind: 'pack', id: 'content-policy', apiVersion: '1.0', requires: { slots: ['policy'] }, secrets: [] });
    expect(pkg.kimbiseo.provides.plugins).toEqual(['@kimbiseo/policy-content']);
    for (const f of [pkg.kimbiseo.configSchema, ...pkg.kimbiseo.provides.settings, 'values.example.json', 'rules.schema.json']) expect(() => pack(f)).not.toThrow();
  });

  it('the values example and the rules schema carry the format version this plugin reads', () => {
    expect((pack('values.example.json') as { schemaVersion: number }).schemaVersion).toBe(1);
    expect((pack('rules.schema.json') as { properties: { schemaVersion: { const: number } } }).properties.schemaVersion.const).toBe(1);
    expect((pack('rules.example.json') as { schemaVersion: number }).schemaVersion).toBe(1);
  });
});

describe('the structure check of regular expressions', () => {
  it('accepts the ordinary patterns, including the ones of the pack example', async () => {
    const { unsafePattern } = await import('@kimbiseo/policy-content');
    const ok = ['path:\\S+', 'secret-\\d+', '^start', '[A-Za-z]+@[a-z]+\\.com', '(?:foo|bar)baz', '(foo|bar)', '(ab)?c', '\\bword\\b', '[a-z]{2,5}-\\d{3}', '(?<=x)y+', '[(+*)]+'];
    for (const p of ok) expect(unsafePattern(p), p).toBeNull();
  });
  it('refuses the known catastrophic shapes', async () => {
    const { unsafePattern } = await import('@kimbiseo/policy-content');
    const bad = ['(a+)+', '(a*)*', '(a|aa)+', '(a|a?)+', '((a)+)+$', '(((\\w+)\\s?)+$', '(.*a){10}x', '(x+x+)+y', '(a+){2,}', '([a-z]+)*', '(?:a+)+', '\\d*\\d*\\d*z', 'a*a*a*b', '(a)\\1', '(?<n>a)\\k<n>'];
    for (const p of bad) expect(unsafePattern(p), p).not.toBeNull();
  });
});

describe('the time limit (the main defence against a slow pattern)', () => {
  const slow: Array<[string, string, string]> = [
    ['nested groups', String.raw`((a)+)+$`, 'a'.repeat(40) + '!'],
    ['a group with an optional part', String.raw`((\w+)\s?)+$`, 'abcdefghijklmnopqrstuvwxyz0123456789!'],
    ['adjacent repeats without a group', String.raw`\d*\d*\d*z`, '1'.repeat(9000)],
  ];
  for (const [name, pattern, text] of slow) {
    it(`${name}: the structure check refuses it on load, and with the check off the time limit makes the judgment fail (the engine then asks, and the tracker retries) without stopping the process`, async () => {
      const rules = rulesOf(rule({ match: { kind: 'regex', value: pattern }, action: 'mask' }));
      expect((await load({ rules })).failures.length).toBe(1);
      const { plugin, failures } = await load({ rules, allowComplexPatterns: true, timeoutMs: 100 });
      expect(failures).toEqual([]);
      let ticks = 0;
      const timer = setInterval(() => ticks++, 10);
      const started = Date.now();
      const err = await check(plugin, { text }).catch((e: Error) => e);
      clearInterval(timer);
      expect((err as Error).message).toMatch(/did not finish in 100 ms/);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(ticks).toBeGreaterThan(3);
      expect((err as Error).message).not.toContain(pattern);
    });
  }

  it('a normal text is judged in time, and a plugin with no rules does not start a worker', async () => {
    const { plugin } = await load({ rules: rulesOf(rule({ action: 'mask' })), timeoutMs: 2000 });
    expect((await check(plugin, { text: 'a banned b' })).rewrite).toMatchObject({ text: 'a [removed] b' });
    const { plugin: empty } = await load({});
    expect((await check(empty, { text: 'x' })).verdict).toBe('allow');
  });
});

describe('long texts are checked whole, or denied', () => {
  const banned = rulesOf(rule({ id: 'banned', match: { kind: 'word', value: 'banned-word' } }));

  it('a banned word far behind the first 10 000 characters is still denied', async () => {
    const { plugin } = await load({ rules: banned });
    expect((await check(plugin, { text: 'x'.repeat(10_050) + ' banned-word' })).verdict).toBe('deny');
    expect((await check(plugin, { text: 'x'.repeat(500_000) + ' banned-word' })).verdict).toBe('deny');
    expect((await check(plugin, { text: 'x'.repeat(500_000) + ' fine' })).verdict).toBe('allow');
  });

  it('a text above the 1 MiB limit is denied with the reason too-long, whatever it holds', async () => {
    const { plugin } = await load({ rules: banned });
    const out = await check(plugin, { text: 'x'.repeat(1_048_577) });
    expect(out).toMatchObject({ verdict: 'deny', reason: expect.stringMatching(/too-long/) });
  });

  it('with no rules nothing is judged, so no limit applies', async () => {
    const { plugin } = await load({});
    expect((await check(plugin, { text: 'x'.repeat(1_048_577) })).verdict).toBe('allow');
  });
});
